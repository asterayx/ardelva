// 笔记库：三方合并、路径规则、双链解析、同步接口（保存 / 冲突 / 移动 / 删除 / 反向链接 / 导出）
import { thinRevisions } from "../src/notes/index";
import { test } from "node:test";
import assert from "node:assert/strict";
import { diffLines, merge3 } from "../src/notes/merge";
import {
  conflictPath, linkKey, noteTitle, normalizePath, parseLinks, parseTags, resolveLink, rewriteLinks,
} from "../src/notes/paths";
import { NotesService, type NotesDeps } from "../src/notes/index";
import { ZipWriter } from "../src/export/zip";
import { makeFile } from "../src/export";
import { processAttachment } from "../src/attach";
import { NoteError } from "../src/notes/errors";
import { truncate } from "../src/tool";
import { makePDF } from "./fixtures.mjs";
import { fakeSql } from "./memory-helpers";
import { DEFAULT_TEMPLATES, noteSettings } from "../src/notes/template";

test("diffLines：随机输入应用改动后等于目标", () => {
  const apply = (a: string[], hs: { start: number; end: number; lines: string[] }[]) => {
    const o: string[] = []; let p = 0;
    for (const h of hs) { o.push(...a.slice(p, h.start), ...h.lines); p = h.end; }
    return o.concat(a.slice(p));
  };
  for (let t = 0; t < 2000; t++) {
    const r = () => Array.from({ length: Math.floor(Math.random() * 10) }, () => "abc"[Math.floor(Math.random() * 3)]);
    const a = r(), b = r();
    assert.deepEqual(apply(a, diffLines(a, b)), b);
  }
});

test("merge3：不同段落自动合并，同一处冲突", () => {
  const base = "# 标题\n\n第一段\n\n第二段\n\n第三段";
  assert.deepEqual(merge3(base, base.replace("第一段", "一改"), base.replace("第三段", "三改")), { ok: true, text: "# 标题\n\n一改\n\n第二段\n\n三改" });
  assert.deepEqual(merge3(base, base.replace("第二段", "A"), base.replace("第二段", "B")), { ok: false });
  assert.deepEqual(merge3(base, base.replace("第二段", "A"), base.replace("第二段", "A")), { ok: true, text: base.replace("第二段", "A") });
  assert.deepEqual(merge3(base, base, base + "\n末尾"), { ok: true, text: base + "\n末尾" });
  // 两边都只在同一处插入新行：两份都留下，先服务器上已有的（ours），再这次上传的
  assert.deepEqual(merge3(base, base + "\n甲", base + "\n乙"), { ok: true, text: base + "\n甲\n乙" });
  assert.deepEqual(merge3(base, base + "\n甲", base + "\n甲\n乙"), { ok: true, text: base + "\n甲\n乙" });
  // 手帐：服务器往随心聊记了一条，手机上同时也在随心聊末尾记了一条
  const j = "# 12-08\n\n## 随手记\n\n- 09:00 a\n\n## 随心聊\n\n- 10:00 b\n";
  assert.deepEqual(merge3(j, j.replace("- 10:00 b\n", "- 10:00 b\n- 23:30 c\n"), j.replace("- 10:00 b\n", "- 10:00 b\n- 23:31 我\n")),
    { ok: true, text: j.replace("- 10:00 b\n", "- 10:00 b\n- 23:30 c\n- 23:31 我\n") });
  // 同一处插入的是同一句话写到一半和写完的版本：不能都留下，算冲突
  assert.equal(merge3(base, base + "\n- [ ] 下午和张三", base + "\n- [ ] 下午和张三过预算").ok, false);
  // 一边插入、另一边改了紧挨着的那一行：还是冲突
  assert.equal(merge3(base, base.replace("第三段", "三改"), base + "\n乙").ok, false);
});

test("路径规范化", () => {
  assert.equal(normalizePath("/读书//笔记.md/"), "读书/笔记.md");
  assert.equal(normalizePath("a\\b.md"), "a/b.md");
  for (const bad of ["", "../a.md", "a/../b.md", ".obsidian/x.md", "a/.hidden", "a:b.md", "a/ b.md", "x".repeat(301)]) assert.equal(normalizePath(bad), null, bad);
  // NFD → NFC
  assert.equal(normalizePath("café.md"), "café.md");
});

test("双链、标签、标题解析", () => {
  const md = "---\ntags: [读书, 心理学]\n---\n# 思考快与慢\n见 [[系统 1#直觉|直觉]] 和 ![[图.png]]，还有 [另一篇](文件夹/另一篇.md)。\n`[[不是链接]]` #行为经济学 #1 # 不是标签\n```\n[[也不是]] #nope\n```";
  const links = parseLinks(md);
  assert.deepEqual(links.map((l) => [l.target, l.heading, l.alias, l.embed]), [
    ["系统 1", "直觉", "直觉", false], ["图.png", undefined, undefined, true], ["文件夹/另一篇.md", undefined, undefined, false],
  ]);
  assert.deepEqual(parseTags(md).sort(), ["行为经济学", "读书", "心理学"].sort());
  assert.equal(noteTitle(md, "a/b.md"), "思考快与慢");
  assert.equal(noteTitle("没有标题", "a/b.md"), "b");
  assert.equal(linkKey("文件夹/另一篇.md"), "另一篇");
});

test("resolveLink：精确路径优先，同名取同目录", () => {
  const paths = ["a/笔记.md", "b/笔记.md", "b/c/笔记.md", "顶层.md"];
  assert.equal(resolveLink("顶层", paths), "顶层.md");
  assert.equal(resolveLink("b/c/笔记", paths), "b/c/笔记.md");
  assert.equal(resolveLink("笔记", paths, "b/x.md"), "b/笔记.md");
  assert.equal(resolveLink("笔记", paths, "z/x.md"), "a/笔记.md");
  assert.equal(resolveLink("没有", paths), null);
});

test("rewriteLinks：改名后更新链接，保留标题和别名", () => {
  const md = "[[旧名]] [[旧名#一节|别名]] ![[旧名]] [[文件夹/旧名]] [[别的]]";
  assert.equal(rewriteLinks(md, "文件夹/旧名.md", "新文件夹/新名.md"), "[[新名]] [[新名#一节|别名]] ![[新名]] [[新文件夹/新名]] [[别的]]");
  assert.equal(rewriteLinks("[[别的]]", "旧名.md", "新名.md"), null);
});

test("conflictPath：不重名", () => {
  const taken = new Set(["a/笔记（冲突副本 iPhone 03-05 0910）.md"]);
  const p = conflictPath("a/笔记.md", "iPhone", new Date("2026-03-05T01:10:00Z"), "Asia/Shanghai", (x) => taken.has(x));
  assert.equal(p, "a/笔记（冲突副本 iPhone 03-05 0910 2）.md");
});

// MARK: 服务

function fakeBucket() {
  const m = new Map<string, { data: Uint8Array; type: string }>();
  return {
    m,
    bucket: {
      put: async (k: string, data: Uint8Array, o?: { httpMetadata?: { contentType?: string } }) => { m.set(k, { data, type: o?.httpMetadata?.contentType ?? "" }); },
      get: async (k: string,options?: {range?:{offset:number;length:number}}) => {
        const v = m.get(k);
        const slice=options?.range;
        return v ? {
          body: new Blob([(slice?v.data.slice(slice.offset,slice.offset+slice.length):v.data) as BlobPart]).stream(), httpMetadata: { contentType: v.type },
          arrayBuffer: async () => v.data.slice().buffer, text: async () => new TextDecoder().decode(v.data),
        } : null;
      },
      delete: async (k: string | string[]) => { for (const x of Array.isArray(k) ? k : [k]) m.delete(x); },
    } as unknown as R2Bucket,
  };
}

function service(over: Partial<NotesDeps> = {}, sql = fakeSql()) {
  const b = fakeBucket();
  const events: number[] = [];
  const indexed: string[] = [];
  const s = new NotesService({
    sql, bucket: b.bucket, blobPrefix: () => "u/U/notes/",
    changed: (seq) => events.push(seq),
    index: async (id) => { indexed.push(id); },
    unindex: () => undefined,
    timeZone: () => "Asia/Shanghai",
    conversation: () => null,
    ...over,
  });
  s.init();
  return { s, b, events, indexed };
}

test("文件夹助理：递归范围、改名跟随 ID、范围外写入确认、删除后不切换同名目录", async () => {
  const { s } = service();
  const folder = s.mkdir("项目", "web");
  await s.saveMd({ path: "项目/子目录/说明.md", baseRev: 0, content: "正文" }, "web");
  await s.saveMd({ path: "项目二/说明.md", baseRev: 0, content: "范围外" }, "web");
  const ctx = { folder: { id: folder.id, path: folder.path } };
  assert.match(s.contextFor(ctx, []), /项目\/子目录\/说明.md/);
  assert.doesNotMatch(s.contextFor(ctx, []), /项目二/);
  const list = s.tools().find((t) => t.name === "note_list")!;
  const listed = await list.run!({ folder: "项目", offset: 0 }, {} as never);
  assert.match(listed.text, /子目录/);
  assert.equal((await list.run!({ folder: "项目", offset: 1 }, {} as never)).text, "");
  await assert.rejects(list.run!({ folder: "项目", offset: -1 }, {} as never), /非负整数/);
  const create = s.tools().find((t) => t.name === "note_create")!;
  assert.match(s.folderApproval(ctx.folder, create, { path: "其他/新笔记.md" })!, /之外/);
  const edit = s.tools().find((t) => t.name === "note_edit")!;
  const move = s.tools().find((t) => t.name === "note_move")!;
  const read = s.tools().find((t) => t.name === "note_read")!;
  assert.equal(s.folderApproval(ctx.folder, edit, { path: "项目/子目录/说明.md" }), null);
  assert.match(s.folderApproval(ctx.folder, edit, { path: "项目二/说明.md" })!, /之外/);
  assert.match(s.folderApproval(ctx.folder, move, { path: "项目/子目录/说明.md", to: "归档/说明.md" })!, /之外/);
  assert.equal(s.folderApproval(ctx.folder, read, { path: "项目二/说明.md" }), null);
  assert.match(s.folderApproval(ctx.folder, { ...edit, name: "table_update" }, {})!, /无法确定/);
  await s.move({ id: folder.id }, "新项目", "web");
  assert.match(s.contextFor(ctx, []), /新项目\/子目录\/说明.md/);
  assert.equal(s.folderApproval(ctx.folder, edit, { path: "新项目/子目录/说明.md" }), null);
  await s.remove({ id: folder.id });
  s.mkdir("项目", "web");
  assert.match(s.contextFor(ctx, []), /已不存在/);
  assert.match(s.folderApproval(ctx.folder, edit, { path: "项目/新.md" })!, /已不存在/);
});

test("助理移动工具支持隐含文件夹和附件，移动后引用完整且保留确认", async () => {
  const { s } = service();
  await s.saveMd({ path: "资料/子目录/说明.md", baseRev: 0, content: "![[资料/子目录/图.png]]" }, "web");
  const file = await s.saveBlob("资料/子目录/图.png", new Uint8Array([1, 2]), "image/png", "web");
  const move = s.tools().find((t) => t.name === "note_move")!;
  assert.equal(move.needsApproval?.({}), true);
  await move.run!({ path: "资料/子目录", to: "资料/归档" }, {} as never);
  assert.equal(s.read({ id: file.id }).note.path, "资料/归档/图.png");
  assert.match(s.read({ path: "资料/归档/说明.md" }).content!, /资料\/归档\/图.png/);
  await move.run!({ path: "资料/归档/图.png", to: "资料/归档/插图.png" }, {} as never);
  assert.match(s.read({ path: "资料/归档/说明.md" }).content!, /资料\/归档\/插图.png/);
});

test("保存、增量清单、自动合并、冲突副本", async () => {
  const { s } = service();
  const a = await s.saveMd({ path: "日记/今天.md", content: "# 今天\n\n上午\n\n下午", baseRev: 0 }, "Mac");
  assert.equal(a.note.rev, 1);
  assert.equal(a.note.title, "今天");
  const seq1 = s.seq();

  // 设备 A 改上午（基于 rev 1）
  const r2 = await s.saveMd({ id: a.note.id, path: "日记/今天.md", content: "# 今天\n\n上午开会\n\n下午", baseRev: 1 }, "Mac");
  assert.equal(r2.note.rev, 2);
  assert.equal(r2.content, undefined);
  // 设备 B 也基于 rev 1 改下午：自动合并
  const r3 = await s.saveMd({ id: a.note.id, path: "日记/今天.md", content: "# 今天\n\n上午\n\n下午写代码", baseRev: 1 }, "iPhone");
  assert.equal(r3.merged, true);
  assert.equal(r3.content, "# 今天\n\n上午开会\n\n下午写代码");
  assert.equal(r3.note.rev, 3);
  // 设备 B 基于 rev 2 改了同一行（下午）：冲突，服务器版本不动，提交的另存副本
  const r4 = await s.saveMd({ id: a.note.id, path: "日记/今天.md", content: "# 今天\n\n上午开会\n\n下午休息", baseRev: 2 }, "iPhone");
  assert.ok(r4.conflict);
  assert.match(r4.conflict!.path, /^日记\/今天（冲突副本 iPhone \d\d-\d\d \d{4}）\.md$/);
  assert.equal(r4.note.rev, 3);
  assert.equal(r4.content, "# 今天\n\n上午开会\n\n下午写代码");

  const ch = s.changes(seq1);
  assert.deepEqual(ch.changes.map((c) => c.path).sort(), ["日记/今天.md", r4.conflict!.path].sort());
  assert.equal(s.changes(ch.seq).changes.length, 0);

  // 内容相同的重复提交不产生新版本
  const same = await s.saveMd({ id: a.note.id, path: "日记/今天.md", content: r3.content!, baseRev: 1 }, "Mac");
  assert.equal(same.note.rev, 3);
  assert.equal(s.revisions(a.note.id).length, 3);
  assert.equal(s.revision(a.note.id, 1), "# 今天\n\n上午\n\n下午");
});

test("两台设备各自新建同名笔记：合并或另存副本，路径大小写不敏感", async () => {
  const { s } = service();
  await s.saveMd({ path: "Inbox.md", content: "甲", baseRev: 0, id: crypto.randomUUID().toUpperCase() }, "Mac");
  const r = await s.saveMd({ path: "inbox.md", content: "乙", baseRev: 0, id: crypto.randomUUID().toUpperCase() }, "iPhone");
  assert.ok(r.conflict);
  assert.equal(r.note.path, "Inbox.md");
  await assert.rejects(s.saveMd({ path: "../x.md", content: "", baseRev: 0 }, null), /路径不合法/);
});

