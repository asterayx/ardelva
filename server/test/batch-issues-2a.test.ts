// Worker 2A 批量修复单元测试（#433, #437, #438, #440, #538, #541, #554-2, #574, #585, #593-1, #595-3, #598-1, #599-2, #601-5, #624-1, #630-1）
// 运行：npx tsx --test test/batch-issues-2a.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { remarkCjkAutolink } from "../web/markdown/cjkAutolink";
import { remarkWikiLinks } from "../web/markdown/wikilinks";
import { isValidYmd, parseTaskLine, stripInternalTaskTokens } from "../src/notes/todo";
import { DEFAULT_TEMPLATES, DEFAULT_TEMPLATES_EN, noteSettings } from "../src/notes/template";
import { printableMarkdown } from "../src/notes/print";
import { buildPrintJob } from "../src/notes/pdf";
import { excerptOf } from "../src/notes/pages";
import { normalizePath, parseTags } from "../src/notes/paths";
import { importReport } from "../src/notes/importReport";
import { indentList, parseListLine, toggleList } from "../src/notes/lists";
import { parseProperties, serializeProp } from "../src/notes/properties";
import { extractSubpath, parseStructure } from "../src/notes/structure";
import { NotesService } from "../src/notes/index";
import { localNoteTools, noteTools } from "../src/notes/tools";
import { fakeSql } from "./memory-helpers";

function makeNotesService(sql = fakeSql()) {
  const s = new NotesService({
    sql,
    bucket: {} as R2Bucket,
    blobPrefix: () => "u/U/notes/",
    changed: () => undefined,
    index: async () => undefined,
    unindex: () => undefined,
    timeZone: () => "Asia/Shanghai",
    conversation: () => null,
    settings: () => noteSettings({ language: "zh" }),
  });
  s.init();
  return s;
}

const renderMd = (md: string) =>
  renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkCjkAutolink, remarkWikiLinks] }, md));

