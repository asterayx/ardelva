// 知识缓存和页面修改建议（docs/memory-cache.md）：真实的 NotesService + MemoryService，模型用假的。
// 运行：npx tsx --test test/memory-cache.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryService, notesBridge, sectionHash, sectionText, pageAnchors, applyToSection, parseExtraction, expiresAt, type MemoryItem } from "../src/memory";
import { deriveSystem, extractSystem, migrateSystem, consolidateSystem } from "../src/memory/prompts";
import { MemoryDB } from "../src/memory/db";
import { EmbeddingClient } from "../src/memory/retrieval";
import { NotesService } from "../src/notes/index";
import { emptyConfig, type ChatMessage, type UserConfig } from "../src/types";
import type { ToolContext } from "../src/tool";
import { fakeSql } from "./memory-helpers";

function fakeBucket(): R2Bucket {
  const m = new Map<string, Uint8Array>();
  return {
    put: async (k: string, data: Uint8Array) => { m.set(k, data); },
    get: async (k: string) => { const v = m.get(k); return v ? { arrayBuffer: async () => v.slice().buffer, text: async () => new TextDecoder().decode(v) } : null; },
    delete: async (k: string | string[]) => { for (const x of Array.isArray(k) ? k : [k]) m.delete(x); },
  } as unknown as R2Bucket;
}

type Complete = (system: string, user: string) => string | Promise<string>;

/// 假的提炼：把这一节原文里「- 」开头的行（去掉括号里的日期来源）当作条目
const fakeDerive = (user: string) => {
  const body = user.slice(user.indexOf("## 这一节的原文\n") + "## 这一节的原文\n".length);
  const items = body.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2).replace(/（[^）]*）$/, "").trim());
  return JSON.stringify({ items });
};

function harness(opts: { config?: (c: UserConfig) => void } = {}) {
  const sql = fakeSql();
  const config = emptyConfig();
  // 这些测试大多在测「先确认」的流程：默认关掉直接写（产品默认是直接写，见下面专门的测试）
  config.settings.memoryPageEditsDirect = false;
  opts.config?.(config);
  const calls: { system: string; user: string }[] = [];
  const chat: { convId: string | null; text: string }[] = [];
  const wakes: number[] = [];
  const h = {
    sql, config, calls, chat, wakes,
    complete: ((s: string, u: string) => (s === deriveSystem ? fakeDerive(u) : '{"operations":[]}')) as Complete,
    svc: null as unknown as MemoryService,
    notes: null as unknown as NotesService,
  };
  h.notes = new NotesService({
    sql, bucket: fakeBucket(), blobPrefix: () => "u/U/notes/", changed: () => {},
    index: async () => {}, unindex: (id) => h.svc.deleteNote(id),
    saved: (id, path, content) => { void h.svc.sourceChanged(id, content, path); },
    read: (id) => h.svc.noteRead(id),
    timeZone: () => "Asia/Shanghai", conversation: () => null, settings: undefined,
  });
  h.notes.init();
  const bridge = notesBridge(h.notes, () => "Asia/Shanghai");
  h.svc = new MemoryService({
    sql, config: () => config, secret: async () => "",
    complete: async (system, user) => { calls.push({ system, user }); return h.complete(system, user); },
    readText: async () => null,
    note: (convId, text) => { chat.push({ convId, text }); },
    changed: () => {}, timeZone: () => "Asia/Shanghai",
    notes: () => bridge, wakeAt: (at) => { wakes.push(at); },
  });
  h.svc.init();
  h.svc.deriveDelayMs = 0;
  return h;
}

const ORG = `---
type: 组织
---

# 华东机械

## 基本情况

- 华东机械在苏州
- 主营数控机床

## 联系人

- 王总负责采购
`;

async function savePage(h: ReturnType<typeof harness>, path: string, content: string) {
  const cur = h.notes.find({ path });
  const r = await h.notes.saveMd({ id: cur?.id, path, baseRev: cur?.rev ?? 0, content }, "Mac");
  await settle(h);
  return r.note;
}
/// 等保存回调里的哈希（异步）算完
/// 等保存回调里的作废检查（异步算哈希）做完
const settle = (h: { svc: { settled(): Promise<void> } }) => h.svc.settled();
const knowledge = (h: ReturnType<typeof harness>) => h.svc.snapshot().memories.filter((m) => m.kind === "knowledge");
const derives = (h: ReturnType<typeof harness>) => h.calls.filter((c) => c.system === deriveSystem).length;
let t0 = Date.now() - 100000;
const msg = (role: "user" | "assistant", text: string): ChatMessage => ({
  id: crypto.randomUUID().toUpperCase(), role, text, toolCalls: [], isError: false, isNote: false, createdAt: (t0 += 1000),
});

// MARK: 工具函数