test("移动更新链接；删除检查版本；反向链接；文件夹移动", async () => {
  const { s } = service();
  const t = await s.saveMd({ path: "概念/复利.md", content: "# 复利\n时间的朋友", baseRev: 0 }, null);
  const a = await s.saveMd({ path: "读书/投资.md", content: "参考 [[复利]] 和 [[概念/复利|它]]。", baseRev: 0 }, null);
  await s.saveMd({ path: "其他.md", content: "无关 [[复利#定义]]", baseRev: 0 }, null);
  assert.deepEqual(s.backlinks("概念/复利.md").map((b) => b.note.path).sort(), ["其他.md", "读书/投资.md"]);

  const mv = await s.move({ id: t.note.id }, "概念/复利效应.md", null);
  assert.equal(mv.moved[0].path, "概念/复利效应.md");
  assert.equal(mv.relinked.length, 2);
  assert.equal(s.read({ id: a.note.id }).content, "参考 [[复利效应]] 和 [[概念/复利效应|它]]。");
  assert.equal(s.read({ path: "其他.md" }).content, "无关 [[复利效应#定义]]");
  assert.deepEqual(s.backlinks("概念/复利效应.md").length, 2);

  // 文件夹改名
  const fm = await s.move({ from: "概念" }, "知识/概念", null);
  assert.equal(fm.moved[0].path, "知识/概念/复利效应.md");
  assert.equal(fm.moved[0].id, t.note.id);
  await assert.rejects(s.move({ from: "知识" }, "知识/概念/子", null), /自己里面/);

  // 删除：版本过期拒绝
  const cur = s.read({ id: a.note.id }).note;
  await assert.rejects(s.remove({ id: a.note.id }, cur.rev - 1), /新的修改/);
  const del = await s.remove({ id: a.note.id }, cur.rev);
  assert.equal(del[0].deleted, true);
  assert.throws(() => s.read({ id: a.note.id }), /不存在/);
  // 路径可以重新使用
  const again = await s.saveMd({ path: "读书/投资.md", content: "新的", baseRev: 0 }, null);
  assert.notEqual(again.note.id, a.note.id);
});