test("#433 裸 URL 紧跟中文/全角标点时拆分出纯 URL，保留已编码路径与显式链接", () => {
  const a = renderMd("请访问 https://example.com/docs，然后继续。");
  assert.match(a, /<a href="https:\/\/example\.com\/docs">https:\/\/example\.com\/docs<\/a>，然后继续。/);

  const b = renderMd("（见 https://example.com/foo）");
  assert.match(b, /（见 <a href="https:\/\/example\.com\/foo">https:\/\/example\.com\/foo<\/a>）/);

  const c = renderMd("看 www.example.com/a/b；说明");
  assert.match(c, /<a href="http:\/\/www\.example\.com\/a\/b">www\.example\.com\/a\/b<\/a>；说明/);

  const d = renderMd("已编码 https://example.com/%E4%B8%AD%E6%96%87，结束");
  assert.match(d, /<a href="https:\/\/example\.com\/%E4%B8%AD%E6%96%87">https:\/\/example\.com\/%E4%B8%AD%E6%96%87<\/a>，结束/);

  const e = renderMd("括号 https://en.wikipedia.org/wiki/Foo_(bar)，见 [[参考笔记]]");
  assert.match(e, /<a href="https:\/\/en\.wikipedia\.org\/wiki\/Foo_\(bar\)">https:\/\/en\.wikipedia\.org\/wiki\/Foo_\(bar\)<\/a>，见 <a href="#note=/);

  const f = renderMd("破折号 https://example.com/x—说明……结束");
  assert.match(f, /<a href="https:\/\/example\.com\/x">https:\/\/example\.com\/x<\/a>—说明……结束/);

  // 显式写的 Markdown 链接不被拆分
  const explicit = renderMd("[说明](https://example.com/a，b)");
  assert.match(explicit, /<a href="https:\/\/example\.com\/a%EF%BC%8Cb">说明<\/a>/);

  // 模拟 remark 编码过的尾随标点也能正确截断
  const tree = {
    type: "root",
    children: [
      {
        type: "paragraph",
        children: [
          {
            type: "link",
            url: "https://example.com/%E6%96%87%E6%A1%A3%EF%BC%8C%E7%BB%93%E6%9D%9F",
            children: [{ type: "text", value: "https://example.com/文档，结束" }],
          },
        ],
      },
    ],
  };
  remarkCjkAutolink()(tree);
  const para = tree.children[0] as { children: { type: string; url?: string; value?: string; children?: { value: string }[] }[] };
  assert.equal(para.children.length, 2);
  assert.equal(para.children[0].url, "https://example.com/%E6%96%87%E6%A1%A3");
  assert.equal(para.children[0].children?.[0].value, "https://example.com/文档");
  assert.equal(para.children[1].value, "，结束");
});

test("#437 stripInternalTaskTokens 清理待办内部标记，保留正文、日期、普通标签和代码块", () => {
  const md = [
    "# 计划",
    "- [ ] 联系客户 📅 2026-12-24 @captured(2026-12-20) @context(电话) #gtd/next ^abc123",
    "- [x] 整理报价 #工作 #gtd/inbox @estimate(30m) @owner(张三) ✅ 2026-12-20 ^xyz-9",
    "普通段落 #gtd/inbox @captured(2026-12-20) ^keep",
    "```md",
    "- [ ] 示例 #gtd/inbox ^code1",
    "```",
  ].join("\n");
  assert.equal(
    stripInternalTaskTokens(md),
    [
      "# 计划",
      "- [ ] 联系客户 📅 2026-12-24",
      "- [x] 整理报价 #工作 ✅ 2026-12-20",
      "普通段落 #gtd/inbox @captured(2026-12-20) ^keep",
      "```md",
      "- [ ] 示例 #gtd/inbox ^code1",
      "```",
    ].join("\n"),
  );
});

test("#440 待办日期与重复 emoji 紧贴正文无空格时也能解析", () => {
  const t1 = parseTaskLine("- [ ] 开会📅 2026-12-24");
  assert.equal(t1?.text, "开会");
  assert.equal(t1?.due, "2026-12-24");

  const t2 = parseTaskLine("- [ ] 开会📅2026-12-24");
  assert.equal(t2?.text, "开会");
  assert.equal(t2?.due, "2026-12-24");

  const t3 = parseTaskLine("- [ ] 周报🔁every week");
  assert.equal(t3?.text, "周报");
  assert.equal(t3?.recurrence, "every week");

  const t4 = parseTaskLine("- [ ] 周报🔁every week📅2026-12-24");
  assert.equal(t4?.text, "周报");
  assert.equal(t4?.recurrence, "every week");
  assert.equal(t4?.due, "2026-12-24");
});

test("#585 isValidYmd 校验真实公历日期，parseTaskLine 拒绝非法日期并不剥离文本", () => {
  for (const ok of ["2028-02-29", "2000-02-29", "2026-12-31", "2027-04-30"]) assert.equal(isValidYmd(ok), true, ok);
  for (const bad of ["2027-02-29", "1900-02-29", "2027-04-31", "2026-13-01", "2026-00-10", "2026-01-00", "2026-2-9"]) {
    assert.equal(isValidYmd(bad), false, bad);
  }
  const invalid = parseTaskLine("- [ ] 开会 📅 2027-02-29");
  assert.equal(invalid?.due, null);
  assert.equal(invalid?.text, "开会 📅 2027-02-29");

  const leap = parseTaskLine("- [ ] 闰日复盘 📅 2028-02-29");
  assert.equal(leap?.due, "2028-02-29");
  assert.equal(leap?.text, "闰日复盘");
});

test("#438 默认中英文模板里的空待办行都带尾随空格", () => {
  for (const tpl of [...DEFAULT_TEMPLATES, ...DEFAULT_TEMPLATES_EN]) {
    assert.doesNotMatch(tpl.content, /^- \[ \]$/m, `模板「${tpl.name}」包含无尾随空格的 - [ ]`);
  }
});

test("#538 PDF 导出展开 tasks/pages 查询块，未提供 query 时展示提示说明", async () => {
  const mdWithQueries = "## 待办\n\n```tasks\nnot done\n```\n\n## 日程\n\n```calendar\n2026-12-06\n```\n";
  const fallback = await printableMarkdown(mdWithQueries, "日报.md", {
    paths: [], read: async () => null, image: async () => null, today: "2026-12-06",
  });
  assert.doesNotMatch(fallback, /```tasks/);
  assert.match(fallback, /待办查询块未展开/);
  assert.match(fallback, /日程查询块仅在应用内实时展示/);

  const notes = makeNotesService();
  await notes.saveMd({ path: "项目/官网.md", baseRev: 0, content: "---\ntype: 项目\ndate: 2026-12-05\n---\n# 官网\n\n- [ ] 上线首页 📅 2026-12-06 ⏫\n- [x] 完成设计 ✅ 2026-12-04\n" }, null);
  const reportMd = "# 周报\n\n## 未完成待办\n\n```tasks\nnot done\n```\n\n## 项目页面\n\n```pages\ntype: 项目\n```\n";
  const { job } = await buildPrintJob({
    notes,
    content: reportMd,
    path: "周报.md",
    updated: 1,
    today: "2026-12-06",
    paths: ["项目/官网.md", "周报.md"],
    read: async () => null,
    readBlob: async () => null,
  });
  const [tasksPart, pagesPart] = job.md.split("## 项目页面");
  assert.match(tasksPart, /- \[ \] 上线首页 📅 2026-12-06 ⏫ — 官网/);
  assert.doesNotMatch(tasksPart, /完成设计/);
  assert.match(pagesPart, /2026-12-05 官网（项目）/);
});

test("#554-2 excerptOf 剥离被截断的尾随 Markdown 链接", () => {
  assert.equal(excerptOf("查看[设计规范](https://example.com/lo"), "查看设计规范");
  assert.equal(excerptOf("正文 [title](h"), "正文 title");
  assert.equal(excerptOf("图片 ![图表](https://ex"), "图片 图表");
});

test("#574 & #598-1 禁止路径含方括号、导入报告不转义下划线、全角标点后识别 #标签", () => {
  assert.equal(normalizePath("文件夹[1]/笔记.md"), null);
  assert.equal(normalizePath("a]b.md"), null);
  assert.equal(normalizePath("正常_目录/qa_import.md"), "正常_目录/qa_import.md");

  const report = importReport("qa_import.md", { root: "qa_import.md", notes: ["qa_import.md"], files: [], tables: [], warnings: [], skipped: [] });
  assert.match(report, /^# 导入记录：qa_import\.md\n/);
  assert.doesNotMatch(report, /qa\\_import/);

  const tags = parseTags("标签：#重要；#紧急、#复盘！#提醒？#问题「#引用」『#书摘』【#分类】《#书名》 排除 http://x.com/#anchor 和 a:#skip");
  for (const want of ["重要", "紧急", "复盘", "提醒", "问题", "引用", "书摘", "分类", "书名"]) {
    assert.ok(tags.includes(want), `缺少标签 ${want}，实际: ${tags.join(", ")}`);
  }
  assert.ok(!tags.includes("anchor"));
  assert.ok(!tags.includes("skip"));
});

test("#593-1 裸列表标记行识别与缩进", () => {
  assert.deepEqual(parseListLine("-"), { indent: 0, kind: "bullet", bullet: "-", num: null, delim: "", task: null, markEnd: 1, contentCol: 2 });
  assert.deepEqual(parseListLine("1."), { indent: 0, kind: "ordered", bullet: "", num: 1, delim: ".", task: null, markEnd: 2, contentCol: 3 });
  assert.equal(parseListLine("-a"), null);
  assert.equal(parseListLine("---"), null);

  assert.deepEqual(indentList(["- a", "-"], 1, 1, 1), ["- a", "  -"]);
  assert.deepEqual(indentList(["-"], 0, 0, 1), ["  -"]);
  assert.deepEqual(indentList(["1. a", "2."], 1, 1, 1), ["1. a", "   1."]);
  assert.deepEqual(toggleList(["-"], 0, 0, "bullet"), [""]);
});

test("#595-3 YAML 键含特殊结构字符或首尾空格时自动加引号并可无损回读", () => {
  const cases = ["qa:sp key[1]", "qasp key[1]", "a #b", "k{0}", "a,b", "-lead", " lead", "trail ", "a\tb", 'a"b', "a'b"];
  for (const key of cases) {
    const line = serializeProp({ key, type: "text", value: "v" });
    assert.ok(line.startsWith('"'), `${key} 应加引号，实际: ${line}`);
    const parsed = parseProperties(line);
    assert.ok(parsed && parsed.length === 1, `${line} 应可解析`);
    assert.equal(parsed[0].key, key.trim());
    assert.equal(parsed[0].value, "v");
  }
  assert.equal(serializeProp({ key: "my key", type: "text", value: "x" }), "my key: x");
});

test("#599-2 structure.ts 支持 CRLF 与带尾随空格的 frontmatter 分隔线", () => {
  const md = "---   \r\ntitle: 测试\r\n--- \t\r\n# 第一节\r\n\r\n正文段落 ^b1\r\n\r\n## 第二节\r\n";
  const st = parseStructure(md);
  assert.deepEqual(st.headings.map((h) => ({ level: h.level, text: h.text, line: h.line })), [
    { level: 1, text: "第一节", line: 3 },
    { level: 2, text: "第二节", line: 7 },
  ]);
  assert.equal(md.slice(st.headings[0].from, st.headings[0].to), "# 第一节");
  assert.equal(st.blocks[0]?.id, "b1");
  assert.equal(st.blocks[0]?.text, "正文段落");
  assert.equal(extractSubpath(md, undefined), "# 第一节\r\n\r\n正文段落 ^b1\r\n\r\n## 第二节\r\n");
});

test("#601-5 & #624-1 move 不写入重复快照，search 摘要剥离 frontmatter 与 Markdown 语法", async () => {
  const notes = makeNotesService();
  const created = await notes.saveMd({
    path: "草稿/方案.md",
    baseRev: 0,
    content: "---\ntype: 文档\ntags: [架构]\n---\n# 架构设计\n\n- [ ] **核心**：确认 `检索` 和 [接口规范](https://example.com) 的 $O(n)$ 方案\n\n| 字段 | 说明 |\n| --- | --- |\n| snippet | *纯文本* |\n",
  }, "Web");
  assert.equal(notes.revisions(created.note.id).length, 1);

  await notes.move({ id: created.note.id }, "项目/方案.md", "Web");
  assert.equal(notes.revisions(created.note.id).length, 1, "内容哈希未变时移动不应插入重复快照");

  const hits = notes.search("接口规范", 10);
  assert.equal(hits.length, 1);
  const snip = hits[0].snippet;
  assert.ok(snip.includes("接口规范"));
  assert.doesNotMatch(snip, /---|type:|# |- \[ \]|\[接口规范\]\(|\*\*|`|O\(n\)\$|\|/);
});

test("#630-1 & #541 needMarkdown 解析双链/无后缀/短名与同名消歧提示，localNoteTools 包含只读本机工具", async () => {
  const notes = makeNotesService();
  await notes.saveMd({ path: "项目/唯一方案.md", baseRev: 0, content: "# 唯一方案\n" }, null);
  await notes.saveMd({ path: "工作/周报.md", baseRev: 0, content: "# 工作周报\n" }, null);
  await notes.saveMd({ path: "个人/周报.md", baseRev: 0, content: "# 个人周报\n" }, null);

  const serverTools = noteTools(notes);
  const byName = Object.fromEntries(serverTools.map((t) => [t.name, t]));
  const ctx = { convId: "c1" } as Parameters<NonNullable<(typeof serverTools)[number]["run"]>>[1];

  // 无后缀、[[...]]、唯一短名都能定位
  await byName.note_append.run!({ path: "项目/唯一方案", content: "第一行" }, ctx);
  await byName.note_append.run!({ path: "[[唯一方案]]", content: "第二行" }, ctx);
  assert.match(notes.read({ path: "项目/唯一方案.md" }).content, /第一行\n\n第二行/);

  // 同名多篇时报错列出全部候选路径
  await assert.rejects(
    () => byName.note_append.run!({ path: "周报", content: "冲突" }, ctx),
    (e: Error) => e.message.includes("工作/周报.md") && e.message.includes("个人/周报.md"),
  );

  // #541 localNoteTools 暴露只读客户端工具 note_list / note_search / note_read + 写入工具
  const local = localNoteTools(serverTools);
  const localByName = Object.fromEntries(local.map((t) => [t.name, t]));
  assert.deepEqual(Object.keys(localByName).sort(), ["note_append", "note_create", "note_list", "note_read", "note_search"]);
  for (const ro of ["note_list", "note_search", "note_read"]) {
    assert.equal(localByName[ro].where, "client");
    assert.equal(localByName[ro].sideEffect, false);
    assert.deepEqual(localByName[ro].schema, byName[ro].schema);
  }
  for (const rw of ["note_create", "note_append"]) {
    assert.equal(localByName[rw].where, "client");
    assert.equal(localByName[rw].sideEffect, true);
    assert.equal(localByName[rw].reversible, true);
  }
});

test("#630: a missing qualified path must never redirect an edit or deletion to another folder", async () => {
  const notes = makeNotesService();
  const {note} = await notes.saveMd({path:"个人/周报.md", content:"私有", baseRev:0}, null);
  const tools = noteTools(notes);
  for (const name of ["note_append", "note_edit", "note_delete", "note_read"]) {
    const tool = tools.find(t => t.name === name)!;
    for (const path of ["工作/周报.md", "工作/周报", "工作\\周报.md", "[[工作/周报]]"]) {
      await assert.rejects(async () => tool.run!({path, content:"误写"}, {} as any), /没有找到笔记/);
    }
  }
  assert.equal(notes.read({id:note.id}).content, "私有");
});

test("#574: existing bracket paths remain editable, new names and move targets stay restricted", async () => {
  const sql = fakeSql(), notes = makeNotesService(sql);
  const {note} = await notes.saveMd({path:"test.md", content:"v1", baseRev:0}, null);
  const path = "[QA-TEST]/test.md";
  sql.exec("UPDATE notes SET path=?,path_key=? WHERE id=?", path,path.toLowerCase(),note.id);
  const saved = await notes.saveMd({id:note.id, path, content:"v2", baseRev:note.rev}, null);
  assert.equal(saved.note.id,note.id);
  assert.equal(notes.read({path}).content,"v2");
  const iconed = notes.setFolderIcon("[QA-TEST]", "📁", null);
  assert.equal(iconed.icon, "📁");
  assert.throws(() => notes.mkdir("[new]",null), /路径不合法/);
  await assert.rejects(notes.saveMd({path:"[new]/test.md", content:"", baseRev:0},null), /路径不合法/);
  await assert.rejects(notes.move({id:note.id},"[new]/test.md",null), /路径不合法/);
  await notes.move({from:path},"ok/test.md",null);
  assert.equal(notes.read({path:"ok/test.md"}).content,"v2");
});