test("小节哈希：规范化空白、按标题或块 ID、整篇；切分和写入小节", async () => {
  const md = "---\ntype: 人\n---\n# 李雷\n\n## 基本情况\n\n- 在上海\n\n## 往来\n\n一段话 ^abc123\n";
  assert.deepEqual(pageAnchors(md), ["基本情况", "往来"]);
  assert.deepEqual(pageAnchors("# 只有标题\n\n正文"), [""]);
  assert.equal(sectionText(md, "^abc123"), "一段话");
  assert.equal(sectionText(md, "不存在"), null);
  assert.ok(!sectionText(md, "")!.includes("type: 人"));
  const h1 = await sectionHash(md, "基本情况");
  assert.match(h1!, /^[0-9a-f]{16}$/);
  assert.equal(await sectionHash(md.replace("- 在上海", "-   在上海  "), "基本情况"), await sectionHash(md.replace("- 在上海", "- 在上海"), "基本情况"));
  assert.notEqual(await sectionHash(md.replace("在上海", "在北京"), "基本情况"), h1);
  assert.equal(await sectionHash(md.replace("在上海", "在北京"), "往来"), await sectionHash(md, "往来"));
  // 追加到小节末尾（下一节之前）、替换正文、小节不存在时新建
  const a = applyToSection(md, "基本情况", "append", "- 爱喝茶");
  assert.match(a.content, /- 在上海\n\n- 爱喝茶\n\n## 往来/);
  assert.equal(a.before, "## 基本情况\n\n- 在上海");
  assert.equal(a.after, "## 基本情况\n\n- 在上海\n\n- 爱喝茶");
  const r = applyToSection(md, "基本情况", "replace", "- 在北京");
  assert.match(r.content, /## 基本情况\n\n- 在北京\n\n## 往来/);
  const n = applyToSection(md, "爱好", "append", "- 足球");
  assert.ok(n.content.endsWith("^abc123\n\n## 爱好\n\n- 足球\n"));
  assert.equal(n.before, "");
  const last = applyToSection(md, "往来", "append", "- 新的");
  assert.ok(last.content.endsWith("一段话 ^abc123\n\n- 新的\n"));
});

test("解析提取输出：个人记忆 + 页面修改建议，旧格式也认；到期日期按时区", () => {
  const p = parseExtraction(JSON.stringify({
    operations: [{ op: "add", content: "用户这周在深圳出差", category: "近期状态", expires: "2026-12-13" }],
    pages: [{ page: "[[华东机械]]", anchor: "## 联系人", action: "append", text: "- 王总离职了" }, { page: "x" }, { page: "李雷", text: "- 新人", newPage: { type: "人", title: "李/雷" } }],
  }), "Asia/Shanghai")!;
  assert.equal(p.ops[0].expires, Date.parse("2026-12-14T00:00:00+08:00"));
  assert.equal(p.pages.length, 2);
  assert.deepEqual(p.pages[0], { page: "华东机械", anchor: "联系人", action: "append", text: "- 王总离职了", newPage: null, reason: null });
  assert.equal(p.pages[1].newPage!.title, "李 雷");
  assert.deepEqual(parseExtraction('{"operations":[]}', "UTC"), { ops: [], pages: [], speech: [], rows: [] });
  assert.equal(expiresAt("2026-01-01", "UTC"), Date.parse("2026-01-02T00:00:00Z"));
  assert.equal(expiresAt("明天", "UTC"), null);
  assert.equal(expiresAt("2026-02-29", "UTC"), null);
});

// MARK: 作废 → 不用 → 重新提炼

test("知识缓存：保存后马上召回（不等哈希算完）也拿不到过期内容", async () => {
  const h = harness();
  const note = await savePage(h, "客户/华东机械.md", ORG);
  await h.svc.deriveNote(note.id, true);
  const cur = h.notes.find({ id: note.id })!;
  // 不等保存回调：直接召回，召回要先等作废检查做完
  await h.notes.saveMd({ id: cur.id, path: cur.path, baseRev: cur.rev, content: ORG.replace("王总负责采购", "李经理负责采购") }, "Mac");
  const r = await h.svc.recall("C", "华东机械的采购找谁");
  assert.ok(!h.svc.recallSection(r).includes("王总负责采购"));
  assert.ok(!r.memories.some((x) => x.item.stale));
});

test("知识缓存：提炼、同页别处修改不作废、本节修改作废并换成指引、防抖后重新提炼", async () => {
  const h = harness();
  const note = await savePage(h, "客户/华东机械.md", ORG);
  // 没提炼过的页面保存不会提炼
  assert.equal(h.svc.nextDueAt(), null);
  await h.svc.deriveNote(note.id, true);
  let ks = knowledge(h);
  assert.deepEqual(ks.map((m) => m.content).sort(), ["华东机械在苏州", "主营数控机床", "王总负责采购"].sort());
  const wang = ks.find((m) => m.content === "王总负责采购")!;
  assert.equal(wang.source!.anchor, "联系人");
  assert.equal(wang.source!.path, "客户/华东机械.md");
  assert.equal(wang.source!.noteId, note.id);
  assert.equal(wang.source!.rev, note.rev);
  assert.equal(wang.category, "组织");
  assert.equal(wang.stale, false);
  assert.equal(derives(h), 2);

  // 召回：带出处；命中统计
  let r = await h.svc.recall("C", "华东机械的采购找谁");
  assert.ok(r.memories.some((x) => x.item.id === wang.id));
  let section = h.svc.recallSection(r);
  assert.match(section, /\[[0-9a-f]{8}\]（知识库 \[\[华东机械#联系人\]\]，\d{4}-\d\d-\d\d）王总负责采购/);
  assert.equal(h.svc.getMemory(wang.id)!.hits, 1);
  assert.ok(h.svc.getMemory(wang.id)!.lastUsed! > Date.now() - 5000);
  // 知识缓存不进核心资料
  assert.equal(h.svc.coreSection(), "");

  // 改「基本情况」：联系人的缓存不受影响
  await savePage(h, "客户/华东机械.md", ORG.replace("主营数控机床", "主营数控机床和机器人"));
  ks = knowledge(h);
  assert.equal(ks.find((m) => m.id === wang.id)!.stale, false);
  assert.ok(ks.filter((m) => m.source!.anchor === "基本情况").every((m) => m.stale));
  assert.ok(h.svc.nextDueAt() != null);

  // 改「联系人」：作废，召回时换成指引，不交给模型
  await savePage(h, "客户/华东机械.md", ORG.replace("主营数控机床", "主营数控机床和机器人").replace("王总负责采购", "李经理负责采购"));
  assert.equal(h.svc.getMemory(wang.id)!.stale, true);
  r = await h.svc.recall("C", "华东机械的采购找谁");
  assert.ok(!r.memories.some((x) => x.item.stale));
  section = h.svc.recallSection(r);
  assert.ok(!section.includes("王总负责采购"));
  assert.match(section, /- 关于「华东机械 · 联系人」的记忆正在更新，需要时用 note_read 读 \[\[华东机械#联系人\]\]。/);
  // memory_search 也不给过期的
  const tool = h.svc.tools().find((t) => t.name === "memory_search")!;
  assert.ok(!(await tool.run!({ query: "王总负责采购" }, { convId: "C" } as unknown as ToolContext)).text.includes("王总负责采购"));
  // 英文账号的指引行
  h.config.settings.language = "en";
  assert.match(h.svc.recallSection(r), /Memory about "华东机械 · 联系人" is being updated; if needed, read \[\[华东机械#联系人\]\] with note_read\./);
  h.config.settings.language = null;

  // 防抖：到期后重新提炼过期的两节，清掉 stale
  const before = derives(h);
  await h.svc.runDue();
  assert.equal(derives(h) - before, 2);
  ks = knowledge(h);
  assert.ok(ks.every((m) => !m.stale));
  assert.ok(ks.some((m) => m.content === "李经理负责采购"));
  assert.ok(ks.some((m) => m.content === "主营数控机床和机器人"));
  assert.ok(!ks.some((m) => m.content === "王总负责采购"));
  // 没变的条目保持原样（id 不变）
  assert.ok(ks.some((m) => m.content === "华东机械在苏州"));
  assert.equal(h.svc.nextDueAt(), null);
  // 提炼的输入：页面标题、类型、原来的条目
  const last = h.calls.filter((c) => c.system === deriveSystem).pop()!.user;
  assert.match(last, /^页面：华东机械（类型：组织，路径：客户\/华东机械\.md）\n小节：/);
  assert.match(last, /## 原来的条目\n- /);

  // 删掉一节：这一节的缓存删除
  await savePage(h, "客户/华东机械.md", ORG.replace("## 联系人\n\n- 王总负责采购\n", ""));
  await h.svc.runDue();
  assert.ok(!knowledge(h).some((m) => m.source!.anchor === "联系人"));
});

test("防抖：连续修改只提炼一次；只有实体页参与", async () => {
  const h = harness();
  h.svc.deriveDelayMs = 60_000;
  const note = await savePage(h, "客户/华东机械.md", ORG);
  await h.svc.deriveNote(note.id, true);
  const n0 = derives(h);
  await savePage(h, "客户/华东机械.md", ORG.replace("王总", "李总"));
  const due1 = h.svc.nextDueAt()!;
  await new Promise((r) => setTimeout(r, 5));
  await savePage(h, "客户/华东机械.md", ORG.replace("王总", "赵总"));
  assert.ok(h.svc.nextDueAt()! > due1, "再次修改把时间往后推");
  assert.ok(h.wakes.length >= 2);
  await h.svc.runDue(); // 还没到时间
  assert.equal(derives(h), n0);
  // 不是实体页：不提炼，有缓存也删掉
  const doc = await savePage(h, "文档/方案.md", "---\ntype: 文档\n---\n\n## 背景\n\n- 一些事实\n");
  await h.svc.deriveNote(doc.id, true);
  assert.equal(knowledge(h).filter((m) => m.source!.noteId === doc.id).length, 0);
  // 页面改成了普通笔记：缓存删除
  await savePage(h, "客户/华东机械.md", "# 华东机械\n\n## 联系人\n\n- 赵总\n");
  await h.svc.deriveNote(note.id, false);
  assert.equal(knowledge(h).length, 0);
});

test("笔记删除：缓存全部删除；从回收站恢复：重新提炼", async () => {
  const h = harness();
  const note = await savePage(h, "客户/华东机械.md", ORG);
  await h.svc.deriveNote(note.id, true);
  assert.equal(knowledge(h).length, 3);
  await h.notes.remove({ id: note.id });
  assert.equal(knowledge(h).length, 0);
  const entry = h.notes.trash().entries[0];
  await h.notes.restore([entry.id], "Mac");
  await settle(h);
  assert.ok(h.svc.nextDueAt() != null);
  await h.svc.runDue();
  assert.equal(knowledge(h).length, 3);
});

test("提炼期间页面又改了：结果不算，保持过期", async () => {
  const h = harness();
  const note = await savePage(h, "客户/华东机械.md", ORG);
  let saved = false;
  h.complete = async (s, u) => {
    if (s !== deriveSystem) return '{"operations":[]}';
    // 在第二节模型响应返回前完成保存，不依赖两次异步哈希的执行顺序。
    if (u.includes("小节：联系人")) {
      await savePage(h, note.path, ORG + "\n补充\n");
      saved = true;
    }
    return fakeDerive(u);
  };
  await h.svc.deriveNote(note.id, true);
  assert.ok(saved);
  assert.ok(!knowledge(h).some((m) => m.source!.anchor === "联系人"));
  assert.ok(h.svc.nextDueAt() != null);
});

// MARK: 到期

test("近期状态：到期后不召回、不常驻，每日对账删除并记一条修改记录", async () => {
  const h = harness();
  const past = Date.now() - 1000;
  await h.svc.add("用户这周在深圳出差", "近期状态", true, null, "手动添加", past);
  await h.svc.add("用户下周休假", "近期状态", false, null, "手动添加", Date.now() + 86400_000);
  assert.equal(h.svc.coreSection(), "");
  const r = await h.svc.recall("C", "用户在深圳出差吗");
  assert.ok(!r.memories.some((m) => m.item.content.includes("深圳")));
  const future = h.svc.snapshot().memories.find((m) => m.content === "用户下周休假")!;
  assert.ok(future.expires! > Date.now());
  assert.equal(future.kind, "personal");
  await h.svc.consolidateIfDue();
  await h.svc.idle();
  const mems = h.svc.snapshot().memories;
  assert.deepEqual(mems.map((m) => m.content), ["用户下周休假"]);
  assert.equal(h.svc.logs()[0].action, "delete");
  assert.equal(h.svc.logs()[0].note, "近期状态到期");
  // 提示里的写法带到期日
  const tool = h.svc.tools().find((t) => t.name === "memory_search")!;
  assert.match((await tool.run!({ query: "休假", scope: "memories" }, { convId: "C" } as unknown as ToolContext)).text, /（近期状态，到期 \d{4}-\d\d-\d\d，更新于/);
});

// MARK: 页面修改建议

test("提取：个人记忆 + 页面修改建议进待确认，显示差异；确认后写进页面并立即提炼", async () => {
  const h = harness();
  const note = await savePage(h, "客户/华东机械.md", ORG);
  await h.svc.deriveNote(note.id, true);
  h.complete = (s, u) => {
    if (s === deriveSystem) return fakeDerive(u);
    if (s !== extractSystem) return '{"operations":[]}';
    assert.match(u, /## 知识库里的相关页面\n- 客户\/华东机械\.md（类型：组织；小节：基本情况、联系人）/);
    return JSON.stringify({
      operations: [{ op: "add", evidence: "和王总沟通前要先寒暄", content: "用户和王总沟通前要先寒暄", category: "人际关系" }],
      pages: [
        { page: "客户/华东机械.md", anchor: "联系人", action: "append", text: "- 李经理负责售后" },
        { page: "韩梅梅", anchor: "基本情况", action: "append", text: "- 在华东机械做售后经理", newPage: { type: "人", title: "韩梅梅" } },
        { page: "不存在的页面", anchor: "", action: "append", text: "- 什么" },
      ],
    });
  };
  await h.svc.afterTurn("CONV", [msg("user", "华东机械的售后现在是李经理，韩梅梅是售后经理。和王总沟通前要先寒暄"), msg("assistant", "好的")], "华东机械售后");
  const snap = h.svc.snapshot();
  assert.deepEqual(snap.memories.filter((m) => m.kind === "personal").map((m) => m.content), ["用户和王总沟通前要先寒暄"]);
  const pending = snap.pending.filter((p) => p.kind === "page");
  assert.equal(pending.length, 3);
  assert.equal(pending[0].op.op, "page");
  assert.equal(pending[0].convID, "CONV");
  assert.equal(pending[0].page!.from, "华东机械售后");
  const pv = pending[0].preview!;
  assert.equal(pv.path, "客户/华东机械.md");
  assert.equal(pv.noteId, note.id);
  assert.equal(pv.before, "## 联系人\n\n- 王总负责采购");
  assert.match(pv.after, /^## 联系人\n\n- 王总负责采购\n\n- 李经理负责售后（\d{4}-\d\d-\d\d，来自对话「华东机械售后」）$/);
  assert.equal(pending[1].preview!.newPage, true);
  assert.equal(pending[2].preview!.error, "没有找到页面「不存在的页面」");
  // 页面修改建议不在对话里提示（打开页面时就地显示）
  assert.doesNotMatch(h.chat.map((c) => c.text).join("\n"), /页面修改建议/);

  // 确认第一条：写进页面，同一步提炼这一节
  assert.equal(await h.svc.approve(pending[0].id), true);
  const content = h.notes.find({ id: note.id })!.content!;
  assert.match(content, /- 王总负责采购\n\n- 李经理负责售后（\d{4}-\d\d-\d\d，来自对话「华东机械售后」）\n$/);
  await settle(h);
  const ks = knowledge(h);
  assert.ok(ks.some((m) => m.content === "李经理负责售后" && !m.stale));
  assert.ok(ks.every((m) => !m.stale), "保存回调不会把刚提炼的标成过期");
  // 新建页面：按类型模板
  assert.equal(await h.svc.approve(pending[1].id), true);
  const p = h.notes.find({ path: "人/韩梅梅.md" })!;
  assert.match(p.content!, /^---\ntype: 人\n---\n\n# 韩梅梅\n\n## 基本情况\n\n- 在华东机械做售后经理（/);
  assert.ok(knowledge(h).some((m) => m.source!.noteId === p.id && m.content === "在华东机械做售后经理"));
  // 页面不存在的：报错，留在列表里；可以修改后再确认
  const r = await (h.svc.handleHTTP(new Request("http://x/api/memory/pending/" + pending[2].id + "/approve", { method: "POST" }), `/pending/${pending[2].id}/approve`));
  assert.equal(r.status, 409);
  const edited = await h.svc.handleHTTP(new Request("http://x", { method: "PATCH", body: JSON.stringify({ page: "客户/华东机械.md", anchor: "基本情况", text: "- 有两个厂" }) }), `/pending/${pending[2].id}`);
  assert.equal(edited.status, 200);
  const ed = await edited.json() as { preview: { path: string; error: string | null } };
  assert.equal(ed.preview.path, "客户/华东机械.md");
  assert.equal(ed.preview.error, null);
  assert.equal(await h.svc.approve(pending[2].id), true);
  assert.equal(h.svc.snapshot().pending.length, 0);
  // 知识缓存不能在记忆页改
  const k = knowledge(h)[0];
  const patch = await h.svc.handleHTTP(new Request("http://x", { method: "PATCH", body: JSON.stringify({ content: "x" }) }), `/${k.id}`);
  assert.equal(patch.status, 409);
  const tools = h.svc.tools();
  const upd = tools.find((t) => t.name === "memory_update")!;
  assert.equal((await upd.run!({ id: k.id, content: "改掉" }, {} as ToolContext)).text, "没有找到该记忆，或者内容没有变化");
  assert.equal((await tools.find((t) => t.name === "memory_delete")!.run!({ id: k.id }, {} as ToolContext)).text, "没有找到该记忆");
  assert.match(tools.find((t) => t.name === "memory_save")!.description, /客观事实不要存成记忆/);
});

test("设置成直接写：页面修改建议直接写进页面；读过外部内容的一轮先确认", async () => {
  const h = harness({ config: (c) => { c.settings.memoryPageEditsDirect = true; } });
  const note = await savePage(h, "客户/华东机械.md", ORG);
  h.complete = (s, u) => s === deriveSystem ? fakeDerive(u) : s === extractSystem
    ? JSON.stringify({ operations: [], pages: [{ page: "华东机械", anchor: "联系人", action: "append", text: "- 赵工负责技术" }] })
    : '{"operations":[]}';
  await h.svc.afterTurn("C1", [msg("user", "华东机械的技术是赵工"), msg("assistant", "好")], "技术");
  assert.match(h.notes.find({ id: note.id })!.content!, /- 赵工负责技术（/);
  assert.match(h.chat[0].text, /^已写进页面：\[\[华东机械\]\]/);
  assert.equal(h.svc.snapshot().pending.length, 0);
  h.complete = (s, u) => s === deriveSystem ? fakeDerive(u) : s === extractSystem
    ? JSON.stringify({ operations: [], pages: [{ page: "华东机械", anchor: "联系人", action: "append", text: "- 钱工负责测试" }] })
    : '{"operations":[]}';
  await h.svc.afterTurn("C2", [msg("user", "看看这个网页，华东机械的测试是钱工"), msg("assistant", "好")], "网页", { untrusted: true });
  const pending = h.svc.snapshot().pending;
  assert.equal(pending.length, 1);
  assert.doesNotMatch(h.notes.find({ id: note.id })!.content!, /钱工负责测试/);
  await h.svc.approve(pending[0].id);
  assert.match(h.notes.find({ id: note.id })!.content!, /- 钱工负责测试（/);
});

// MARK: 每晚对账

test("每晚对账：核对哈希、补进热数据、淘汰冷数据、总量上限", async () => {
  const h = harness();
  const note = await savePage(h, "客户/华东机械.md", ORG);
  await h.svc.deriveNote(note.id, true);
  // 漏过保存通知的修改（直接改数据库）
  h.sql.exec("UPDATE notes SET content = ?, rev = rev + 1 WHERE id = ?", ORG.replace("王总", "孙总"), note.id);
  // 热数据：读了 3 次的实体页
  const hot = await savePage(h, "人/李雷.md", "---\ntype: 人\n---\n\n# 李雷\n\n## 基本情况\n\n- 李雷是工程师\n");
  const read = h.notes.tools().find((t) => t.name === "note_read")!;
  for (let i = 0; i < 3; i++) await read.run!({ path: "人/李雷" }, {} as ToolContext);
  // 冷数据：30 天没用
  const cold = knowledge(h).find((m) => m.source!.anchor === "基本情况")!;
  h.sql.exec("UPDATE memories SET last_used = ? WHERE id = ?", Date.now() - 31 * 86400_000, cold.id);
  const svc2 = new MemoryService({ ...(h.svc as unknown as { deps: ConstructorParameters<typeof MemoryService>[0] }).deps });
  svc2.init();
  svc2.deriveDelayMs = 0;
  await svc2.consolidateIfDue();
  await svc2.idle();
  const ks = svc2.snapshot().memories.filter((m) => m.kind === "knowledge");
  assert.ok(!ks.some((m) => m.id === cold.id), "冷数据淘汰");
  assert.ok(ks.find((m) => m.content === "王总负责采购")!.stale, "哈希不一致的标为过期");
  await svc2.runDue();
  const after = svc2.snapshot().memories.filter((m) => m.kind === "knowledge");
  assert.ok(after.some((m) => m.content === "孙总负责采购"));
  assert.ok(after.some((m) => m.source!.noteId === hot.id), "热数据补进来");
  // 同一天不重复对账
  const n = derives(h);
  await svc2.consolidateIfDue();
  await svc2.idle();
  assert.equal(derives(h), n);
});

test("知识缓存上限 300 条：按命中和最近使用淘汰", async () => {
  const h = harness();
  const lines = Array.from({ length: 5 }, (_, i) => `- 事实${i}`).join("\n");
  const sections = Array.from({ length: 62 }, (_, i) => `## 小节${i}\n\n${lines.replace(/事实/g, `第${i}节事实`)}\n`).join("\n");
  const note = await savePage(h, "项目/大项目.md", `---\ntype: 项目\n---\n\n# 大项目\n\n${sections}`);
  await h.svc.deriveNote(note.id, true);
  assert.equal(knowledge(h).length, 310);
  const keep = knowledge(h).find((m) => m.content === "第0节事实0")!;
  h.sql.exec("UPDATE memories SET hits = 50 WHERE id = ?", keep.id);
  const svc2 = new MemoryService({ ...(h.svc as unknown as { deps: ConstructorParameters<typeof MemoryService>[0] }).deps });
  svc2.init();
  await svc2.reconcile();
  const ks = svc2.snapshot().memories.filter((m) => m.kind === "knowledge");
  assert.equal(ks.length, 300);
  assert.ok(ks.some((m) => m.id === keep.id));
  assert.equal(svc2.snapshot().knowledge.max, 300);
});

test("重建：清空后从全部实体页提炼", async () => {
  const h = harness();
  await savePage(h, "客户/华东机械.md", ORG);
  await savePage(h, "人/李雷.md", "---\ntype: Person\n---\n\n# 李雷\n\n- 李雷是工程师\n");
  await savePage(h, "随笔.md", "# 随笔\n\n- 不是实体\n");
  const r = await h.svc.handleHTTP(new Request("http://x", { method: "POST" }), "/knowledge/rebuild");
  assert.equal(r.status, 202);
  await h.svc.idle();
  assert.deepEqual(knowledge(h).map((m) => m.content).sort(), ["华东机械在苏州", "主营数控机床", "王总负责采购", "李雷是工程师"].sort());
  assert.equal(knowledge(h).find((m) => m.content === "李雷是工程师")!.source!.anchor, "");
});

// MARK: 迁移

test("迁移：个人记忆补分类和到期，工作事实变成按页面分组的建议，确认后才删除原记忆；重复调用不重复", async () => {
  const h = harness();
  const note = await savePage(h, "客户/华东机械.md", ORG);
  const a = (await h.svc.add("用户喜欢靠窗的座位", "其他"))!;
  const b = (await h.svc.add("用户这周在深圳出差", "计划日程"))!;
  const c = (await h.svc.add("华东机械的王总负责采购", "工作"))!;
  const d = (await h.svc.add("华东机械在苏州", "工作"))!;
  h.complete = (s, u) => {
    if (s === deriveSystem) return fakeDerive(u);
    if (s !== migrateSystem) return '{"operations":[]}';
    assert.match(u, /## 知识库里的相关页面\n- 客户\/华东机械\.md（类型：组织；小节：基本情况、联系人）/);
    assert.match(u, /## 记忆\n\[/);
    return JSON.stringify({
      keep: [{ id: a.id, category: "偏好" }, { id: b.id, category: "近期状态", expires: "2026-12-13" }],
      pages: [{ page: "客户/华东机械.md", anchor: "联系人", text: "- 王总负责采购\n- 在苏州", ids: [c.id, d.id, "nope"] }],
    });
  };
  const r = await h.svc.handleHTTP(new Request("http://x", { method: "POST", body: "{}" }), "/migrate");
  assert.equal(r.status, 202);
  await h.svc.idle();
  const snap = h.svc.snapshot();
  assert.equal(snap.migration.state, "done");
  assert.equal(snap.migration.total, 4);
  assert.equal(snap.migration.suggestions, 1);
  assert.equal(h.svc.getMemory(a.id)!.category, "偏好");
  assert.equal(h.svc.getMemory(b.id)!.category, "近期状态");
  assert.equal(h.svc.getMemory(b.id)!.expires, Date.parse("2026-12-14T00:00:00+08:00"));
  assert.equal(snap.pending.length, 1);
  assert.deepEqual(snap.pending[0].page!.sourceIds, [c.id, d.id]);
  assert.ok(h.svc.getMemory(c.id), "确认前原记忆还在");
  // 重复调用：不再问模型
  const n = h.calls.filter((x) => x.system === migrateSystem).length;
  await h.svc.migrate();
  await h.svc.idle();
  assert.equal(h.calls.filter((x) => x.system === migrateSystem).length, n);
  // force：只看没处理过的（这里没有），也不会重复建议
  await h.svc.migrate(true);
  await h.svc.idle();
  assert.equal(h.svc.snapshot().pending.length, 1);
  // 确认：写进页面，原记忆删除
  await h.svc.approve(snap.pending[0].id);
  assert.equal(h.svc.getMemory(c.id), null);
  assert.equal(h.svc.getMemory(d.id), null);
  assert.match(h.notes.find({ id: note.id })!.content!, /\n\n- 王总负责采购（\d{4}-\d\d-\d\d，来自记忆）\n- 在苏州（\d{4}-\d\d-\d\d，来自记忆）\n$/);
  assert.match(h.svc.logs()[0].note, /^已写进页面「华东机械」/);
  // 不确认的保留为个人记忆（这里是 a、b）
  assert.equal(h.svc.snapshot().memories.filter((m) => m.kind === "personal").length, 2);
});

// MARK: 表结构

test("旧的记忆表：加列后原有条目是个人记忆；整理只看个人记忆", async () => {
  const sql = fakeSql();
  sql.exec(`CREATE TABLE memories(id TEXT PRIMARY KEY, content TEXT NOT NULL, category TEXT, core INTEGER,
        source_conv TEXT, created REAL, updated REAL, embedding BLOB, embed_sig TEXT)`);
  sql.exec(`CREATE TABLE memory_pending(id TEXT PRIMARY KEY, batch TEXT, ts REAL, op TEXT, conv TEXT)`);
  sql.exec("INSERT INTO memories(id, content, category, core, created, updated) VALUES('abcd1234','用户喜欢猫','偏好',1,1,1)");
  sql.exec(`INSERT INTO memory_pending(id, batch, ts, op, conv) VALUES('P1','B',1,'{"op":"add","content":"x"}',NULL)`);
  const db = new MemoryDB(sql);
  db.init();
  db.init(); // 重复执行没问题
  const m = db.allMemories()[0].item as MemoryItem;
  assert.equal(m.kind, "personal");
  assert.equal(m.expires, null);
  assert.equal(m.stale, false);
  assert.equal(m.hits, 0);
  assert.equal(db.pending()[0].kind, "memory");
  assert.ok(sql.exec("SELECT name FROM sqlite_master WHERE type='index' AND name='memories_source'").toArray().length === 1);
  assert.ok(consolidateSystem.length > 0);
});

test("页面修改建议按标题或别名找到已有的实体页", async () => {
  const h = harness();
  const note = await savePage(h, "客户/hdjx.md", "---\ntype: 组织\naliases: [华东机械有限公司]\n---\n\n# 华东机械\n\n## 联系人\n\n- 王总\n");
  const pv = h.svc.previewPage({ page: "华东机械有限公司", anchor: "联系人", action: "append", text: "- 李经理", newPage: { type: "组织", title: "华东机械有限公司" } });
  assert.equal(pv.noteId, note.id);
  assert.equal(h.svc.previewPage({ page: "华东机械", anchor: "", action: "append", text: "- x" }).noteId, note.id);
});

test("解析提取输出：语音识别纠错（两边都有字、不一样，错误写法不超过 20 个字，同一个错误写法只留一条）", () => {
  const out = parseExtraction(JSON.stringify({ operations: [], pages: [], speech: [
    { wrong: "安德瓦", right: "Ardelva" }, { wrong: " 张伟 ", right: "章玮" }, { wrong: "安德瓦", right: "Ardelva2" },
    { wrong: "一样", right: "一样" }, { wrong: "", right: "x" }, { wrong: "这是一整句话被改写了而不是识别错了的那种很长很长的内容", right: "短" },
  ] }), "UTC");
  assert.deepEqual(out?.speech, [{ wrong: "安德瓦", right: "Ardelva" }, { wrong: "张伟", right: "章玮" }]);
});

test("提炼后等待向量期间原文被改写，旧事实不能入库，重试后工具返回最新出处", async t => {
  const h = harness({ config: c => {
    c.services = [{ id: "E", name: "向量", kind: "openaiEmbedding", baseURL: "https://example.org/v1",
      model: "test", language: "", extraHeaders: "" }];
  } });
  const note = await savePage(h, "客户/华东机械.md", ORG);
  let changed = false;
  t.mock.method(EmbeddingClient.prototype, "embed", async (texts: string[]) => {
    if (!changed && texts.includes("王总负责采购")) {
      changed = true;
      await savePage(h, note.path, ORG.replace("王总", "李经理"));
    }
    return texts.map(() => Float32Array.of(1, 0));
  });
  await h.svc.deriveNote(note.id, true);
  assert.ok(changed);
  assert.ok(!knowledge(h).some(m => m.content.includes("王总")));
  assert.ok(h.svc.nextDueAt() != null);
  await h.svc.runDue();
  const tool = h.svc.tools().find(t => t.name === "memory_search")!;
  const result = await tool.run!({ query: "李经理负责采购", scope: "memories" }, { convId: "C" } as ToolContext);
  assert.match(result.text, /\[\[华东机械#联系人\]\].*李经理负责采购/);
  assert.doesNotMatch(result.text, /王总/);
});

for (const phase of ["generation","approval","commit"]) test("合并迁移建议的任一来源变化即拒绝旧内容 " + phase, async t => {
  const h = harness();
  const page = await savePage(h, "客户/华东机械.md", ORG);
  const a = (await h.svc.add("第一项 CEDAR712", "工作"))!;
  const b = (await h.svc.add("第二项 FIR859", "工作"))!;
  const edit = () => h.svc.update(a.id, "人工修改后 BIRCH460");
  h.complete = async system => {
    assert.equal(system,migrateSystem);
    if (phase === "generation") await edit();
    return JSON.stringify({keep:[],pages:[{
      page:page.path,anchor:"联系人",text:"- CEDAR712 和 FIR859",ids:[a.id,b.id,"nope"],
    }]});
  };
  await h.svc.migrate();
  assert.equal(h.svc.lastError,null);
  if (phase === "generation") assert.deepEqual(h.svc.pending(),[]);
  else {
    const pending = h.svc.pending()[0];
    assert.deepEqual(pending.page?.sourceIds,[a.id,b.id]);
    if (phase === "approval") await edit();
    else {
      const save = h.notes.saveMd.bind(h.notes);
      t.mock.method(h.notes,"saveMd",async (...args:Parameters<typeof save>)=>{
        await edit();
        return save(...args);
      });
    }
    await assert.rejects(h.svc.approve(pending.id),/迁移来源已变更/);
  }
  assert.equal(h.svc.getMemory(a.id)?.content,"人工修改后 BIRCH460");
  assert.equal(h.svc.getMemory(b.id)?.content,"第二项 FIR859");
  assert.equal(h.notes.find({id:page.id})!.content,ORG);
});