test("改标题：其他笔记里的 [[笔记#标题]] 跟着改；note_read 读一节", async () => {
  const { s } = service();
  const t = await s.saveMd({ path: "概念/复利.md", content: "# 复利\n## 定义\n利滚利 ^def\n## 例子\n存钱", baseRev: 0 }, null);
  const a = await s.saveMd({ path: "a.md", content: "[[复利#定义]] [[概念/复利#复利#定义|别名]] [[复利#例子]] [[复利#^def]]", baseRev: 0 }, null);
  const b = await s.saveMd({ path: "b.md", content: "无关 [[别的#定义]]", baseRev: 0 }, null);
  await s.saveMd({ id: t.note.id, path: "概念/复利.md", content: "# 复利\n## 含义\n利滚利 ^def\n## 例子\n存钱", baseRev: t.note.rev }, null);
  assert.equal(s.read({ id: a.note.id }).content, "[[复利#含义]] [[概念/复利#复利#含义|别名]] [[复利#例子]] [[复利#^def]]");
  assert.equal(s.read({ id: b.note.id }).note.rev, 1);
  // 加标题不算改名
  const cur = s.read({ id: t.note.id }).note;
  await s.saveMd({ id: t.note.id, path: "概念/复利.md", content: "# 复利\n## 新的\n## 含义2\n利滚利 ^def\n## 例子\n存钱", baseRev: cur.rev }, null);
  assert.match(s.read({ id: a.note.id }).content ?? "", /复利#含义\]\]/);

  const read = s.tools().find((x) => x.name === "note_read")!;
  const r1 = await read.run({ path: "复利#例子" }, {} as never);
  assert.match((r1 as { text: string }).text, /## 例子\n存钱$/);
  const r2 = await read.run({ path: "概念/复利.md#^def" }, {} as never);
  assert.match((r2 as { text: string }).text, /利滚利$/);
  await assert.rejects(read.run({ path: "复利#没有" }, {} as never), /没有「没有」/);
});

test("附件的反向链接：哪些笔记引用了它", async () => {
  const { s } = service();
  await s.saveBlob("附件/看板.html", new Uint8Array([60]), "text/html", null);
  await s.saveMd({ path: "项目/方案.md", baseRev: 0, content: "# 方案\n\n![[看板.html]]\n" }, null);
  await s.saveMd({ path: "周报.md", baseRev: 0, content: "见 [[附件/看板.html|看板]]\n" }, null);
  await s.saveMd({ path: "无关.md", baseRev: 0, content: "[[看板]]\n" }, null);
  const r = s.backlinks("附件/看板.html");
  assert.deepEqual(r.map((x) => x.note.path).sort(), ["周报.md", "项目/方案.md"]);
  assert.deepEqual(r.find((x) => x.note.path === "项目/方案.md")!.lines, ["![[看板.html]]"]);
});

test("附件的反向链接：文件名里的非英文字母大小写、组合字符写法不同也认", async () => {
  const { s } = service();
  await s.saveBlob("附件/RÉSUMÉ.pdf", new Uint8Array([1]), "application/pdf", null);
  await s.saveBlob("附件/Q3报告.pdf", new Uint8Array([1]), "application/pdf", null);
  await s.saveMd({ path: "小写.md", baseRev: 0, content: "[[résumé.pdf]]\n" }, null);
  await s.saveMd({ path: "拆开写.md", baseRev: 0, content: `[[${"RÉSUMÉ.pdf".normalize("NFD")}]]\n` }, null);
  await s.saveMd({ path: "中英混合.md", baseRev: 0, content: "[[q3报告.pdf]]\n" }, null);
  assert.deepEqual(s.backlinks("附件/RÉSUMÉ.pdf").map((x) => x.note.path).sort(), ["小写.md", "拆开写.md"]);
  assert.deepEqual(s.backlinks("附件/Q3报告.pdf").map((x) => x.note.path), ["中英混合.md"]);
});

test("附件、文件夹、搜索、标签", async () => {
  const { s, b } = service();
  const img = await s.saveBlob("附件/图.png", new Uint8Array([1, 2, 3]), "image/png", null);
  assert.equal(img.kind, "file");
  assert.equal(b.m.size, 1);
  const img2 = await s.saveBlob("附件/图.png", new Uint8Array([4, 5]), "image/png", null);
  assert.equal(img2.rev, 2);
  assert.equal(b.m.size, 1, "旧版本附件已删除");
  await assert.rejects(s.saveMd({ path: "附件/图.png/x.md", content: "", baseRev: 0 }, null), /占用/);
  s.mkdir("空文件夹", null);
  await s.saveMd({ path: "a.md", content: "# 苹果\n红色的水果 #水果", baseRev: 0 }, null);
  await s.saveMd({ path: "b.md", content: "香蕉是黄色的 #水果 #黄色", baseRev: 0 }, null);
  assert.deepEqual(s.search("水果").map((h) => h.note.path).sort(), ["a.md", "b.md"]);
  assert.deepEqual(s.search("苹果 红色").map((h) => h.note.path), ["a.md"]);
  assert.deepEqual(s.tags()[0], { tag: "水果", count: 2 });
  const del = await s.remove({ path: "空文件夹" });
  assert.equal(del.length, 1);
});

test("HTTP 接口和助理工具", async () => {
  const conv = { id: "C1", title: "京都旅行", createdAt: 0, updatedAt: 0 };
  const { s, events } = service({
    conversation: (id) => id === "C1" ? {
      conv,
      messages: [
        { id: "M1", role: "user", text: "帮我排三天行程", toolCalls: [], isError: false, isNote: false, createdAt: Date.UTC(2026, 2, 1, 2) },
        { id: "M2", role: "assistant", text: "## 第一天\n清水寺", toolCalls: [], isError: false, isNote: false, createdAt: Date.UTC(2026, 2, 1, 2, 1) },
      ],
    } : null,
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const url = new URL("http://x/api" + path);
    const res = await s.handleHTTP(new Request(url, { method, body: body === undefined ? undefined : JSON.stringify(body) }), url.pathname.replace(/^\/api/, "").split("/").filter(Boolean).map(decodeURIComponent), url, "网页");
    return { status: res.status, body: await res.json() as any };
  };
  let r = await call("PUT", "/notes/file", { path: "x.md", content: "hi", baseRev: 0 });
  assert.equal(r.status, 200);
  assert.ok(events.length > 0);
  r = await call("GET", "/notes?since=0");
  assert.equal(r.body.changes.length, 1);
  r = await call("GET", "/notes/file?path=x.md");
  assert.equal(r.body.content, "hi");
  r = await call("PUT", "/notes/file", { path: "x.txt", content: "", baseRev: 0 });
  assert.equal(r.status, 400);

  // 导出整段对话 / 单条消息 / 追加
  r = await call("POST", "/notes/from-chat", { convId: "c1" });
  assert.equal(r.body.note.path, "AI 对话/京都旅行.md");
  r = await call("GET", "/notes/file?path=" + encodeURIComponent("AI 对话/京都旅行.md"));
  assert.match(r.body.content, /conversation: C1/);
  assert.match(r.body.content, /## 我\n\n帮我排三天行程/);
  r = await call("POST", "/notes/from-chat", { convId: "C1", messageIds: ["M2"] });
  assert.equal(r.body.note.path, "AI 对话/第一天.md");
  r = await call("POST", "/notes/from-chat", { convId: "C1", messageIds: ["M2"], appendTo: "x.md" });
  assert.match(r.body.note.path, /x\.md/);
  assert.match(s.read({ path: "x.md" }).content!, /^hi\n\n---\n\n> 来自对话「京都旅行」· 2026-03-01 10:01\n\n## 第一天\n清水寺\n$/);

  // 工具：新建不需确认，改已有需要确认
  const tools = Object.fromEntries(s.tools().map((t) => [t.name, t]));
  assert.ok(!tools.note_create.needsApproval);
  // 改内容直接写（有历史版本可以退回）；移动、删除仍然要确认
  for (const n of ["note_append", "note_edit"]) assert.ok(!tools[n].needsApproval, n);
  for (const n of ["note_move", "note_delete"]) assert.equal(tools[n].needsApproval!({}), true, n);
  for (const n of ["note_append", "note_edit", "note_move", "note_delete"]) assert.equal(tools[n].sideEffect, true, n);
  // 改内容的工具读过外部内容后也直接执行；移动、删除不是
  for (const n of ["note_append", "note_edit"]) assert.equal(tools[n].reversible, true, n);
  for (const n of ["note_move", "note_delete"]) assert.ok(!tools[n].reversible, n);
  const ctx = {} as never;
  const out = await tools.note_create.run!({ path: "旅行/清单", content: "- 护照" }, ctx);
  assert.match(out.text, /旅行\/清单\.md/);
  await assert.rejects(tools.note_create.run!({ path: "旅行/清单.md", content: "x" }, ctx), /已经存在/);
  await tools.note_edit.run!({ path: "旅行/清单.md", old_text: "- 护照", new_text: "- 护照\n- 充电器" }, ctx);
  assert.equal(s.read({ path: "旅行/清单.md" }).content, "- 护照\n- 充电器");
  assert.match((await tools.note_read.run!({ path: "清单" }, ctx)).text, /充电器/);
  assert.match((await tools.note_search.run!({ query: "充电器" }, ctx)).text, /旅行\/清单\.md/);
});

test("今天的手帐删掉重建：今天在首页说过的话补回随心聊（客气话、昨天的不补，不重复）", async () => {
  const now = Date.now();
  const msgs = [
    { text: "下午三点约了王总", createdAt: now - 2_000 },
    { text: "好的", createdAt: now - 1_000 },
    { text: "昨天的事", createdAt: now - 30 * 3600_000 },
  ];
  const { s } = service({ homeMessages: () => msgs });
  const p = s.dailyNotePath()!;
  // 客户端（网页、iOS）自己按模板新建：服务器补上，并把内容返回
  const r = await s.saveMd({ path: p, baseRev: 0, content: "# 今天\n\n## 随手记\n\n## 随心聊\n\n## 明天\n" }, null);
  assert.equal(r.merged, true);
  assert.match(r.content!, /## 随心聊\n\n- \d\d:\d\d 下午三点约了王总\n\n## 明天/);
  assert.doesNotMatch(r.content!, /好的|昨天的事/);
  // 删掉后首页再记一条：先补以前的，再记这一条
  await s.remove({ id: r.note.id });
  await s.jot("再记一条", null, "随心聊");
  const c = s.read({ path: p }).content!;
  assert.match(c, /王总\n- \d\d:\d\d 再记一条/);
  assert.equal(c.match(/王总/g)!.length, 1);
  // 别的笔记不补
  const o = await s.saveMd({ path: "别的.md", baseRev: 0, content: "x" }, null);
  assert.equal(o.content, undefined);
});

test("以前放进去的日记模板补上「随心聊」，只补一次", async () => {
  const { s } = service();
  await s.saveMd({ path: "模板/日记.md", baseRev: 0, content: "# {{date}}\n\n## 随手记\n\n## 明天\n" }, null);
  const day = await s.ensureToday(null);
  assert.equal(s.read({ path: "模板/日记.md" }).content, "# {{date}}\n\n## 随手记\n\n## 随心聊\n\n## 明天\n");
  assert.match(s.read({ id: day.id }).content!, /## 随手记\n\n## 随心聊\n\n## 明天/);
  // 用户自己删掉后不再加回
  const tpl = s.read({ path: "模板/日记.md" }).note;
  await s.saveMd({ id: tpl.id, path: tpl.path, baseRev: tpl.rev, content: "# {{date}}\n\n## 随手记\n" }, null);
  await s.seedTemplates(null);
  assert.equal(s.read({ path: "模板/日记.md" }).content, "# {{date}}\n\n## 随手记\n");
});

test("默认模板只放一次；今天的日记", async () => {
  const { s } = service();
  const r = await s.seedTemplates("Mac");
  assert.equal(r.seeded.length, DEFAULT_TEMPLATES.length);
  assert.ok(s.read({ path: "模板/日记.md" }).content?.includes("{{date}}"));
  // 删掉后不再补回
  await s.remove({ path: "模板" });
  assert.deepEqual((await s.seedTemplates("Mac")).seeded, []);
  // 用户自己点「补回默认模板」：没有的都重新放一份；还在的（包括改过的）不动
  assert.equal((await s.seedTemplates("Mac", true)).seeded.length, DEFAULT_TEMPLATES.length);
  const meeting = s.read({ path: "模板/会议.md" }).note;
  await s.saveMd({ id: meeting.id, path: meeting.path, baseRev: meeting.rev, content: "我改过的会议模板" }, "Mac");
  await s.remove({ path: "模板/人.md" });
  assert.deepEqual((await s.seedTemplates("Mac", true)).seeded, ["模板/人.md"]);
  assert.equal(s.read({ path: "模板/会议.md" }).content, "我改过的会议模板");
  assert.deepEqual((await s.seedTemplates("Mac", true)).seeded, []);
  await s.remove({ path: "模板" });
  assert.deepEqual((await s.seedTemplates("Mac")).seeded, []);

  const t = Object.fromEntries(s.tools().map((x) => [x.name, x]));
  const p = s.dailyNotePath()!;
  assert.match(p, /^日记\/\d{4}-\d{2}-\d{2}\.md$/);
  assert.ok(!t.note_daily_append.needsApproval);
  await t.note_daily_append.run!({ content: "- 买牛奶" }, {} as never);
  assert.equal(s.read({ path: p }).content, "- 买牛奶\n");

  await t.note_daily_append.run!({ content: "- 跑步" }, {} as never);
  assert.equal(s.read({ path: p }).content, "- 买牛奶\n\n- 跑步\n");

  // 有日记模板时按模板新建
  const { s: s2 } = service();
  await s2.seedTemplates(null);
  const t2 = Object.fromEntries(s2.tools().map((x) => [x.name, x]));
  await t2.note_daily_append.run!({ content: "记一笔" }, {} as never);
  const c = s2.read({ path: s2.dailyNotePath()! }).content!;
  assert.match(c, /^---\ntype: 手帐\ndate: \d{4}-\d{2}-\d{2}\ntags: \[日记\]/);
  assert.match(c, /## 明天\n\n记一笔\n$/);
  assert.doesNotMatch(c, /\{\{/);

});

test("模板：每种类型一个；新加的默认模板补放一次；过时的旧模板一次性进回收站", async () => {
  const { s } = service();
  const sql = (s as any).d.sql as SqlStorage;
  sql.exec("INSERT INTO notes_meta (k, v) VALUES ('templates_seeded', ?)", JSON.stringify(["日记", "待办", "会议记录", "读书笔记", "项目", "周回顾"]));
  await s.saveMd({ path: "模板/日记.md", content: "我改过的日记模板", baseRev: 0 }, "Mac");
  for (const n of ["待办", "会议记录", "读书笔记", "周回顾", "文章"]) await s.saveMd({ path: `模板/${n}.md`, content: `旧的${n}`, baseRev: 0 }, "Mac");
  assert.deepEqual((await s.seedTemplates("Mac")).seeded, ["模板/会议.md", "模板/人.md", "模板/组织.md", "模板/日程.md", "模板/文档.md", "模板/博客.md", "模板/回顾.md", "模板/视图.md", "模板/网页翻译.md", "模板/图文对照.md", "模板/讨论纪要.md", "模板/分章长文.md"]);
  assert.equal(s.read({ path: "模板/日记.md" }).content, "我改过的日记模板");
  assert.throws(() => s.read({ path: "模板/周回顾.md" }), /不存在/);
  assert.deepEqual(s.trash().entries.map((e) => e.path).sort(), ["模板/会议记录.md", "模板/周回顾.md", "模板/待办.md", "模板/文章.md", "模板/读书笔记.md"].sort());
  // 只清一次：恢复回来的不再删；删掉的默认模板不再补
  await s.restore(s.trash().entries.filter((e) => e.path === "模板/待办.md").map((e) => e.id), null);
  await s.remove({ path: "模板/人.md" });
  assert.deepEqual((await s.seedTemplates("Mac")).seeded, []);
  assert.equal(s.read({ path: "模板/待办.md" }).content, "旧的待办");
  assert.deepEqual(DEFAULT_TEMPLATES.map((t) => t.name), ["日记", "会议", "人", "组织", "日程", "项目", "文档", "博客", "回顾", "视图", "网页翻译", "图文对照", "讨论纪要", "分章长文"]);
  const types = s.pageTypes();
  assert.equal(types.find((t) => t.type === "会议")!.template, "模板/会议.md");
});

test("待办：汇总、勾选（重复）、改日期、工具、日历订阅", async () => {
  const { s } = service({ objectId: () => "a".repeat(64) });
  const today = (s as any).today() as string;
  const n = await s.saveMd({ path: "工作.md", baseRev: 0, content: "# 工作\n\n- [ ] 周报 🔁 every week 📅 2026-01-02\n- [ ] 报价 📅 2999-01-01\n- [x] 完成的\n- [ ]\n- [ ]   \n- [ ] \n" }, "Mac");
  await s.saveMd({ path: "模板/待办.md", baseRev: 0, content: "- [ ] 模板里的不算 📅 2026-01-01" }, "Mac");
  const res = await s.handleHTTP(new Request("https://x.test/api/notes/tasks"), ["notes", "tasks"], new URL("https://x.test/api/notes/tasks"), "web");
  const list = await res.json() as { today: string; tasks: { text: string; line: number; raw: string }[] };
  assert.equal(list.today, today);
  assert.deepEqual(list.tasks.map((t) => t.text), ["周报", "报价"]);
  assert.ok(!s.allTasks().some((t) => t.text === ""), "只有方括号、没写内容的不进汇总");

  // 勾选重复的：上面多出下一次，原来那条完成
  const r = await s.toggleTaskIn({ id: n.note.id, line: 2, raw: list.tasks[0].raw }, "web");
  const lines = r.note && s.read({ id: n.note.id }).content!.split("\n");
  assert.equal(lines![2], "- [ ] 周报 🔁 every week 📅 2026-01-09");
  assert.equal(lines![3], `- [x] 周报 🔁 every week 📅 2026-01-02 ✅ ${today}`);
  // 行号过期了也能按原文找到
  await s.setTaskDateIn({ id: n.note.id, line: 3, raw: "- [ ] 报价 📅 2999-01-01", field: "due", value: "2999-02-02" }, "web");
  assert.match(s.read({ id: n.note.id }).content!, /- \[ \] 报价 📅 2999-02-02/);
  await assert.rejects(s.toggleTaskIn({ id: n.note.id, line: 4, raw: "- [ ] 不存在" }, "web"), /别处被改过/);

  const t = Object.fromEntries(s.tools().map((x) => [x.name, x]));
  const out = (await t.note_tasks.run!({}, {} as never)).text;
  assert.match(out, /## 已过期\n- \[ \] 周报 到期 2026-01-09 重复 every week —「工作\.md」第 3 行/);
  assert.match(out, /## 以后\n- \[ \] 报价 到期 2999-02-02/);
  assert.match((await t.note_tasks.run!({ query: "done" }, {} as never)).text, /找到 2 条/);
  assert.ok(!t.note_task_update.needsApproval);
  await t.note_task_update.run!({ path: "工作.md", line: 6, action: "toggle" }, {} as never);
  assert.match(s.read({ id: n.note.id }).content!, /- \[ \] 完成的\n/);
  await assert.rejects(t.note_task_update.run!({ path: "工作.md", line: 1, action: "toggle" }, {} as never), /不是待办/);

  // 订阅地址：生成、凭令牌访问、重新生成后旧的失效
  const url1 = s.resetFeed("https://agent.test")!;
  assert.match(url1, /^https:\/\/agent\.test\/api\/cal\/a{64}\/[A-Za-z0-9_-]{32}\.ics$/);
  const tok1 = /\/([^/]+)\.ics$/.exec(url1)![1];
  const ics = await s.feedICS(tok1);
  assert.match(ics!, /SUMMARY:☐ 周报/);
  assert.match(ics!, /URL:https:\/\/agent\.test\/notes\//);
  assert.equal(await s.feedICS("wrong"), null);
  s.resetFeed("https://agent.test");
  assert.equal(await s.feedICS(tok1), null);
});

test("Agent 侧栏的页面上下文：附上笔记内容（同一版本不重复）、引用的附件、选中的文字、输出位置", async () => {
  const { s } = service();
  await s.saveBlob("客户/规格.pdf", new Uint8Array([1, 2, 3]), "application/pdf", null);
  const a = await s.saveMd({ path: "客户/需求.md", content: "# A 客户需求\n50 套，见 ![[规格.pdf]] 和 [[不存在.pdf]]", baseRev: 0 }, null);
  const ctx = { note: { id: a.note.id, path: a.note.path }, selection: "50 套", output: "note" as const };
  const t1 = s.contextFor(ctx, []);
  assert.match(t1, /用户正在看笔记「客户\/需求\.md」/);
  assert.match(t1, /<note path="客户\/需求\.md">\n# A 客户需求\n50 套/);
  assert.match(t1, /引用的附件：「客户\/规格\.pdf」（3 字节）/);
  assert.doesNotMatch(t1, /「不存在/);
  assert.match(t1, /<selection>\n50 套\n<\/selection>/);
  assert.match(t1, /用 note_edit 改「客户\/需求\.md」/);
  // 同一版本第二次：不重复内容
  const t2 = s.contextFor({ ...ctx, selection: null, output: "answer" }, [{ contextBlock: t1 } as never]);
  assert.match(t2, /没有改动/);
  assert.doesNotMatch(t2, /<note /);
  assert.match(t2, /默认只在侧栏里回答/);
  // 改过之后再给
  await s.saveMd({ id: a.note.id, path: a.note.path, content: "# A 客户需求\n80 套", baseRev: a.note.rev }, null);
  assert.match(s.contextFor(ctx, [{ contextBlock: t1 } as never]), /80 套/);
  assert.match(s.contextFor({ ...ctx, output: "new_note" }, []), /note_create 新建（放在「客户」，正文开头注明「来源：\[\[需求\]\]」）/);
  assert.match(s.contextFor({ note: { id: "NOPE", path: "x.md" } }, []), /已经不存在/);
  // 点 ✨ 时带上的位置：回答就是要放在那里的内容，不用 note_edit
  const here = s.contextFor({ ...ctx, anchor: { selected: true, before: "# A 客户需求\n", after: "" } }, []);
  assert.match(here, /替换选中的文字/);
  assert.match(here, /<around>\n# A 客户需求\n⟨这里⟩\n<\/around>/);
  assert.match(here, /不要调用 note_edit/);
  assert.doesNotMatch(here, /用 note_edit 改/);
  assert.match(s.contextFor({ ...ctx, selection: null, anchor: { selected: false, before: "a", after: "b" } }, []), /插入到光标处[\s\S]*a⟨这里⟩b/);
});

test("首页发的消息：说明已记进今日手帐，不附全文", async () => {
  const { s } = service();
  const r = await s.jot("下午三点和王总通话", null);
  const t = s.contextFor({ note: { id: r.note.id, path: r.note.path }, output: "answer", source: "home" }, []);
  assert.match(t, new RegExp(`首页就是今天的手帐「${r.note.path.replace(/[.\/]/g, "\\$&")}」`));
  assert.match(t, /不要再用 note_jot/);
  assert.doesNotMatch(t, /<note /);
  assert.doesNotMatch(t, /王总/);
});

test("随手记 / 随心聊：助理记的进随手记、首页说的话进随心聊（没有手帐就按模板新建），日记文件夹里没写 type 的按手帐", async () => {
  const { s } = service();
  await s.seedTemplates("Mac");
  const t = Object.fromEntries(s.tools().map((x) => [x.name, x]));
  assert.equal(t.note_jot.needsApproval, undefined);
  await t.note_jot.run!({ text: "客户说下周要样品" }, {} as never);
  const res = await s.handleHTTP(new Request("https://x.test/api/notes/journal", { method: "POST", body: JSON.stringify({ text: "想到一个标题\n第二行" }) }), ["notes", "journal"], new URL("https://x.test/api/notes/journal"), "web");
  const saved = await res.json() as { note: { path: string } };
  const p = s.dailyNotePath()!;
  assert.equal(saved.note.path, p);
  const c = s.read({ path: p }).content!;
  assert.match(c, /^---\ntype: 手帐\n/);
  assert.match(c, /## 随手记\n\n- \d\d:\d\d 客户说下周要样品\n\n## 随心聊\n\n- \d\d:\d\d 想到一个标题\n  第二行\n\n## 明天\n/);
  const bad = await s.handleHTTP(new Request("https://x.test/api/notes/journal", { method: "POST", body: JSON.stringify({ text: "  " }) }), ["notes", "journal"], new URL("https://x.test/api/notes/journal"), "web");
  assert.equal(bad.status, 400);
  const old = await s.saveMd({ path: "日记/2026-01-01.md", content: "# 老日记", baseRev: 0 }, null);
  assert.equal(s.pageIndex().find((x) => x.id === old.note.id)!.type, "手帐");
  assert.match(s.contextFor({ note: { id: old.note.id, path: old.note.path } }, []), /类型是「手帐」[\s\S]*整理今天/);
});

test("快速添加待办：记进今天手帐的随手记，末尾 @明天 当到期日，也可以直接给日期", async () => {
  const { s } = service();
  await s.seedTemplates("Mac");
  const post = (body: unknown) => s.handleHTTP(new Request("https://x.test/api/notes/tasks/add", { method: "POST", body: JSON.stringify(body) }), ["notes", "tasks", "add"], new URL("https://x.test/api/notes/tasks/add"), "web");
  const today = s.today();
  const r1 = await (await post({ text: "交报价单 @明天" })).json() as { line: string; note: { path: string } };
  const tomorrow = new Date(Date.parse(today + "T00:00:00Z") + 86400_000).toISOString().slice(0, 10);
  assert.equal(r1.line, `- [ ] 交报价单 📅 ${tomorrow}`);
  assert.equal(r1.note.path, s.dailyNotePath());
  await post({ text: "订机票", due: "2026-12-20" });
  await post({ text: "随便想想 @不是日期" });
  const c = s.read({ path: r1.note.path }).content!;
  assert.match(c, new RegExp(`## 随手记\\n\\n- \\[ \\] 交报价单 📅 ${tomorrow}\\n- \\[ \\] 订机票 📅 2026-12-20\\n- \\[ \\] 随便想想 @不是日期\\n`));
  assert.ok(s.allTasks().some((t) => t.text === "订机票" && t.due === "2026-12-20"));
  assert.equal((await post({ text: " " })).status, 400);
  assert.equal((await post({ text: "x", due: "明天" })).status, 400);
});

test("页面类型：模板定义新类型（大类、助理、快捷指令、输出），助理侧栏按类型带说明和查询结果", async () => {
  const { s } = service();
  await s.saveMd({ path: "模板/客户档案.md", baseRev: 0, content: "---\ntype: 客户档案\n大类: 实体\n助理: 新进展追加到「往来」\n快捷指令: [汇总进展, 起草邮件]\n输出: 回答\n---\n# {{title}}" }, null);
  const t = s.pageTypes().find((x) => x.type === "客户档案")!;
  assert.deepEqual({ c: t.category, a: t.actions, o: t.output, i: t.instructions }, { c: "实体", a: ["汇总进展", "起草邮件"], o: "answer", i: "新进展追加到「往来」" });
  const hd = await s.saveMd({ path: "客户/华东机械.md", baseRev: 0, content: "---\ntype: 客户档案\n---\n# 华东机械\n\n```pages\nlinks: this\nview: timeline\n```\n" }, null);
  await s.saveMd({ path: "会议/周一.md", baseRev: 0, content: "---\ntype: 会议\ndate: 2026-12-07\n---\n# 周一例会\n\n和 [[华东机械]] 确认了交期。" }, null);
  await s.saveMd({ path: "会议/周二.md", baseRev: 0, content: "---\ntype: 会议\ndate: 2026-12-08\n---\n# 周二\n无关" }, null);
  const ctx = s.contextFor({ note: { id: hd.note.id, path: hd.note.path } }, []);
  assert.match(ctx, /类型是「客户档案」，属于「实体」类/);
  assert.match(ctx, /新进展追加到「往来」/);
  assert.match(ctx, /查询块 `pages`（links: this；view: timeline）的结果：\n- 2026-12-07 \[\[会议\/周一\]\]（会议）：和 华东机械 确认了交期。/);
  assert.doesNotMatch(ctx, /周二/);
  // 模板文件夹里的页面不出现在查询结果里
  assert.equal(s.queryPages("type: 客户档案").pages.map((p) => p.path).join(), "客户/华东机械.md");
});

test("子页面：note_create 带 parent 写上级；助理侧栏带上上级和子页面", async () => {
  const { s } = service();
  const proj = await s.saveMd({ path: "项目/华东机械改造.md", baseRev: 0, content: "---\ntype: 项目\n---\n# 改造" }, null);
  const t = Object.fromEntries(s.tools().map((x) => [x.name, x]));
  await t.note_create.run!({ path: "文档/方案 v1.md", content: "---\ntype: 文档\n---\n# 方案", parent: "[[华东机械改造]]" }, {} as never);
  const doc = s.read({ path: "文档/方案 v1.md" });
  assert.equal(doc.content, '---\n上级: "[[华东机械改造]]"\ntype: 文档\n---\n# 方案');
  assert.match(s.contextFor({ note: { id: proj.note.id, path: proj.note.path } }, []), /子页面（属性「上级」指向它）：\[\[文档\/方案 v1\]\]/);
  assert.match(s.contextFor({ note: { id: doc.note.id, path: doc.note.path } }, []), /上级页面是 \[\[华东机械改造\]\]/);
  assert.equal(s.queryPages("children: this", { path: proj.note.path, content: "" }).pages.length, 1);
});

test("首页打开今天的手帐：没有就按日记模板新建，有就直接返回", async () => {
  const { s } = service();
  await s.seedTemplates("Mac");
  const call = async () => (await (await s.handleHTTP(new Request("https://x.test/api/notes/today", { method: "POST" }), ["notes", "today"], new URL("https://x.test/api/notes/today"), "web")).json()) as { note: { id: string; path: string } };
  const a = await call();
  assert.equal(a.note.path, s.dailyNotePath());
  assert.match(s.read({ id: a.note.id }).content!, /^---\ntype: 手帐\n/);
  const b = await call();
  assert.equal(b.note.id, a.note.id);
});

test("回收站：删除放进回收站，文件夹算一项；恢复用原来的 id（位置被占就改名）；彻底删除、清空、过期", async () => {
  const sql = fakeSql();
  let days = 30;
  const { s, b } = service({ settings: () => noteSettings({ notesTrashDays: days }) }, sql);
  const a = await s.saveMd({ path: "客户/华东/需求.md", content: "# 需求\n50 套", baseRev: 0 }, null);
  const f = await s.saveBlob("客户/华东/规格.pdf", new Uint8Array([1, 2, 3]), "application/pdf", null);
  const solo = await s.saveMd({ path: "随手.md", content: "一条", baseRev: 0 }, null);
  s.mkdir("客户", null);
  assert.equal(b.m.size, 1);

  await s.remove({ id: solo.note.id }, null, "网页");
  const dir = await s.remove({ path: "客户" }, null, "网页");
  assert.ok(dir.every((n) => n.deleted));
  assert.equal(b.m.size, 1, "附件文件留在回收站里");
  let t = s.trash();
  assert.equal(t.days, 30);
  assert.deepEqual(t.entries.map((e) => [e.path, e.kind, e.count]), [["客户", "dir", 2], ["随手.md", "md", 1]]);
  assert.ok(t.entries[0].expiresAt! > Date.now() + 29 * 86_400_000);
  assert.equal(s.trashContent(solo.note.id).content, "一条");

  // 原位置被占用：恢复成「随手 (恢复).md」，id 不变，内容回来
  const taken = await s.saveMd({ path: "随手.md", content: "新的", baseRev: 0 }, null);
  const r1 = await s.restore([t.entries[1].id], null);
  assert.equal(r1.restored[0].id, solo.note.id);
  assert.equal(r1.restored[0].path, "随手 (恢复).md");
  assert.equal(r1.restored[0].deleted, false);
  assert.equal(s.read({ id: solo.note.id }).content, "一条");
  assert.equal(s.read({ id: taken.note.id }).content, "新的");
  // 增量清单里是同一个 id 复活（各端按普通更新下载）
  assert.ok(s.changes(0).changes.some((c) => c.id === solo.note.id && !c.deleted && c.rev > solo.note.rev));

  // 整个文件夹恢复：附件文件也回来
  const r2 = await s.restore([t.entries[0].id], null);
  assert.deepEqual(r2.restored.map((n) => n.path).sort(), ["客户", "客户/华东/规格.pdf", "客户/华东/需求.md"]);
  assert.equal(s.read({ id: a.note.id }).content, "# 需求\n50 套");
  const fr = s.read({ id: f.id });
  assert.ok(fr.blobKey && b.m.has(fr.blobKey));
  assert.equal(s.trash().entries.length, 0);

  // 手机上一个个删掉文件、再删文件夹：回收站里算一项
  await s.remove({ id: f.id }, null, "iPhone");
  await s.remove({ id: a.note.id }, null, "iPhone");
  await s.remove({ path: "客户" }, null, "iPhone");
  t = s.trash();
  assert.deepEqual(t.entries.map((e) => [e.path, e.count]), [["客户", 2]]);
  // 只由路径隐含的文件夹（没有自己的条目）：回收站里显示成文件夹
  await s.saveMd({ path: "归档/2025/总结.md", content: "总结", baseRev: 0 }, null);
  await s.saveBlob("归档/2025/合影.png", new Uint8Array([1]), "image/png", null);
  await s.remove({ path: "归档" });
  assert.deepEqual(s.trash().entries.map((e) => [e.path, e.kind, e.count]), [["归档", "dir", 2], ["客户", "dir", 2]]);
  await s.purge([s.trash().entries[0].id]);

  // 彻底删除：附件文件和历史版本都删掉
  await s.purge([t.entries[0].id]);
  assert.equal(s.trash().entries.length, 0);
  assert.equal(b.m.size, 0);
  assert.deepEqual(s.revisions(a.note.id), []);

  // 过期自动删除；清空
  const x = await s.saveMd({ path: "旧.md", content: "旧", baseRev: 0 }, null);
  const y = await s.saveMd({ path: "新.md", content: "新", baseRev: 0 }, null);
  await s.remove({ id: x.note.id });
  await s.remove({ id: y.note.id });
  sql.exec("UPDATE note_trash SET deleted_at = ? WHERE id = ?", Date.now() - 8 * 86_400_000, x.note.id);
  // alarm 按最早到期的那一项安排：保留 30 天时还早，改成 7 天后已经到期
  assert.ok(s.nextPurgeAt()! > Date.now() + 20 * 86_400_000);
  days = 7;
  assert.ok(s.nextPurgeAt()! <= Date.now());
  assert.equal(await s.purgeExpired(), 1);
  assert.deepEqual(s.trash().entries.map((e) => e.path), ["新.md"]);
  days = -1;
  assert.equal(s.nextPurgeAt(), null);
  assert.equal(s.trash().entries[0].expiresAt, null);
  assert.equal(await s.purgeExpired(), 0);
  await s.purge();
  assert.equal(s.trash().entries.length, 0);

  // 普通保存不能复活已删除的 ID，显式恢复保留原版本
  const z = await s.saveMd({ path: "z.md", content: "z", baseRev: 0 }, null);
  await s.remove({ id: z.note.id });
  await assert.rejects(s.saveMd({ id: z.note.id, path: "z.md", content: "z2", baseRev: 0 }, null), {status:409});
  assert.equal(s.trashContent(z.note.id).content,"z");
  const batch=s.trash().entries[0].id;
  await s.restore([batch], null);
  assert.equal(s.read({id:z.note.id}).content,"z");
  await s.remove({id:z.note.id});
  assert.equal((await s.restore([batch],null)).restored.length,0);
  await s.restore([s.trash().entries[0].id],null);
  assert.equal(s.read({id:z.note.id}).content,"z");
  assert.equal(s.trash().entries.length, 0);
});

test("回收站 HTTP 接口；删除工具说明进回收站", async () => {
  const { s } = service();
  const call = async (method: string, path: string, body?: unknown) => {
    const url = new URL("http://x/api" + path);
    const res = await s.handleHTTP(new Request(url, { method, body: body === undefined ? undefined : JSON.stringify(body) }), url.pathname.replace(/^\/api/, "").split("/").filter(Boolean).map(decodeURIComponent), url, "网页");
    return { status: res.status, body: await res.json() as any };
  };
  const a = await s.saveMd({ path: "a.md", content: "甲", baseRev: 0 }, null);
  await call("DELETE", `/notes/file?id=${a.note.id}`);
  let r = await call("GET", "/notes/trash");
  assert.equal(r.body.entries.length, 1);
  const id = r.body.entries[0].id;
  r = await call("GET", `/notes/trash/file?id=${a.note.id}`);
  assert.equal(r.body.content, "甲");
  r = await call("POST", "/notes/trash/restore", { ids: [id] });
  assert.equal(r.body.restored[0].path, "a.md");
  await call("DELETE", `/notes/file?id=${a.note.id}`);
  r = await call("DELETE", "/notes/trash");
  assert.equal(r.body.purged, 1);
  assert.equal((await call("GET", "/notes/trash")).body.entries.length, 0);
  const del = s.tools().find((t) => t.name === "note_delete")!;
  await s.saveMd({ path: "b.md", content: "乙", baseRev: 0 }, null);
  assert.match((await del.run!({ path: "b.md" }, {} as never)).text, /回收站/);
});

test("note_read：中文笔记分段不拆开表情，章节的 offset 相对该章节", async () => {
  const { s } = service();
  const content = "文".repeat(999) + "📝\n# 交期\n" + "甲".repeat(1500) + "交付完成\n# 其他\n别的章节";
  await s.saveMd({ path: "报告.md", content, baseRev: 0 }, null);
  const read = s.tools().find((t) => t.name === "note_read")!;
  const first = await read.run!({ path: "报告", max_chars: 1000 }, {} as never);
  assert.match(first.text, /文\n…\[后面还有 .*offset=999 继续读/);
  const next = await read.run!({ path: "报告", offset: "999" }, {} as never);
  assert.match(next.text, /\n\n📝\n# 交期/);
  const section = await read.run!({ path: "报告#交期", offset: 1400 }, {} as never);
  assert.match(section.text, /甲交付完成/);
  assert.doesNotMatch(section.text, /别的章节/);
});

test("note_read：长 PDF 经过运行器截断后仍可按 offset 无遗漏地读完", async () => {
  const pages = Array.from({ length: 48 }, (_, i) => `Page-${i + 1} ${"abcdefghi".repeat(100)} end`);
  const expected = pages.map((t, i) => `--- 第 ${i + 1} 页 ---\n${t}`).join("\n\n");
  await checkPagedAttachment("资料/长文.pdf", makePDF(pages, 8000), "application/pdf", expected);
});

test("note_read：长 Word 按段落、PPT 按演示顺序分段读到最后一页", async () => {
  const lines = Array.from({ length: 100 }, (_, i) => `段落${i + 1}${"内容".repeat(200)}`);
  const doc = makeFile("docx", { title: "报告", content: lines.join("\n\n") });
  await checkPagedAttachment("报告.docx", doc.bytes, doc.mimeType, lines.join("\n\n"));

  const slides = lines.map((line, i) => ({ title: `汇报${i + 1}`, bullets: [line] }));
  const ppt = makeFile("pptx", { title: "汇报", content: "", slides });
  const expected = slides.map((slide, i) => `## 第 ${i + 1} 页\n${slide.title}\n${lines[i]}\n${i + 1}`).join("\n\n");
  await checkPagedAttachment("汇报.pptx", ppt.bytes, ppt.mimeType, expected);
});

test("note_read：长 Excel 跨工作表续读到最后一个单元格", async () => {
  const sheets = ["销售", "库存"].map(name => ({
    name, rows: Array.from({ length: 1500 }, (_, i) => [`${name}记录${i + 1}`, i + 1]),
  }));
  const book = makeFile("xlsx", { title: "汇总", content: "", sheets });
  const expected = sheets.map(({ name, rows }) => {
    const lines = rows.map(([label, n]) => `| ${label} | ${n} |`);
    lines.splice(1, 0, "| --- | --- |");
    return `## 工作表：${name}（1500 行 × 2 列）\n${lines.join("\n")}`;
  }).join("\n\n");
  await checkPagedAttachment("汇总.xlsx", book.bytes, book.mimeType, expected);
});

function documentService(index?: NotesDeps["index"], summarize?: NotesDeps["summarize"]) {
  const sql = fakeSql();
  let calls = 0;
  const { s, b } = service({
    ...(index && { index }),
    summarize,
    extract: async (data, name, type, capture) => processAttachment(data, name, type, {
      capture,
      newId: () => String(++calls), sandbox: () => null,
      put: async (key, value) => {
        key = `u/U/notes-x/${calls}/${key}`;
        await b.bucket.put(key, (typeof value === "string" ? new TextEncoder().encode(value) : value) as never);
        return key;
      },
    }),
  }, sql);
  const tool = s.tools().find((t) => t.name === "note_read")!;
  const read = async (path: string, args = {}) => (await tool.run!({ path, ...args }, {} as never)).text;
  return { s, b, tool, read, calls: () => calls, sql };
}

async function checkPagedAttachment(path: string, bytes: Uint8Array, mimeType: string, expected: string) {
  const { s, tool: read, calls } = documentService();
  await s.saveBlob(path, bytes, mimeType, null);
  let offset = 0;
  for (let i = 0; i < 10; i++) {
    const result = await read.run!({ path, offset, max_chars: 100000 }, {} as never);
    const text = truncate(result.text);
    const next = /用 offset=(\d+) 继续读/.exec(text);
    const end = next ? Number(next[1]) : expected.length;
    assert.ok(end > offset && end - offset <= 18000, text.slice(-100));
    assert.equal(text, result.text);
    assert.ok(text.includes(`第 ${offset}–${end} 字）\n\n${expected.slice(offset, end)}\n`));
    offset = end;
    if (!next) {
      assert.match(text, /已读到结尾/);
      break;
    }
  }
  assert.equal(offset, expected.length);
  assert.equal(calls(), 1);
  assert.ok("offset" in (read.schema.properties as object));
}

test("笔记附件索引和原文搜索都覆盖 20 万字符预览后的正文", async () => {
  const chunks: string[] = [];
  const { s, read, calls } = documentService(async (_id, _path, text) => { chunks.push(text); });
  const path = "计划.txt";
  const prefix = "甲".repeat(60000);
  const content = prefix + "中段内容" + "乙".repeat(150000) + "末尾标记";
  await s.saveBlob(path, new TextEncoder().encode(content), "text/plain", null);
  await s.flushIndex();
  assert.deepEqual(chunks, [`附件「${path}」\n\n${content}`]);
  assert.match(await read(path, { query: "末尾标记" }), /第 1 行 .*末尾标记/);
  await s.flushIndex();
  assert.equal(chunks.length, 1);
  assert.equal(calls(), 1);
});

test("note_read：完整缓存损坏后依原件补建，保留原预览", async () => {
  const { s, b, read, calls, sql } = documentService();
  const path = "归档.docx";
  const doc = makeFile("docx", { title: "归档", content: "核对原件" });
  const saved = await s.saveBlob(path, doc.bytes, doc.mimeType, null);
  const preview = await s.extracted(s.find({ path })!);
  const cache = () => JSON.parse(sql.exec<{ att: string }>("SELECT att FROM note_extracts WHERE id=?", saved.id).toArray()[0].att);
  const broken = cache().documentKey;
  b.m.get(broken)!.data = new TextEncoder().encode("{");
  assert.match(await read(path), /核对原件/);
  assert.ok(!b.m.has(broken));
  assert.ok(b.m.has(cache().documentKey));
  assert.ok(b.m.has(preview.textKey!));
  assert.equal(calls(), 2);
});

test("note_read：Word 超过预览上限仍能搜到，按章节、段落读；旧缓存更新，换文件后不读旧内容", async () => {
  const { s, b, read, calls, sql } = documentService();
  const path = "报告.docx";
  const content = "开头\n\n" + "甲".repeat(500).concat("\n\n").repeat(400) + "# 交付\n\n最终期限 ABC\n\n# 附录\n\n其他";
  const doc = makeFile("docx", { title: "报告", content });
  const saved = await s.saveBlob(path, doc.bytes, doc.mimeType, null);
  const row = s.find({ path })!;
  const preview = await s.attachmentText(row);
  assert.doesNotMatch(preview.text!, /最终期限/);
  assert.ok(!("documentKey" in preview.att));
  // 模拟只有旧版预览的线上缓存
  sql.exec("UPDATE note_extracts SET att=? WHERE id=?", JSON.stringify(preview.att), saved.id);
  const hit = await read(path, { query: "abc" });
  assert.match(hit, /paragraphs=403 .*最终期限 ABC/);
  assert.equal(calls(), 2);
  assert.ok(b.m.has(preview.att.textKey!));
  const section = await read(path + "#交付");
  assert.match(section, /最终期限 ABC/);
  assert.doesNotMatch(section, /附录/);
  assert.match(await read(path, { paragraphs: "402-403" }), /# 交付\n\n最终期限 ABC/);
  assert.match(await read(path, { offset: 200000 }), /最终期限 ABC/);
  assert.equal(calls(), 2);
  const prev = JSON.parse(sql.exec<{ att: string }>("SELECT att FROM note_extracts WHERE id=?", saved.id).toArray()[0].att);
  const updated = makeFile("docx", { title: "报告", content: "新期限" });
  await s.saveBlob(path, updated.bytes, updated.mimeType, null);
  assert.match(await read(path), /新期限/);
  assert.equal(calls(), 3);
  assert.ok(!b.m.has(prev.documentKey));
});

test("note_read：PDF 和 PPT 按真实页码搜索和选择，范围内续读", async () => {
  const { s, read, calls } = documentService();
  const pages = Array.from({ length: 6 }, (_, i) => `ITEM-${i + 1} ${"abc".repeat(240)}`);
  const ppt = makeFile("pptx", { title: "汇报", content: "", slides: pages.map(t => ({ title: t, bullets: ["正文"] })) });
  await s.saveBlob("长.pdf", makePDF(pages, 8000), "application/pdf", null);
  await s.saveBlob("长.pptx", ppt.bytes, ppt.mimeType, null);
  for (const path of ["长.pdf", "长.pptx"]) {
    const first = await read(path, { pages: "3-4", max_chars: 1000 });
    assert.match(first, /ITEM-3/);
    const offset = /offset=(\d+)/.exec(first)![1];
    const second = await read(path, { pages: "3-4", offset });
    assert.match(first + second, /ITEM-4/);
    assert.doesNotMatch(first + second, /ITEM-[1256]/);
    assert.match(await read(path, { query: "item-4" }), /pages=4/);
    assert.match(await read(path, { pages: 5, query: "item-4" }), /未找到/);
    await assert.rejects(read(path, { pages: "4-2" }), /页码/);
    await assert.rejects(read(path, { pages: "7" }), /超出范围/);
  }
  assert.equal(calls(), 2);
});

test("note_read：Excel 第 2001 行后和 20 万字后仍能定位，限制工作表和列，搜索可续读", async () => {
  const { s, read, calls } = documentService();
  const rows = Array.from({ length: 2300 }, (_, i) => [`记录${i + 1}`, "说明".repeat(50), `批次${i + 1}`]);
  const book = makeFile("xlsx", { title: "账单", content: "", sheets: [
    { name: "明细", rows }, { name: "附录", rows: [["批次2300"]] },
  ] });
  const path = "账单.xlsx";
  await s.saveBlob(path, book.bytes, book.mimeType, null);
  const hits = await read(path, { query: "批次2300" });
  assert.match(hits, /明细!C2300/);
  assert.match(hits, /附录!A1/);
  const part = await read(path, { sheet: "明细", rows: "2001-2002", columns: "b:c" });
  assert.match(part, /B2001=说明.*C2001=批次2001/);
  assert.match(part, /C2002=批次2002/);
  assert.doesNotMatch(part, /附录|记录|批次200[03]/);
  const first = await read(path, { query: "批次" });
  const offset = /offset=(\d+)/.exec(first)![1];
  const next = await read(path, { query: "批次", offset });
  assert.match(next, /明细!C\d+ ｜ 批次/);
  assert.ok(next.length <= 20000 && !next.includes("明细!C1 ｜"));
  await assert.rejects(read(path, { sheet: "不存在" }), /可用工作表/);
  await assert.rejects(read(path, { columns: "B:A" }), /Excel 列/);
  await assert.rejects(read(path, { rows: 0 }), /行号/);
  assert.equal(calls(), 1);
});

test("note_read：Excel 跳过空行仍按实际地址定位，并发只解析一次，永久删除清理缓存", async () => {
  const { s, read, b, calls } = documentService();
  const zip = new ZipWriter();
  zip.add("xl/workbook.xml", '<workbook><sheets><sheet name="订单" r:id="s1"/></sheets></workbook>');
  zip.add("xl/_rels/workbook.xml.rels", '<Relationships><Relationship Id="s1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>');
  zip.add("xl/worksheets/sheet1.xml", '<worksheet><sheetData><row r="1"><c r="A1"><v>12</v></c></row><row r="4096"><c r="AA4096"><v>34567</v></c></row></sheetData></worksheet>');
  const path = "稀疏.xlsx";
  await s.saveBlob(path, zip.finish(), "application/octet-stream", null);
  const [hit, value] = await Promise.all([read(path, { query: "34567" }), read(path, { rows: 4096, columns: "AA" })]);
  assert.match(hit, /订单!AA4096/);
  assert.match(value, /AA4096=34567/);
  assert.equal(calls(), 1);
  await s.remove({ path });
  await s.purge();
  assert.equal(b.m.size, 0);
});

test("附件作为助理输入：解析一次缓存、note_read 读文字、勾选的附件随消息发、PDF 进知识库", async () => {
  let calls = 0;
  const holder: { b?: ReturnType<typeof fakeBucket> } = {};
  const indexedText: Record<string, string> = {};
  const { s, b } = service({
    extract: async (data, filename, type) => {
      calls++;
      if (type.startsWith("image/")) return { id: "X" + calls, kind: "image", filename, mimeType: type, fileKey: "u/U/notes-x/img" };
      const textKey = `u/U/notes-x/${calls}/${filename}.txt`;
      await holder.b!.bucket.put(textKey, new TextEncoder().encode(`规格：${data.length} 项，交期 30 天`) as never);
      return { id: "X" + calls, kind: "pdf", filename, mimeType: "application/pdf", fileKey: `u/U/notes-x/${calls}/${filename}`, textKey, summary: "PDF · 1 页" };
    },
    index: async (id, path, text) => { indexedText[path] = text; },
  });
  holder.b = b;
  const pdf = await s.saveBlob("客户/规格.pdf", new Uint8Array([1, 2, 3]), "application/pdf", null);
  const img = await s.saveBlob("客户/现场.jpg", new Uint8Array([9]), "image/jpeg", null);
  const a = await s.saveMd({ path: "客户/需求.md", content: "见 ![[规格.pdf]] 和 ![[现场.jpg]]", baseRev: 0 }, null);

  const read = s.tools().find((t) => t.name === "note_read")!;
  const out = await read.run!({ path: "客户/规格.pdf" }, {} as never);
  assert.match(out.text, /附件 · PDF · 1 页/);
  assert.match(out.text, /规格：3 项，交期 30 天/);
  await read.run!({ path: "客户/规格.pdf" }, {} as never);
  assert.equal(calls, 1, "同一内容只解析一次");
  assert.match((await read.run!({ path: "客户/现场.jpg" }, {} as never)).text, /图片，工具看不到/);

  // 侧栏：没勾选的附件提示可以用 note_read；勾选的随消息发
  const ctx = { note: { id: a.note.id, path: a.note.path }, files: [pdf.id] };
  const text = s.contextFor(ctx, []);
  assert.match(text, /引用的附件：「客户\/现场\.jpg」/);
  assert.doesNotMatch(text, /引用的附件：[^\n]*规格\.pdf/);
  assert.match(text, /选作输入/);
  const f = await s.filesFor({ ...ctx, files: [pdf.id, img.id, "NOPE"] });
  assert.deepEqual(f.attachments.map((x) => x.kind), ["pdf", "image"]);
  assert.equal(f.attachments[0].filename, "规格.pdf");
  assert.equal(f.errors.length, 1);
  // 看的就是附件
  assert.match(s.contextFor({ note: { id: pdf.id, path: pdf.path } }, []), /用户正在看附件「客户\/规格\.pdf」（3 字节）。需要它的内容时用 note_read/);

  // 换了内容重新解析，旧的解析结果删掉
  const oldKey = (await s.extracted(s.find({ id: pdf.id })!)).textKey!;
  await s.saveBlob("客户/规格.pdf", new Uint8Array([1, 2, 3, 4]), "application/pdf", null);
  assert.match((await read.run!({ path: "客户/规格.pdf" }, {} as never)).text, /规格：4 项/);
  assert.ok(!b.m.has(oldKey));

  // 进知识库：PDF 进，图片不进
  await s.flushIndex();
  assert.match(indexedText["客户/规格.pdf"] ?? "", /附件「客户\/规格\.pdf」\n\n规格：4 项/);
  assert.equal(indexedText["客户/现场.jpg"], undefined);
  assert.match(indexedText["客户/需求.md"] ?? "", /规格/);
});

test("存为笔记：生成的文件复制进附件并嵌入，同样内容不重复存", async () => {
  const html = new TextEncoder().encode("<!doctype html><h1>看板</h1>");
  const conv = {
    conv: { id: "C1", title: "做看板" },
    messages: [
      { id: "M1", role: "user", text: "做个看板", createdAt: Date.UTC(2026, 11, 6) },
      { id: "M2", role: "assistant", text: "做好了", createdAt: Date.UTC(2026, 11, 6), files: [
        { id: "F1", filename: "dashboard.html", size: html.length, remoteKey: "u/U/files/F1/dashboard.html" },
        { id: "F2", filename: "别人的.svg", size: 3, remoteKey: "u/OTHER/files/F2/x.svg" },
      ] },
    ],
  };
  const { s, b } = service({ conversation: (() => conv) as never });
  await b.bucket.put("u/U/files/F1/dashboard.html", html, { httpMetadata: { contentType: "text/html" } });
  await b.bucket.put("u/OTHER/files/F2/x.svg", new Uint8Array([1, 2, 3]));
  await s.saveMd({ path: "旧/dashboard.html.md", content: "占位", baseRev: 0 }, null);
  const r = await s.fromChat({ convId: "C1", messageIds: ["M2"], title: "看板" }, null);
  const md = s.read({ path: r.note.path }).content ?? "";
  assert.match(md, /!\[\[dashboard 2\.html\]\]/); // 和笔记「dashboard.html」重名，加后缀
  assert.match(md, /> 生成的文件：别人的\.svg/); // 别的用户的 key 不复制
  const att = s.read({ path: "附件/dashboard 2.html" });
  assert.equal(att.note.kind, "file");
  // 再存一次：复用同一个附件
  const r2 = await s.fromChat({ convId: "C1", messageIds: ["M2"], title: "看板二" }, null);
  assert.match(s.read({ path: r2.note.path }).content ?? "", /!\[\[dashboard 2\.html\]\]/);
  assert.equal(s.changes(0).changes.filter((n) => n.path.startsWith("附件/")).length, 1);
});

test("存为笔记：工具结果上的文件算到这一轮的回答；助理写 ![[文件名]] 时复制生成的文件", async () => {
  const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
  const conv = {
    conv: { id: "C2", title: "画图" },
    messages: [
      { id: "U1", role: "user", text: "画个柱状图", createdAt: Date.UTC(2026, 11, 6) },
      { id: "A0", role: "assistant", text: "", createdAt: Date.UTC(2026, 11, 6) },
      { id: "T1", role: "tool", text: "已生成 chart.png", toolName: "run_python", createdAt: Date.UTC(2026, 11, 6),
        files: [{ id: "F9", filename: "chart.png", size: png.length, remoteKey: "u/U/files/F9/chart.png" }] },
      { id: "A1", role: "assistant", text: "图画好了", createdAt: Date.UTC(2026, 11, 6) },
      { id: "U2", role: "user", text: "谢谢", createdAt: Date.UTC(2026, 11, 6) },
      { id: "A2", role: "assistant", text: "不客气", createdAt: Date.UTC(2026, 11, 6) },
    ],
  };
  const { s, b } = service({ conversation: (() => conv) as never });
  await b.bucket.put("u/U/files/F9/chart.png", png, { httpMetadata: { contentType: "image/png" } });
  const r = await s.fromChat({ convId: "C2", messageIds: ["A1"], title: "图" }, null);
  assert.match(s.read({ path: r.note.path }).content ?? "", /图画好了\n\n!\[\[chart\.png\]\]/);
  // 整段导出：只在那一轮出现一次
  const all = await s.fromChat({ convId: "C2", title: "整段" }, null);
  assert.equal((s.read({ path: all.note.path }).content ?? "").split("![[chart.png]]").length - 1, 1);
  // 助理用笔记工具写：![说明](chart.png) 也认，网址不动
  const md = await s.embedChatFiles("看图：\n\n![柱状图](chart.png)\n\n![x](https://e.com/chart.png)\n\n![[别的.png]]", { convId: "C2" });
  assert.equal(md, "看图：\n\n![[chart.png]]\n\n![x](https://e.com/chart.png)\n\n![[别的.png]]");
  assert.equal(s.changes(0).changes.filter((n) => n.path.startsWith("附件/")).length, 1);
});

test("助理保存 X 链接译文：单独的 Markdown 文件直接成为笔记，随对话保存时嵌入可编辑的笔记", async () => {
  const content = "# 译文\n\n[原文](https://x.com/example/status/123)\n\n第一段。\n";
  const data = new TextEncoder().encode(content);
  const file = { id: "F", filename: "译文.md", size: data.length, remoteKey: "u/U/files/F/译文.md" };
  const conv = {
    conv: { id: "C", title: "译文" },
    messages: [
      { id: "U", role: "user", text: "翻译 https://x.com/example/status/123", createdAt: 1 },
      { id: "T", role: "tool", text: "已生成译文", files: [file], createdAt: 2 },
      { id: "A", role: "assistant", text: "翻译好了", createdAt: 3 },
    ],
  };
  const { s, b, indexed } = service({ conversation: (() => conv) as never });
  await b.bucket.put(file.remoteKey, data);
  const create = s.tools().find((t) => t.name === "note_create")!;
  await create.run!({ path: "翻译/X 帖子.md", content: "![[译文.md]]" }, { convId: "C" } as never);
  assert.equal(s.read({ path: "翻译/X 帖子.md" }).content, content);
  assert.equal(s.changes(0).changes.length, 1);

  const chat = await s.fromChat({ convId: "C", messageIds: ["A"], title: "译文" }, null);
  const [link] = parseLinks(s.read({ id: chat.note.id }).content!);
  assert.ok(link.embed && link.target.endsWith("译文.md"));
  const note = s.linkedEntry(link.target, chat.note.path)!;
  assert.equal(note.kind, "md");
  assert.equal(note.content, content);
  assert.deepEqual(await s.chatFilesToNotes("C", "A", null), ["译文.md"]);
  const mixed = await s.embedChatFiles("原文和译文\n![[译文.md#译文|中文]]", { convId: "C" });
  const [embedded] = parseLinks(mixed);
  assert.equal(s.linkedEntry(embedded.target)?.id, note.id);
  assert.equal(embedded.heading, "译文");
  assert.equal(embedded.alias, "中文");
  await s.flushIndex();
  assert.ok(indexed.includes(note.id));
  assert.equal(s.changes(0).changes.length, 3);
});

test("网页单独存 Markdown 文件：原文新建或追加，不能读取其他用户的文件", async () => {
  const { s, b, events } = service();
  const content = "---\ntitle: 原标题\n---\n\n# 译文\n\n正文\n";
  const key = "u/U/files/F/译文.md";
  const other = "u/OTHER/files/F/译文.md";
  for (const k of [key, other]) await b.bucket.put(k, new TextEncoder().encode(content));
  const clip = (markdownKey: string, appendTo?: string) => {
    const url = new URL("http://x/api/notes/clip");
    const body = JSON.stringify({ markdownKey, title: "译文", folder: "收藏", appendTo });
    return s.handleHTTP(new Request(url, { method: "POST", body }), ["notes", "clip"], url, "网页");
  };
  assert.equal((await clip(other)).status, 404);
  assert.equal((await clip(key)).status, 200);
  assert.equal(s.read({ path: "收藏/译文.md" }).content, content);
  assert.equal(s.changes(0).changes.length, 1);
  assert.equal(events.at(-1), s.seq());
  await s.saveMd({ path: "摘录.md", content: "已有内容" }, null);
  assert.equal((await clip(key, "摘录.md")).status, 200);
  const appended = s.read({ path: "摘录.md" }).content!;
  assert.ok(appended.startsWith("已有内容") && appended.includes(content));
  assert.equal(s.changes(0).changes.length, 2);
  const local = await s.clip({ markdown: content, verbatim: true, title: "本机保存" }, null);
  assert.equal(s.read({ id: local.note.id }).content, content);
});

test("Markdown 附件按笔记名避让重名、保留扩展名，不复用旧的 .md.txt", async () => {
  const { s, events } = service();
  const data = new TextEncoder().encode("# 新译文");
  await s.saveBlob("附件/译文.md.txt", data, "text/plain", null);
  await s.saveMd({ path: "文档/译文.md", content: "原有笔记" }, null);
  const name = await s.storeAttachment(data, "译文.MD", "text/plain", null);
  assert.equal(name, "译文 2.md");
  assert.equal(s.read({ path: "文档/译文.md" }).content, "原有笔记");
  assert.equal(s.read({ path: "附件/译文 2.md" }).content, "# 新译文");
  assert.equal(events.at(-1), s.seq());
  assert.equal(await s.storeAttachment(data, "别名.markdown", "text/markdown", null), name);
  const long = await s.storeAttachment(new TextEncoder().encode("# 长标题"), "长".repeat(100) + ".markdown", "text/markdown", null);
  assert.ok(long.endsWith(".md"));
  assert.equal(s.linkedEntry(long)?.content, "# 长标题");
});

test("单独存一段：附件起不重复的名字、同样内容复用；clip 新建或追加", async () => {
  const { s } = service({ conversation: (() => ({ conv: { id: "C3", title: "做图" }, messages: [] })) as never });
  const enc = (t: string) => new TextEncoder().encode(t);
  const a = await s.storeAttachment(enc("<svg/>"), "图.svg", "image/svg+xml", null);
  const b = await s.storeAttachment(enc("<svg/>"), "别名.svg", "image/svg+xml", null);
  const c = await s.storeAttachment(enc("<svg><g/></svg>"), "图.svg", "image/svg+xml", null);
  assert.deepEqual([a, b, c], ["图.svg", "图.svg", "图 2.svg"]);
  assert.equal(await s.storeAttachment(enc("# x"), "说明.md", "text/markdown", null), "说明.md");
  const r = await s.clip({ convId: "C3", title: "柱状图", markdown: "![[图 预览.png]]\n\n📎 [[图.svg]]" }, null);
  assert.equal(r.note.path, "AI 对话/柱状图.md");
  const md = s.read({ path: r.note.path }).content ?? "";
  assert.match(md, /source: "对话「做图」"/);
  assert.match(md, /# 柱状图\n\n!\[\[图 预览\.png\]\]/);
  const r2 = await s.clip({ convId: "C3", appendTo: r.note.path, markdown: "再来一段" }, null);
  assert.match(s.read({ path: r2.note.path }).content ?? "", /> 来自对话「做图」 · .*\n\n再来一段\n$/);
});

test("英文账号：默认模板、手帐、附件和 AI 对话文件夹用英文；切换语言后接着用已有的中文文件夹和模板", async () => {
  let language: "zh" | "en" = "en";
  const conv = { conv: { id: "C9", title: "Trip" } as never, messages: [{ id: "M1", role: "user", text: "hello", createdAt: Date.now() }] as never };
  const { s } = service({ settings: () => noteSettings({ language }), conversation: () => conv });
  assert.equal(s.lang(), "en");
  const r = await s.seedTemplates(null);
  assert.ok(r.seeded.includes("Templates/Journal.md") && r.seeded.includes("Templates/Meeting.md"));
  assert.ok(!r.seeded.some((p) => p.startsWith("模板/")));
  await s.jot("call Ann", null);
  const day = s.read({ path: s.dailyNotePath()! });
  assert.match(day.note.path, /^Journal\//);
  assert.match(day.content!, /^---\ntype: Journal\n/);
  assert.match(day.content!, /## Jottings\n\n- \d\d:\d\d call Ann\n/);
  assert.equal(s.pageIndex().find((p) => p.id === day.note.id)!.type, "手帐");
  const ctx = s.contextFor({ note: { id: day.note.id, path: day.note.path } } as never, []);
  assert.match(ctx, /^The user is looking at the note "Journal\//);
  assert.match(ctx, /This page's type is "Journal", in the "Record" category\. Rules for this kind of page:\nThis is a record/);
  assert.equal(await s.storeAttachment(new TextEncoder().encode("x"), "a.txt", "text/plain", null), "a.txt");
  assert.ok(s.exists("Attachments/a.txt"));
  const c = await s.fromChat({ convId: "C9", messageIds: ["M1"] }, null);
  assert.match(c.note.path, /^AI chats\//);
  assert.match(s.read({ id: c.note.id }).content!, /source: "Conversation “Trip”"\n[\s\S]*tags: \[ai-chat\]/);
  // 切回中文：已经放过英文模板，不再放一套中文的；没有设置项的文件夹用中文名
  language = "zh";
  assert.deepEqual((await s.seedTemplates(null)).seeded, []);
  assert.equal(s.folder("attachments"), "附件");
  // 中文的「附件」已经存在时，英文账号接着用它
  await s.saveBlob("附件/b.png", new Uint8Array([1]), "image/png", null);
  language = "en";
  assert.equal(s.folder("attachments"), "附件");
  assert.equal(s.folder("skills"), "Skills");
});

test("同一个客户端接连上传的各版是一条线：版本号没跟上也不算冲突；中间被服务器合并过的照样合并", async () => {
  const { s } = service();
  const a = await s.saveMd({ path: "日记/今天.md", content: "# 今天\n\n## 今日要事\n\n- [ ] \n\n## 随心聊\n", baseRev: 0, client: "S1" }, "iPhone");
  // 手机上传了写到一半的（rev 2），但没来得及记下新版本号，接着又用 baseRev 1 上传写完的
  await s.saveMd({ id: a.note.id, path: "日记/今天.md", content: "# 今天\n\n## 今日要事\n\n- [ ] 下午和张三\n\n## 随心聊\n", baseRev: 1, client: "S1" }, "iPhone");
  const r = await s.saveMd({ id: a.note.id, path: "日记/今天.md", content: "# 今天\n\n## 今日要事\n\n- [ ] 下午和张三过预算\n\n## 随心聊\n", baseRev: 1, client: "S1" }, "iPhone");
  assert.equal(r.conflict, undefined);
  assert.match((await s.read({ id: a.note.id })).content ?? "", /- \[ \] 下午和张三过预算\n\n## 随心聊/);
  assert.doesNotMatch((await s.read({ id: a.note.id })).content ?? "", /下午和张三\n/);

  // 别的客户端（另一台设备）用旧版本号改同一处：照旧冲突
  const other = await s.saveMd({ id: a.note.id, path: "日记/今天.md", content: "# 今天\n\n## 今日要事\n\n- [ ] 写周报\n\n## 随心聊\n", baseRev: 1, client: "S2" }, "Mac");
  assert.ok(other.conflict);

  // 服务器在中间合并过（同时有别处记了随心聊）：以客户端交上来的原文为基准，接着改的和别处记的都留下
  const curR = await s.read({ id: a.note.id });
  const cur = curR.note;
  await s.saveMd({ id: a.note.id, path: "日记/今天.md", content: (curR.content ?? "") + "\n- 23:30 首页说的话\n", baseRev: cur.rev }, null);
  const sent = "# 今天\n\n## 今日要事\n\n- [ ] 下午和张三过预算\n- [ ] 订机票\n\n## 随心聊\n";
  const m = await s.saveMd({ id: a.note.id, path: "日记/今天.md", content: sent, baseRev: cur.rev, client: "S1" }, "iPhone");
  assert.ok(m.content?.includes("首页说的话"));
  const more = sent.replace("- [ ] 订机票", "- [ ] 订机票和酒店");
  const r2 = await s.saveMd({ id: a.note.id, path: "日记/今天.md", content: more, baseRev: cur.rev, client: "S1" }, "iPhone");
  assert.equal(r2.conflict, undefined);
  const final = (await s.read({ id: a.note.id })).content ?? "";
  assert.match(final, /订机票和酒店/);
  assert.match(final, /首页说的话/);
});

test("冲突副本并回原文：取写得最完整的版本，副本独有的补进来，删掉的不丢", async () => {
  const { absorbCopies } = await import("../src/notes/merge");
  const { conflictOriginal } = await import("../src/notes/paths");
  assert.equal(conflictOriginal("日记/2026-12-08（冲突副本 iPhone 12-09 0009 2）.md"), "日记/2026-12-08.md");
  assert.equal(conflictOriginal("日记/2026-12-08.md"), null);
  const orig = "# 12-08\n\n## 今日要事\n\n- [ ] 下午和张三\n\n## 随心聊\n\n- 23:30 首页的话\n";
  const copies = [
    { path: "d/x（冲突副本 iPhone 12-09 0009）.md", content: "# 12-08\n\n## 今日要事\n\n- [ ] 下午和张三过预算\n- [ ] 订\n\n## 随心聊\n" },
    { path: "d/x（冲突副本 iPhone 12-09 0008）.md", content: "# 12-08\n\n## 今日要事\n\n- [ ] 下午和张三过\n\n## 随心聊\n" },
    { path: "d/x（冲突副本 iPhone 12-09 0009 2）.md", content: "# 12-08\n\n## 今日要事\n\n- [ ] 下午和张三过预算\n- [ ] 订机票\n\n## 随心聊\n" },
  ];
  assert.equal(absorbCopies(orig, copies), "# 12-08\n\n## 今日要事\n\n- [ ] 下午和张三过预算\n- [ ] 订机票\n\n## 随心聊\n\n- 23:30 首页的话\n");
  // 两边写的是不同的内容：都留下，原文在前
  assert.equal(absorbCopies("a\nX\nb", [{ path: "1", content: "a\nY\nb" }]), "a\nX\nY\nb");
});

test("文件夹图标：隐含的文件夹先建一行，改名、移动时跟着走，可以去掉", async () => {
  const { s } = service();
  await s.saveMd({ path: "客户/华东/需求.md", content: "# 需求", baseRev: 0 }, null);
  const seq = s.seq();
  const m = s.setFolderIcon("客户", "🏢", null);
  assert.equal(m.kind, "dir");
  assert.equal(m.icon, "🏢");
  assert.ok(s.changes(seq).changes.some((c) => c.id === m.id && c.icon === "🏢"), "同步清单里带图标");
  assert.equal(s.setFolderIcon("客户", "🏢", null).rev, m.rev, "没变不改版本");
  await s.move({ from: "客户" }, "公司/客户", null);
  const moved = s.changes(0).changes.find((c) => c.id === m.id)!;
  assert.equal(moved.path, "公司/客户");
  assert.equal(moved.icon, "🏢");
  assert.equal(s.setFolderIcon("公司/客户", null, null).icon, undefined);
  assert.throws(() => s.setFolderIcon("公司/客户/华东/需求.md", "star", null), /不是文件夹/);
});

test("diffLines：随机改动按差分还原；差异很大时不耗尽内存", () => {
  const apply = (a: string[], hunks: ReturnType<typeof diffLines>) => {
    const out: string[] = [];
    let i = 0;
    for (const h of hunks) { out.push(...a.slice(i, h.start), ...h.lines); i = h.end; }
    return [...out, ...a.slice(i)];
  };
  let seed = 7;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  for (let t = 0; t < 300; t++) {
    const a = Array.from({ length: rnd(30) }, () => String(rnd(6)));
    const b = a.slice();
    for (let e = rnd(6); e > 0; e--) {
      const p = rnd(b.length + 1);
      if (rnd(2)) b.splice(p, 1); else b.splice(p, 0, String(rnd(6)));
    }
    assert.deepEqual(apply(a, diffLines(a, b)), b);
  }
  const big = Array.from({ length: 60000 }, (_, i) => `a${i}`);
  const other = Array.from({ length: 60000 }, (_, i) => `b${i}`);
  const h = diffLines(big, other);
  assert.deepEqual(apply(big, h), other);
});

test("历史版本精简：最近 10 分钟的全留；更早的同一客户端连续编辑留开头、每 10 分钟一版、结尾；别人的、服务器写的、合并过的都留", () => {
  const M = 60_000;
  const row = (rev: number, min: number, client: string | null = "W", sent: string | null = null) => ({ rev, client, sent, at: min * M });
  // 0～30 分钟每分钟存一次，现在是第 35 分钟
  const rows = Array.from({ length: 31 }, (_, i) => row(i + 1, i));
  const drop = new Set(thinRevisions(rows, 35 * M, 10 * M, 10 * M));
  assert.deepEqual(rows.filter((r) => !drop.has(r.rev)).map((r) => r.rev), [1, 11, 21, 27, 28, 29, 30, 31]);
  // 再精简一次结果不变
  const left = rows.filter((r) => !drop.has(r.rev));
  assert.deepEqual(thinRevisions(left, 35 * M, 10 * M, 10 * M), []);
  // 中间夹着别的客户端、服务器写的、合并过的：都留，并把连续编辑断开
  const mixed = [row(1, 0), row(2, 1), row(3, 2, "P"), row(4, 3), row(5, 4, null), row(6, 5), row(7, 6, "W", "原文"), row(8, 7), row(9, 8), row(10, 9), { rev: 11, client: "W", sent: null, at: null }, row(12, 10)];
  assert.deepEqual(thinRevisions(mixed, 60 * M, 10 * M, 10 * M), [8, 9, 10]);
});

test("历史版本：保存时精简，最近的全留；合并基准被精简掉了就退回到更早的一版", async () => {
  const { s } = service();
  const realNow = Date.now;
  let now = Date.UTC(2026, 11, 10, 2, 0);
  Date.now = () => now;
  try {
    const p = "笔记/长文.md";
    let rev = 0;
    let id: string | undefined;
    const save = async (text: string, client = "W1", device = "网页") => {
      const r = await s.saveMd({ id, path: p, content: text, baseRev: rev, client, mtime: now }, device);
      id = r.note.id; rev = r.note.rev;
      return r;
    };
    // 30 分钟里每分钟存一次
    for (let i = 0; i <= 30; i++) { await save(`# 长文\n\n甲：第 ${i} 版\n\n乙：开头\n`); now += 60_000; }
    const revs = s.revisions(id!).map((r) => r.rev);
    assert.ok(revs.length < 20, `留下 ${revs.length} 版`);
    assert.ok(revs.includes(1) && revs.includes(31));
    assert.ok(!revs.includes(3)); // 早期的中间版本精简掉了
    // 手机上还停在 rev 3（已经被精简掉）：退回到 rev 1 做基准，乙那一段的修改照样合并
    const r = await s.saveMd({ id, path: p, content: "# 长文\n\n甲：第 2 版\n\n乙：手机上补充\n", baseRev: 3, client: "P1" }, "iPhone");
    assert.ok(r.conflict, "甲那一段两边都改了：基准退回后算冲突，另存副本");
    // 最近 10 分钟内的版本都在：拿其中一版当基准的设备照常合并
    const base = 28;
    assert.ok(s.revisions(id!).some((x) => x.rev === base));
    const cur = s.read({ id: id! }).content!;
    const r2 = await s.saveMd({ id, path: p, content: s.revision(id!, base)!.replace("乙：开头", "乙：平板补充"), baseRev: base, client: "T1" }, "iPad");
    assert.equal(r2.conflict, undefined);
    assert.equal(r2.content, cur.replace("乙：开头", "乙：平板补充"));
  } finally {
    Date.now = realNow;
  }
});

test("随心聊的一条交给助理（写成博客）：附上它所在的整次对话，其他几问也一并标出", async () => {
  const t0 = Date.now() - 3600_000;
  const msg = (role: "user" | "assistant", text: string, at: number, home = true) =>
    ({ id: String(at), role, text, toolCalls: [], isError: false, isNote: false, createdAt: at, context: role === "user" && home ? { source: "home" as const } : null });
  const messages = [
    msg("user", "你认为 AI Gateway 做语义分析，或者用一个嵌入式模型，有价值吗？", t0),
    msg("assistant", "有价值：可以按数据分级路由，L0 到 L3。", t0 + 1),
    msg("user", "我的场景包括企业内部 agent 外出，\n以及放到我私有部署前端。", t0 + 420_000),
    msg("assistant", "那网关要收口所有 MCP 调用。", t0 + 420_001),
  ];
  const conv = { id: "C1", title: "AI Gateway", createdAt: t0, updatedAt: t0 };
  const homeMessages = () => messages.filter((m) => m.role === "user").map((m) => ({ id: m.id, text: m.text, createdAt: m.createdAt, convId: "C1" }));
  const { s } = service({ homeMessages, conversation: (id) => (id === "C1" ? { conv, messages } : null) });
  const j = await s.saveMd({ path: "日记/2026-12-11.md", baseRev: 0, content: "# 今天\n\n## 随心聊\n\n- 13:00 你认为 AI Gateway 做语义分析，或者用一个嵌入式模型，有价值吗？ → [[旧博客]]\n" }, null);
  const note = { id: j.note.id, path: j.note.path };

  // 手帐里的这一条（带时间、后来加的链接）对上首页那句话
  const c = s.contextFor({ note, output: "note", selection: "13:00 你认为 AI Gateway 做语义分析，或者用一个嵌入式模型，有价值吗？ → [[旧博客]]" }, []);
  assert.match(c, /<conversation title="AI Gateway">/);
  assert.match(c, /（选中的这一条）\n你认为 AI Gateway/);
  assert.match(c, /\[助理\]\n那网关要收口所有 MCP 调用。/);
  assert.match(c, /还问了 1 条/);
  // 多行的消息：手帐里接成一行也对得上
  assert.match(s.contextFor({ note, selection: "13:07 我的场景包括企业内部 agent 外出，\n以及放到我私有部署前端。" }, []), /<conversation/);
  // 只认出了第一段：按开头对上
  assert.match(s.contextFor({ note, selection: "13:07 我的场景包括企业内部 agent 外出，" }, []), /<conversation/);
  // 手写的随手记、普通选中的文字：不附对话
  assert.doesNotMatch(s.contextFor({ note, selection: "下午三点约了王总" }, []), /<conversation/);
  assert.doesNotMatch(s.contextFor({ note, selection: "AI" }, []), /<conversation/);
});

test("随心聊挑素材：列出手帐里对得上的条目（所在对话、已链接的页面），只用挑中的问答，可以跨对话", async () => {
  const t0 = Date.now() - 6 * 3600_000;
  const msg = (id: string, role: "user" | "assistant", text: string, at: number) =>
    ({ id, role, text, toolCalls: [], isError: false, isNote: false, createdAt: at, context: role === "user" ? { source: "home" as const } : null });
  const a = [
    msg("Q1", "user", "我现在在哪里", t0), msg("A1", "assistant", "你在上海。", t0 + 1),
    msg("Q2", "user", "AI Gateway 做语义分析有价值吗？", t0 + 3600_000), msg("A2", "assistant", "有价值，可以按数据分级路由。", t0 + 3600_001),
    msg("Q3", "user", "数据从 L0 到 L3，分级要事先做好吗？", t0 + 3700_000), msg("A3", "assistant", "要先定规则。", t0 + 3700_001),
  ];
  const b = [msg("Q4", "user", "单租户还关心请求信封吗？", t0 + 7200_000), msg("A4", "assistant", "关心，信封里带分级。", t0 + 7200_001)];
  const convs: Record<string, { conv: { id: string; title: string; createdAt: number; updatedAt: number }; messages: typeof a }> = {
    C1: { conv: { id: "C1", title: "随便问问", createdAt: t0, updatedAt: t0 }, messages: a },
    C2: { conv: { id: "C2", title: "网关", createdAt: t0, updatedAt: t0 }, messages: b },
  };
  const homeMessages = () => [...a.map((m) => ({ ...m, convId: "C1" })), ...b.map((m) => ({ ...m, convId: "C2" }))].filter((m) => m.role === "user");
  const { s } = service({ homeMessages, conversation: (id) => convs[id] ?? null });
  const j = await s.saveMd({ path: "日记/2026-12-11.md", baseRev: 0, content: [
    "# 今天", "", "## 随手记", "", "- 09:00 手写的一条", "", "## 随心聊", "",
    "- 08:27 我现在在哪里",
    "- 13:00 AI Gateway 做语义分析有价值吗？ → [[博客/AI Gateway]]",
    "- 13:19 数据从 L0 到 L3，分级要事先做好吗？",
    "- 14:00 单租户还关心请求信封吗？", "",
  ].join("\n") }, null);
  const { items } = s.journalChats(j.note.id);
  assert.deepEqual(items.map((x) => [x.id, x.convId, x.title, x.time]), [["Q1", "C1", "随便问问", "08:27"], ["Q2", "C1", "随便问问", "13:00"], ["Q3", "C1", "随便问问", "13:19"], ["Q4", "C2", "网关", "14:00"]]);
  assert.deepEqual(items[1].links, ["博客/AI Gateway"]);
  assert.equal(items[1].text, "AI Gateway 做语义分析有价值吗？");

  // 叉掉 08:27，加上另一次对话的 14:00：只附这三问和各自的回答
  const note = { id: j.note.id, path: j.note.path };
  const c = s.contextFor({ note, output: "note", selection: "13:00 AI Gateway 做语义分析有价值吗？", chats: ["Q2", "Q3", "Q4"] }, []);
  assert.match(c, /2 次对话里的 3 问/);
  assert.match(c, /<conversation title="随便问问">[\s\S]*有价值，可以按数据分级路由。[\s\S]*要先定规则。[\s\S]*<conversation title="网关">[\s\S]*信封里带分级/);
  assert.doesNotMatch(c, /你在上海/);
  // 挑了好几问：要写的是这几问合起来的一篇，选中的那一条只是入口
  assert.match(c, /这 3 问每一问都要写进去/);
  assert.match(c, /标题（也就是文件名）等内容写完再定/);
  assert.match(c, /要写的是这几问合起来的一篇，不是只写这一条/);
  assert.doesNotMatch(c, /问题多半是针对它的/);
  // 只挑了一问：照旧
  const one = s.contextFor({ note, selection: "13:00 AI Gateway 做语义分析有价值吗？", chats: ["Q2"] }, []);
  assert.match(one, /问题多半是针对它的/);
  assert.doesNotMatch(one, /每一问都要写进去/);
  // 全叉掉：不附对话，也不再按选中的文字去找
  assert.doesNotMatch(s.contextFor({ note, selection: "13:00 AI Gateway 做语义分析有价值吗？", chats: [] }, []), /<conversation/);
  // 没给 chats（旧版客户端）：照旧按选中的那一条找整次对话
  assert.match(s.contextFor({ note, selection: "13:00 AI Gateway 做语义分析有价值吗？" }, []), /<conversation title="随便问问">/);
});

test("导入接口：zip 存进知识库，图片按路径存成文件，已存在的文件夹不混进去", async () => {
  const { ZipWriter } = await import("../src/export/zip");
  const { s } = service();
  await s.saveMd({ path: "资料/旧.md", content: "旧", baseRev: 0 }, "web");
  const z = new ZipWriter();
  z.add("资料/页.md", "看图 ![](img/a.png)");
  z.add("资料/img/a.png", new Uint8Array([1, 2, 3]));
  const body = z.finish();
  const url = new URL("https://x.test/api/notes/import?name=资料.zip&folder=");
  const res = await s.handleHTTP(new Request(url, { method: "POST", body }), ["notes", "import"], url, "web");
  assert.equal(res.status, 200);
  const out = await res.json() as { notes: string[]; files: string[]; root: string };
  assert.equal(out.root, "资料 2");
  assert.deepEqual(out.notes, ["资料 2/页.md"]);
  assert.equal(s.read({ path: "资料 2/页.md" }).content, "看图 ![[资料 2/img/a.png]]");
  assert.equal(s.read({ path: "资料 2/img/a.png" }).note.kind, "file");
  // 不能导入到一篇笔记「里面」
  const bad = new URL("https://x.test/api/notes/import?name=a.md&folder=资料/旧.md");
  const r2 = await s.handleHTTP(new Request(bad, { method: "POST", body: "x" }), ["notes", "import"], bad, "web");
  assert.equal(r2.status, 400);
});

test("旧库的元数据按需补齐，翻页期间更新不会跳过文件", async () => {
  const sql = fakeSql();
  const { s } = service({}, sql);
  const a = await s.saveMd({ path: "a.md", content: "---\nicon: 🍏\naliases: [青苹果]\n---\n" }, null);
  await s.saveMd({ path: "b.md", content: "b" }, null);
  sql.exec("UPDATE notes SET derived = NULL");
  const first = s.changes(0, 1);
  assert.equal(first.more, true);
  assert.deepEqual(first.changes[0].aliases, ["青苹果"]);
  assert.equal(first.changes[0].icon, "🍏");
  assert.equal(sql.exec<{n:number}>("SELECT count(*) n FROM notes WHERE derived IS NOT NULL").one().n, 1);
  await s.saveMd({ path: "a.md", content: "无属性", baseRev: a.note.rev }, null);
  const second = s.changes(first.seq, 1);
  assert.equal(second.changes[0].path, "b.md");
  const last = s.changes(second.seq, 1);
  assert.equal(last.changes[0].path, "a.md");
  assert.equal(last.changes[0].icon, undefined);
  assert.equal(last.changes[0].aliases, undefined);
  assert.equal(last.more, undefined);
});

test("外部库导入：真实表格存储、持久清单、库隔离和重命名后清单链接", async () => {
  const { TablesService } = await import("../src/tables");
  const tables = new TablesService({ sql: fakeSql(), changed: () => {}, timeZone: () => "Asia/Shanghai", note: () => null });
  tables.init();
  const { s } = service({ importTables: {
    create: (name, rows) => tables.importNew(name, rows, "", true), remove: (id) => tables.deleteTable(id),
  } });
  const other = service().s;
  const r = await s.importFile("订单.csv", new TextEncoder().encode("名字,名字,,{金额}\n甲,乙,备注,12"), "业务", "web");
  assert.equal(r.tables.length, 1);
  const table = tables.get(r.tables[0].id)!;
  assert.deepEqual(table.columns.map((c) => c.name), ["名字", "名字 2", "列 3", "金额"]);
  const row = tables.query(table.id, {}).rows[0];
  assert.equal(row.values[table.columns[0].id], "甲");
  assert.equal(row.values[table.columns[1].id], "乙");
  assert.equal(row.values[table.columns[2].id], "备注");
  assert.equal(row.values[table.columns[3].id], 12);
  assert.ok(r.report);
  const reportId = s.read({path:r.report}).note.id;
  assert.match(s.read({ path: r.report }).content!, /\[\[业务\/订单.md\]\]/);
  await s.move({ from: "业务/订单.md" }, "业务/销售订单.md", "web");
  assert.match(s.read({ path: r.report }).content!, /销售订单/);
  const sourceId = s.read({ path: "业务/订单.csv" }).note.id;
  await s.move({ from: "业务" }, "归档/业务", "web");
  assert.equal(s.read({ path: "归档/业务/订单.csv" }).note.id, sourceId);
  assert.match(s.read({ path: "归档/业务/销售订单.md" }).content!, /\[\[归档\/业务\/订单.csv\]\]/);
  assert.ok(s.read({ path: "归档/业务/销售订单.md" }).content!.includes(table.id));
  assert.match(s.read({ id: reportId }).content!, /\[\[归档\/业务\/订单.csv\]\]/);
  assert.equal(other.find({ path: r.report! }), null);
});

test("移动附件更新引用，不误改别的目录的同名附件或代码示例", async () => {
  const { s } = service();
  await s.saveBlob("一/图.png", new Uint8Array([1]), "image/png", "web");
  await s.saveBlob("二/图.png", new Uint8Array([2]), "image/png", "web");
  await s.saveMd({ path: "一/说明.md", baseRev: 0, content: "![[图.png]]\n`![[一/图.png]]`\n\n```\n![[一/图.png]]\n```" }, "web");
  await s.saveMd({ path: "二/说明.md", baseRev: 0, content: "![[图.png]]" }, "web");
  await s.move({ from: "一/图.png" }, "一/新图.png", "web");
  assert.equal(s.read({ path: "一/说明.md" }).content, "![[新图.png]]\n`![[一/图.png]]`\n\n```\n![[一/图.png]]\n```");
  assert.equal(s.read({ path: "二/说明.md" }).content, "![[图.png]]");
});

test("删除邮件详情只完成同目录邮件清单中引用这篇的任务，保留其他任务和代码示例", async () => {
  const {s} = service();
  const save = async (path:string,content:string) => (await s.saveMd({path,content,baseRev:0},"web")).note;
  const detail = await save("Work/Inbox/A.md","mail");
  const task = "Reply [[Work/Inbox/A|details]] 📅 2026-12-16";
  const unchanged = [
    "- [ ] Other [[Work/Inbox/AB|details]]",
    "- [ ] Different [[Inbox/A|details]]",
    "- [ ] Manual [[Work/Inbox/A|Reference]]",
    "- [x] Already [[Work/Inbox/A|details]] ✅ 2026-01-01",
    "- [-] Cancelled [[Work/Inbox/A|details]]",
    "```", "- [ ] "+task, "```",
  ].join("\n");
  const list=await save("Work/Inbox/Mail tasks.md","- [ ] "+task+"\n- [/] "+task+"\n"+unchanged);
  const other=await save("Work/Inbox/Project.md","- [ ] "+task);
  await assert.rejects(s.remove({id:detail.id},99));
  assert.equal(s.find({id:list.id})?.rev,1);
  await s.remove({id:detail.id},1);
  const completed="- [x] "+task+" ✅ "+s.today()+"\n";
  assert.equal(s.find({id:list.id})?.content,completed+completed+unchanged);
  assert.equal(s.find({id:other.id})?.content,"- [ ] "+task);
  await s.remove({id:detail.id});
  assert.equal(s.find({id:list.id})?.rev,2);
});

test("搜索、待办、页面索引只读命中或改过的笔记正文", async () => {
  const sql = fakeSql();
  const { s } = service({}, sql);
  await s.saveMd({ path: "a.md", content: "Apple 苹果是红色的\n- [ ] 买苹果", baseRev: 0 }, null);
  await s.saveMd({ path: "b.md", content: "---\ntype: 项目\n---\n香蕉 BANANA\n- [x] 吃香蕉", baseRev: 0 }, null);
  await s.saveMd({ path: "Café.md", content: "Éclair 很好吃", baseRev: 0 }, null);
  // 英文不分大小写；带重音的字母走逐篇比较，结果一样
  assert.deepEqual(s.search("apple").map((h) => h.note.path), ["a.md"]);
  assert.deepEqual(s.search("banana 香蕉").map((h) => h.note.path), ["b.md"]);
  assert.deepEqual(s.search("éclair").map((h) => h.note.path), ["Café.md"]);
  assert.deepEqual(s.search("café").map((h) => h.note.path), ["Café.md"]);
  assert.deepEqual(s.search("没有这个词"), []);

  // 第二次汇总待办、页面索引时，没改过的笔记不再读正文
  assert.deepEqual(s.allTasks().map((t) => t.text).sort(), ["买苹果", "吃香蕉"]);
  assert.equal(s.pageIndex().find((p) => p.path === "b.md")!.type, "项目");
  const reads: string[] = [];
  const exec = sql.exec.bind(sql);
  sql.exec = ((q: string, ...args: unknown[]) => { if (/SELECT (?:\*|id, rev, hash, content) FROM notes WHERE deleted = 0 AND id IN/.test(q)) reads.push(...(args as string[])); return exec(q, ...args); }) as typeof sql.exec;
  assert.equal(s.allTasks().length, 2);
  assert.equal(s.pageIndex().length, 3);
  assert.deepEqual(reads, []);
  // 改了一篇：保存时已同步刷新 note_derived 与缓存，汇总待办无需再次读正文，结果跟着变
  const a = s.read({ path: "a.md" });
  await s.saveMd({ path: "a.md", baseRev: a.note.rev, content: "Apple\n- [ ] 买梨" }, null);
  assert.deepEqual(s.allTasks().map((t) => t.text).sort(), ["买梨", "吃香蕉"]);
  assert.deepEqual(reads, []);
  // 若某篇派生行缺失/失效，重建时仍只读这一篇正文
  exec("DELETE FROM note_derived WHERE note_id = ?", a.note.id);
  const { s: cold } = service({}, sql);
  assert.deepEqual(cold.allTasks().map((t) => t.text).sort(), ["买梨", "吃香蕉"]);
  assert.deepEqual(reads, [a.note.id]);
  // 删掉的笔记不再出现
  await s.remove({ path: "b.md" });
  assert.deepEqual(s.allTasks().map((t) => t.text), ["买梨"]);
  assert.equal(s.pageIndex().length, 2);
});

test("文档摘要：只引用真实页，移动后复用，版本变化拒绝旧请求", async () => {
  let calls=0;
  const {s}=documentService(undefined,async (_,input)=>{
    calls++;
    assert.match(input,/Ardelva/);
    return JSON.stringify({summary:"融资概览",points:[{page:2,text:"预算"},{page:90,text:"不存在"}],folder:1});
  });
  s.mkdir("Ardelva","web");
  const r=await s.importFile("report.pdf",makePDF(["Ardelva roadmap","Ardelva budget"]),"待整理","web",true);
  assert.ok(!r.report && r.document);
  const {id,hash}=r.document;
  const brief=await s.documentBrief(id,hash,false,false);
  assert.equal(brief.summary,"融资概览");
  assert.deepEqual(brief.points,[{page:2,text:"预算"}]);
  assert.equal(brief.folder,"Ardelva");
  assert.equal(brief.automatic,true);
  await s.move({id},"Ardelva/report.pdf","web");
  assert.deepEqual(await s.documentBrief(id,hash,false,false),brief);
  assert.equal(calls,1);
  await assert.rejects(s.documentBrief(id,"old",false,false),/文件已更新/);
});

test("文档摘要：解析不了时把原因和状态码交给客户端，不当成服务器故障",async()=>{
  const {s}=documentService();
  const n=await s.saveBlob("待整理/坏的.pptx",new TextEncoder().encode("not a zip"),"application/vnd.openxmlformats-officedocument.presentationml.presentation",null);
  await assert.rejects(s.documentBrief(n.id,n.hash,false,false),
    (e:unknown)=>e instanceof NoteError && e.status===422 && /无法读取「坏的\.pptx」/.test(e.message));
});

test("PPTX 无模型时使用分页摘录，多个目录匹配不能自动移动",async()=>{
  const {s}=documentService();
  s.mkdir("销售","web");s.mkdir("产品","web");
  const ppt=makeFile("pptx",{title:"内部",content:"",slides:["销售","产品"].map(title=>({title,bullets:[title+"计划"]}))});
  const n=await s.saveBlob("待整理/季度.pptx",ppt.bytes,ppt.mimeType,null);
  const result=await s.documentBrief(n.id,n.hash,false,false);
  assert.equal(result.ai,false);
  assert.equal(result.automatic,false);
  assert.ok(result.points.some(p=>p.text.includes("销售")));
});

test("扫描页占位符不交给模型，目录选择不会越过候选列表",async()=>{
  const { makeBrief, destinations } = await import("../src/notes/documentBrief");
  const dirs=destinations([{path:"待整理/附件.pdf",kind:"file"},{path:"导入资料/记录.md",kind:"md"},{path:"项目/预算",kind:"dir"}]);
  assert.deepEqual(dirs,["项目/预算","项目"]);
  let calls=0;
  const empty=await makeBrief(["--- 第 1 页 ---\n[扫描页，服务器没有启用沙盒，无法识别]"],dirs,async()=>{calls++;return "{}";});
  assert.equal(calls,0);
  assert.deepEqual(empty.points,[]);
  const b=await makeBrief(["第一次预算"],dirs,async()=>JSON.stringify({summary:"测试",folder:"任意目录"}));
  assert.equal(b.folder,undefined);
  assert.equal(b.automatic,false);
  const c=await makeBrief(["项目预算和项目预算比较"],dirs,async()=>JSON.stringify({summary:"测试",folder:2}));
  assert.equal(c.folder,"项目");
  assert.equal(c.automatic,false);
});

test("文档摘要：模型超时先给原文摘录，不存起来，下次打开再生成",async()=>{
  const { makeBrief, BRIEF_MODEL_TIMEOUT } = await import("../src/notes/documentBrief");
  // 期限要短于隧道和 App 等一个请求的时间（约 100 秒）
  assert.ok(BRIEF_MODEL_TIMEOUT < 100_000);
  let aborted=false;
  const hang=(_s:string,_u:string,signal?:AbortSignal)=>new Promise<string>(()=>{signal?.addEventListener("abort",()=>{aborted=true;});});
  const t0=Date.now();
  const slow=await makeBrief(["Harbor budget review"],[],hang,false,50);
  assert.ok(Date.now()-t0<1000);
  assert.equal(aborted,true,"超时要取消模型请求");
  assert.equal(slow.ai,false);
  assert.equal(slow.unanswered,true);
  assert.match(slow.points[0].text,/Harbor budget/);
  // 不理会 signal 的模型也按期返回
  const deaf=await makeBrief(["Harbor budget review"],[],()=>new Promise<string>(()=>{}),false,50);
  assert.equal(deaf.unanswered,true);
  // 模型答了但格式不对：原文摘录照常存，不算没答
  const junk=await makeBrief(["Harbor budget review"],[],async()=>"{}");
  assert.equal(junk.unanswered,undefined);

  let fail=true, calls=0;
  const {s}=documentService(undefined,async()=>{calls++;if(fail)throw new Error("timeout");return JSON.stringify({summary:"预算评审"});});
  const r=await s.importFile("harbor.pdf",makePDF(["Harbor budget review"]),"待整理","web",true);
  const {id,hash}=r.document!;
  assert.equal((await s.documentBrief(id,hash,false,false)).ai,false);
  fail=false;
  const again=await s.documentBrief(id,hash,false,false);
  assert.equal(again.ai,true);
  assert.equal(again.summary,"预算评审");
  assert.equal((await s.documentBrief(id,hash,false,false)).summary,"预算评审");
  assert.equal(calls,2,"答出来的摘要存起来，第三次不再调模型");
});

test("阅读笔记按当前内容隔离、按 ID 去重，跨服务实例和改名保留",async()=>{
  const sql=fakeSql();
  const {s}=service({},sql);
  const n=await s.saveBlob("资料/图.pdf",makePDF(["first","second"]),"application/pdf",null);
  const add={id:crypto.randomUUID(),page:2,quote:"second",comment:"复核"};
  s.reading(n.id,n.hash,{page:2});
  s.reading(n.id,n.hash,{add});
  s.reading(n.id,n.hash,{add});
  await s.move({id:n.id},"另一个/图.pdf","测试");
  const other=service({},sql).s;
  assert.deepEqual(other.reading(n.id,n.hash),{page:2,marks:[add]});
  assert.throws(()=>s.reading(n.id,n.hash,{page:-1}));
  assert.equal(other.reading(n.id,n.hash,{remove:add.id}).marks.length,0);
  s.reading(n.id,n.hash,{add});
  const updated=await s.saveBlob("另一个/图.pdf",makePDF(["new"]),"application/pdf",null,n.id,2);
  assert.throws(()=>s.reading(n.id,n.hash,{page:1}),/更新/);
  assert.deepEqual(s.reading(updated.id,updated.hash),{page:1,marks:[{...add,previous:n.hash}]});
  assert.equal(s.reading(updated.id,updated.hash,{remove:add.id,version:n.hash}).marks.length,0);
  for(let i=0;i<500;i++) sql.exec("INSERT INTO note_reading VALUES(?,?,?,?,?,?,?)",n.id,n.hash,crypto.randomUUID(),1,"","x",i);
  assert.throws(()=>s.reading(updated.id,updated.hash,{add}),/500/);
});

test("PDF 范围读取校验版本与字节边界",async()=>{
  const {s}=service();
  const bytes=makePDF(["sample"]);
  const n=await s.saveBlob("图.pdf",bytes,"application/pdf",null);
  const request=(range:string,hash=n.hash)=>{
    const u=new URL("https://test/notes/raw?id="+n.id+"&hash="+hash);
    return s.handleHTTP(new Request(u,{headers:{range}}),["notes","raw"],u,null);
  };
  const r=await request("bytes=3-10");
  assert.equal(r.status,206);
  assert.equal(r.headers.get("content-range"),"bytes 3-10/"+bytes.length);
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()),bytes.slice(3,11));
  assert.deepEqual(new Uint8Array(await (await request("bytes=-8")).arrayBuffer()),bytes.slice(-8));
  assert.equal((await request("bytes=1-3,5-7")).status,200);
  assert.equal((await request("bytes=-0")).status,416);
  const old=new URL("https://test/notes/raw?id="+n.id+"&hash=old");
  assert.equal((await s.handleHTTP(new Request(old,{headers:{"if-none-match":'"'+n.hash+'"'}}),["notes","raw"],old,null)).status,409);
  assert.equal((await request("bytes=3-1")).status,416);
  assert.equal((await request("bytes=0-10","old")).status,409);
});

test("大 PPT 跳过服务端解析，短时间重复请求摘要受限",async()=>{
  const {s}=service();
  const n=await s.saveBlob("large.ppt",new Uint8Array(6*1024*1024),"application/vnd.ms-powerpoint",null);
  assert.deepEqual((await s.documentBrief(n.id,n.hash,false,true)).points,[]);
  await assert.rejects(s.documentBrief(n.id,n.hash,false,true),{status:429});
});

test("用户亲手保存时告诉记忆服务改了什么：改前是用户改的那一版，改后是用户交上来的；新建、冲突副本、助理写的不算", async () => {
  const edits: { id: string; path: string; before: string; after: string }[] = [];
  const { s } = service({ edited: (id, path, before, after) => edits.push({ id, path, before, after }) });
  const put = async (body: unknown, session = "S1") => {
    const url = new URL("https://x.test/api/notes/file");
    const res = await s.handleHTTP(new Request(url, { method: "PUT", body: JSON.stringify(body) }), ["notes", "file"], url, "网页", session);
    return res.json() as Promise<{ note: { id: string; rev: number }; conflict?: unknown }>;
  };
  const path = "会议/周会.md";
  const created = await put({ path, baseRev: 0, content: "和华南医疗开会\n\n第二段\n\n第三段\n" });
  assert.equal(edits.length, 0, "新建不算");
  const { id, rev } = created.note;
  await put({ id, path, baseRev: rev, content: "和华澜医疗开会\n\n第二段\n\n第三段\n" });
  assert.deepEqual(edits, [{ id, path, before: "和华南医疗开会\n\n第二段\n\n第三段\n", after: "和华澜医疗开会\n\n第二段\n\n第三段\n" }]);
  // 助理改的不经过这里
  const cur = s.read({ id }).note;
  await s.saveMd({ id, path, baseRev: cur.rev, content: "和华澜医疗开会\n\n第二段\n\n第三段\n助理补的一行\n" }, "助理");
  assert.equal(edits.length, 1);
  // 在旧版本上改（服务器合并了助理那行）：改前是用户手上的旧版，改后是用户交上来的，不含合并进来的
  const merged = await put({ id, path, baseRev: cur.rev, content: "和华澜医疗的张总开会\n\n第二段\n\n第三段\n" });
  assert.ok(!merged.conflict);
  assert.match(s.read({ id }).content ?? "", /张总[\s\S]*助理补的一行/);
  assert.deepEqual(edits.at(-1), { id, path, before: "和华澜医疗开会\n\n第二段\n\n第三段\n", after: "和华澜医疗的张总开会\n\n第二段\n\n第三段\n" });
  // 没改内容：不算
  const n = edits.length;
  const now = s.read({ id }).note;
  await put({ id, path, baseRev: now.rev, content: s.read({ id }).content });
  assert.equal(edits.length, n);
  // 同一台设备在旧版本上接着改（上一版的回应丢了）：改前是它自己最后交上来的那版
  await put({ id, path, baseRev: rev, content: "和华澜医疗的王总开会\n\n第二段\n\n第三段\n" });
  assert.deepEqual(edits.at(-1), { id, path, before: "和华澜医疗的张总开会\n\n第二段\n\n第三段\n", after: "和华澜医疗的王总开会\n\n第二段\n\n第三段\n" });
  // 另一台设备冲突（另存副本）：不算
  const m = edits.length;
  const conflict = await put({ id, path, baseRev: rev, content: "和华北医疗开会\n\n第二段\n\n第三段\n" }, "S2");
  assert.ok(conflict.conflict);
  assert.equal(edits.length, m);
});

test("单标签页草稿携带原 client 恢复保存不产生冲突副本，不同标签页改同一段仍判冲突", async () => {
  const { s } = service();
  const put = async (body: unknown) => {
    const url = new URL("https://device.invalid/notes/file");
    const res = await s.handleHTTP(new Request(url, { method: "PUT", body: JSON.stringify(body) }), ["notes", "file"], url, "device", "device");
    return res.json() as Promise<{ note: { id: string; rev: number }; content?: string; conflict?: { path: string } }>;
  };
  const path = "文档/CX204D.md";
  const r1 = await put({ path, baseRev: 0, content: "# 标题\n\n今天，通过数台主机组网", client: "tabA" });
  const { id } = r1.note;
  // 上一次异步保存已在本地落库（rev 2），草稿仍停留在 baseRev=1 但保留了原 client=tabA
  const r2 = await put({ id, path, baseRev: 1, content: "# 标题\n\n今天，通过数台主机组网，在企业环境中运行", client: "tabA" });
  assert.equal(r2.note.rev, 2);
  assert.ok(!r2.conflict);
  // 刷新后携带草稿里记录的原 client=tabA 和旧 baseRev=1 继续保存：同端线性续写，不应产生冲突副本
  const r3 = await put({ id, path, baseRev: 1, content: "# 标题\n\n今天，通过数台主机组网，在企业环境中运行开源模型，大家", client: "tabA" });
  assert.ok(!r3.conflict, "携带原标签页 client 恢复草稿不应产生冲突副本");
  assert.equal(r3.note.rev, 3);
  assert.equal(s.read({ id }).content, "# 标题\n\n今天，通过数台主机组网，在企业环境中运行开源模型，大家");
  // 另一个不同标签页（tabB）拿旧 baseRev=1 改同一段：仍应判冲突并另存副本
  const r4 = await put({ id, path, baseRev: 1, content: "# 标题\n\n今天，完全不同的另一段修改", client: "tabB" });
  assert.ok(r4.conflict, "不同标签页并发改同一段仍须生成冲突副本");
  assert.match(r4.conflict!.path, /冲突副本 device/);
});

