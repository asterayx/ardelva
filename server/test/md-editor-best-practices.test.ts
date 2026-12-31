// Markdown 编辑器 P0 / P1 / P2 改进全量单元测试：
// - P0-A/B: 图片尺寸语法与拖拽写回、选中文字粘贴 URL、标题与嵌套列表折叠、中英混排字数统计、结构化块/列表子树移动
// - P1-A: 表格多行 <br>、列重排、TSV 多格粘贴自动扩展、容错 Frontmatter 无损保留注释与嵌套 YAML
// - P1-B: 纯 TS ZIP 打包、Markdown → Word (.docx) 导出、Markdown + 附件 .zip 打包与链接改写
// - P2: 文内 AI 逐块（Hunk）差异计算、单块接受与防错位校验
import { test } from "node:test";
import assert from "node:assert/strict";
import { EditorState, Text } from "@codemirror/state";
import { history, undo } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { foldable } from "@codemirror/language";
import type { EditorView } from "@codemirror/view";
import {
  commitMentionLinkInView,
  computeBlockMove,
  countDocumentStats,
  formatUrlPaste,
  markdownFoldParserExtension,
  markdownFoldRange,
  markdownFoldingExtension,
  parseImageSpec,
  updateImageWidthMarkdown,
  type SaveOutcome,
} from "../web/ui/notes/editorEnhancements";
import {
  cellToEditorText,
  moveCol,
  newTable,
  parseTable,
  parseTsvGrid,
  parseTsvGridResult,
  pasteTabularGrid,
  setCellMultiline,
  tableMarkdown,
  tryPasteTabularGrid,
} from "../src/notes/table";
import {
  parseFrontmatterEntries,
  parseProperties,
  setFrontmatterEntries,
} from "../src/notes/properties";
import { buildMarkdownZip, buildZip, markdownToDocx } from "../src/notes/export";
import { readZip } from "../src/attach/zip";
import {
  acceptAiHunkInView,
  applySingleAiHunk,
  computeDiffHunks,
  inlineAiDiffExtension,
  setInlineAiDiff,
} from "../web/ui/notes/InlineAiDiff";
import { TAB_CLIENT, nextPresenceEpoch } from "../web/lib/notes";

test("P0-B: 图片尺寸语法解析与拖拽调宽写回", () => {
  assert.deepEqual(parseImageSpec("400"), { alt: "", width: 400, height: null });
  assert.deepEqual(parseImageSpec("400x300"), { alt: "", width: 400, height: 300 });
  assert.deepEqual(parseImageSpec("系统架构图|480"), { alt: "系统架构图", width: 480, height: null });
  assert.deepEqual(parseImageSpec("系统架构图|480x320"), { alt: "系统架构图", width: 480, height: 320 });
  assert.deepEqual(parseImageSpec("仅说明文字"), { alt: "仅说明文字", width: null, height: null });

  assert.equal(updateImageWidthMarkdown("![[arch.png]]", 420), "![[arch.png|420]]");
  assert.equal(updateImageWidthMarkdown("![[arch.png|300]]", 520), "![[arch.png|520]]");
  assert.equal(updateImageWidthMarkdown("![[arch.png|架构图|300]]", 520), "![[arch.png|架构图|520]]");
  assert.equal(updateImageWidthMarkdown("![示意图](https://example.com/a.png)", 360), "![示意图|360](https://example.com/a.png)");
  assert.equal(updateImageWidthMarkdown("![](https://example.com/a.png)", 360), "![360](https://example.com/a.png)");
});

test("P0-B: 选中文字粘贴 URL 自动变成 Markdown 链接", () => {
  const r1 = formatUrlPaste("参考文档", "https://example.com/docs");
  assert.deepEqual(r1, { insert: "[参考文档](https://example.com/docs)", anchorOffset: 1, headOffset: 5 });

  // 保留首尾空白
  const r2 = formatUrlPaste("  Ardelva  ", "https://ardelva.com");
  assert.equal(r2?.insert, "  [Ardelva](https://ardelva.com)  ");

  // 选区本身已是链接时更新目标地址
  const r3 = formatUrlPaste("[旧标题](https://old.example.com)", "https://new.example.com");
  assert.equal(r3?.insert, "[旧标题](https://new.example.com)");

  // 非法 URL、多行选区、选区本身是 URL 不触发
  assert.equal(formatUrlPaste("文字", "not a url"), null);
  assert.equal(formatUrlPaste("第一行\n第二行", "https://example.com"), null);
  assert.equal(formatUrlPaste("https://a.com", "https://b.com"), null);
});

test("P0-B: 标题与嵌套列表折叠范围计算（跳过代码块内 #）", () => {
  const doc = Text.of([
    "# 第一章",
    "正文一行",
    "```bash",
    "# 这是代码块里的注释，不算标题",
    "echo hi",
    "```",
    "## 子节",
    "- 父项",
    "  - 子项 A",
    "    - 孙项",
    "  - 子项 B",
    "- 兄弟项",
    "# 第二章",
    "尾段",
  ]);

  // H1 折叠到第 12 行（第二章之前）
  const h1Fold = markdownFoldRange(doc, 1);
  assert.deepEqual(h1Fold, { from: doc.line(1).to, to: doc.line(12).to });

  // 代码块内的 # 不折叠
  assert.equal(markdownFoldRange(doc, 4), null);

  // H2 折叠到第 12 行
  const h2Fold = markdownFoldRange(doc, 7);
  assert.deepEqual(h2Fold, { from: doc.line(7).to, to: doc.line(12).to });

  // 嵌套列表父项（第 8 行）折叠到第 11 行（包含孙项与子项 B，不含第 12 行兄弟项）
  const listFold = markdownFoldRange(doc, 8);
  assert.deepEqual(listFold, { from: doc.line(8).to, to: doc.line(11).to });

  // 无子项的列表项不折叠
  assert.equal(markdownFoldRange(doc, 12), null);
});

test("P0-B: 编辑器折叠排除多行普通段落、单层列表延续行、链接引用与可折叠提示框", () => {
  const lines = [
    "# 规模之外：重构增长",
    "过去几个月，我花了相当多的时间自己动手。",
    "由此再看企业的组织方式，很多惯性需要重新审视。",
    "",
    "- 单层列表第一行",
    "紧挨着的延续行",
    "- 父列表",
    "  - 子列表",
    "",
    "> [!note]- 可折叠提示框",
    "> 提示内容",
    "",
    "> [!tip]+ 默认展开的提示框",
    "> 提示内容",
    "",
    "> 普通引用第一行",
    "> 普通引用第二行",
    "",
    "```ts",
    "const x = 1;",
    "```",
    "",
    "[ref]:",
    "  https://example.com",
  ];
  const state = EditorState.create({
    doc: lines.join("\n"),
    extensions: [
      markdown({ base: markdownLanguage, extensions: [markdownFoldParserExtension] }),
      markdownFoldingExtension(),
    ],
  });
  const foldAt = (lineNum: number) => {
    const l = state.doc.line(lineNum);
    return foldable(state, l.from, l.to);
  };

  // 标题、嵌套列表、普通多行引用、围栏代码块可折叠
  assert.ok(foldAt(1), "H1 标题应可折叠");
  assert.ok(foldAt(7), "嵌套列表父项应可折叠");
  assert.ok(foldAt(16), "普通多行引用应可折叠");
  assert.ok(foldAt(19), "围栏代码块应可折叠");

  // 连续两行无空行的普通段落、单层列表延续行、自带折叠按钮的提示框、链接引用不出现折叠开关
  assert.equal(foldAt(2), null, "无空行隔开的连续普通段落不应折叠");
  assert.equal(foldAt(5), null, "无子项的单层列表延续行不应折叠");
  assert.equal(foldAt(10), null, "> [!note]- 提示框不应重复出现左侧折叠开关");
  assert.equal(foldAt(13), null, "> [!tip]+ 提示框不应重复出现左侧折叠开关");
  assert.equal(foldAt(23), null, "多行链接引用不应折叠");
});

test("P0-B: 中英混排字数与阅读时长统计（自动剥离 Frontmatter）", () => {
  const md = "---\ntitle: 测试\ntags: [a, b]\n---\n\n你好 world，这是 Ardelva 编辑器！";
  const stats = countDocumentStats(md);
  // 中文 11 字（你好这是编辑器）? 实际：你 好 这 是 编 辑 器 = 7 个汉字 + 2 个英文词 (world, Ardelva) = 9
  assert.equal(stats.words, 9);
  assert.equal(stats.readingMin, 1);
  assert.equal(countDocumentStats("").words, 0);
  assert.equal(countDocumentStats("").readingMin, 0);
});

test("P0-B: 结构化块与嵌套列表子树上移 / 下移（Alt+↑ / Alt+↓）", () => {
  const lines = [
    "1. 第一项",
    "  - 子项 1a",
    "2. 第二项",
    "  - 子项 2a",
    "  - 子项 2b",
  ];
  // 将第二项连同子项上移，自动跨过第一项及其子项，并重新编号
  const up = computeBlockMove(lines, 2, 2, -1);
  assert.ok(up);
  assert.deepEqual(up.lines, [
    "1. 第二项",
    "  - 子项 2a",
    "  - 子项 2b",
    "2. 第一项",
    "  - 子项 1a",
  ]);
  assert.equal(up.fromLine, 0);
  assert.equal(up.toLine, 2);

  // 代码块整块下移
  const codeLines = ["```ts", "const x = 1;", "```", "下方段落"];
  const down = computeBlockMove(codeLines, 1, 1, 1);
  assert.ok(down);
  assert.deepEqual(down.lines, ["下方段落", "```ts", "const x = 1;", "```"]);
});

test("P1-A: 表格多行 <br>、列重排与 TSV 多格粘贴自动扩展", () => {
  let t = parseTable(newTable(2, 1));
  t = setCellMultiline(t, 1, 0, "第一行\n第二行");
  assert.equal(t.rows[1][0], "第一行<br>第二行");
  assert.equal(cellToEditorText(t.rows[1][0]), "第一行\n第二行");

  t.aligns[0] = "right";
  t = moveCol(t, 0, 1);
  assert.deepEqual(t.aligns, [null, "right"]);
  assert.equal(t.rows[1][1], "第一行<br>第二行");

  const grid = parseTsvGrid("A1\tB1\tC1\nA2\tB2\tC2");
  assert.deepEqual(grid, [["A1", "B1", "C1"], ["A2", "B2", "C2"]]);
  const pasted = pasteTabularGrid(t, 1, 1, grid!);
  assert.equal(pasted.aligns.length, 4);
  assert.equal(pasted.rows.length, 3);
  assert.equal(pasted.rows[1][1], "A1");
  assert.equal(pasted.rows[2][3], "C2");
  assert.ok(tableMarkdown(pasted).includes("| A1 | B1 | C1 |"));
});

test("P1-A: 容错 Frontmatter 保留注释、多行标量与嵌套对象，同时支持编辑标准字段", () => {
  const fm = [
    "# 顶部注释",
    "title: 项目计划",
    "tags: [work, q1]",
    "summary: |",
    "  第一行摘要",
    "  第二行摘要",
    "meta:",
    "  owner: Alice",
    "  priority: high",
    "done: false",
  ].join("\n");

  // 严格解析仍返回 null（保持与 Swift / 既有 fixture 契约一致）
  assert.equal(parseProperties(fm), null);

  // 容错解析提取标准字段并原位保留注释与复杂 YAML
  const entries = parseFrontmatterEntries(fm);
  const props = entries.filter((e) => e.kind === "prop").map((e) => e.prop);
  assert.deepEqual(props.map((p) => p.key), ["title", "tags", "done"]);

  // 修改 done 为 true 后写回，注释、summary 多行块、meta 嵌套块无损保留
  const updated = entries.map((e) =>
    e.kind === "prop" && e.prop.key === "done"
      ? { kind: "prop" as const, prop: { key: "done", type: "checkbox" as const, value: true } }
      : e,
  );
  const out = setFrontmatterEntries(`---\n${fm}\n---\n\n正文内容`, updated);
  assert.ok(out.includes("# 顶部注释"));
  assert.ok(out.includes("summary: |\n  第一行摘要\n  第二行摘要"));
  assert.ok(out.includes("meta:\n  owner: Alice\n  priority: high"));
  assert.ok(out.includes("done: true"));
  assert.ok(out.endsWith("\n正文内容"));
});

test("P1-B: ZIP 打包、Markdown → Word (.docx) 与 Markdown + 附件 .zip 导出", async () => {
  const rawZip = buildZip([
    { name: "hello.txt", data: new TextEncoder().encode("你好 Ardelva") },
    { name: "dir/sub.txt", data: new TextEncoder().encode("sub") },
  ]);
  const reader = readZip(rawZip);
  assert.deepEqual(reader.names().sort(), ["dir/sub.txt", "hello.txt"]);
  assert.equal(await reader.text("hello.txt"), "你好 Ardelva");

  const md = [
    "---",
    "title: 架构评审",
    "---",
    "",
    "# 架构评审",
    "",
    "正文含 **加粗**、*斜体*、`代码`、==高亮== 与 [[关联笔记|别名]]。",
    "",
    "- [x] 已完成任务",
    "- [ ] 待办任务",
    "",
    "| 模块 | 状态 |",
    "| :--- | ---: |",
    "| 编辑器 | 优秀 |",
    "",
    "> 提示引用",
    "",
    "```ts",
    "export const ok = true;",
    "```",
  ].join("\n");
  const docx = markdownToDocx(md, "架构评审");
  const docxZip = readZip(docx);
  assert.ok(docxZip.has("[Content_Types].xml"));
  assert.ok(docxZip.has("_rels/.rels"));
  assert.ok(docxZip.has("word/styles.xml"));
  const docXml = await docxZip.text("word/document.xml");
  assert.ok(docXml && docXml.includes("架构评审"));
  assert.ok(docXml.includes("<w:tbl>"));
  assert.ok(docXml.includes("export const ok = true;"));
  assert.ok(docXml.includes("☑ "));
  assert.ok(docXml.includes("☐ "));

  const mdWithImg = "# 图文\n\n![[photo.png|400]]\n\n[[report.pdf|年度报告]]";
  const bundle = buildMarkdownZip(mdWithImg, "工作/图文.md", [
    { originalTargets: ["photo.png"], assetName: "photo.png", data: new Uint8Array([1, 2, 3]) },
    { originalTargets: ["report.pdf"], assetName: "report.pdf", data: new Uint8Array([4, 5, 6]) },
  ]);
  const bundleZip = readZip(bundle);
  assert.deepEqual(bundleZip.names().sort(), ["assets/photo.png", "assets/report.pdf", "图文.md"]);
  const exportedMd = await bundleZip.text("图文.md");
  assert.ok(exportedMd?.includes("![400](assets/photo.png)"));
  assert.ok(exportedMd?.includes("[年度报告](assets/report.pdf)"));
});

test("P2: 文内 AI 逐块（Hunk）差异计算、单块接受与过期防误改", () => {
  const before = ["第一段", "旧内容 A", "中间保留", "旧内容 B", "尾段"].join("\n");
  const after = ["第一段", "新内容 A1", "新内容 A2", "中间保留", "新内容 B", "尾段"].join("\n");
  const hunks = computeDiffHunks(before, after);
  assert.equal(hunks.length, 2);
  assert.deepEqual(hunks[0].oldLines, ["旧内容 A"]);
  assert.deepEqual(hunks[0].newLines, ["新内容 A1", "新内容 A2"]);
  assert.deepEqual(hunks[1].oldLines, ["旧内容 B"]);
  assert.deepEqual(hunks[1].newLines, ["新内容 B"]);

  // 只接受第一块，第二块原文不变
  const afterFirst = applySingleAiHunk(before, hunks[0]);
  assert.equal(afterFirst, ["第一段", "新内容 A1", "新内容 A2", "中间保留", "旧内容 B", "尾段"].join("\n"));

  // 文档已被外部改动时拒绝误覆盖
  const drifted = before.replace("旧内容 A", "用户手改 A");
  assert.equal(applySingleAiHunk(drifted, hunks[0]), null);
});

// MARK: PR #513 Review 回归测试（P0 × 3 + P1 + P2）

import { NotesService } from "../src/notes/index";
import {
  buildDisambiguatedWikiLink,
  findUnlinkedMentionsInMarkdown,
  parseLinks,
  resolveLink,
  resolveValidatedMention,
} from "../src/notes/paths";
import { Spaces } from "../src/org/spaces";
import { fakeSql } from "./memory-helpers";

function makeNotesFixture() {
  const blobs = new Map<string, { data: Uint8Array; type: string; arrayBufferCalls: number }>();
  const bucket = {
    put: async (k: string, v: ArrayBuffer | Uint8Array, o?: { httpMetadata?: { contentType?: string } }) => {
      const data = v instanceof Uint8Array ? v.slice() : new Uint8Array(v.slice(0));
      blobs.set(k, { data, type: o?.httpMetadata?.contentType ?? "application/octet-stream", arrayBufferCalls: 0 });
    },
    get: async (k: string) => {
      const entry = blobs.get(k);
      if (!entry) return null;
      return {
        size: entry.data.byteLength,
        httpMetadata: { contentType: entry.type },
        arrayBuffer: async () => {
          entry.arrayBufferCalls++;
          return entry.data.slice().buffer;
        },
        text: async () => new TextDecoder().decode(entry.data),
      };
    },
    delete: async (k: string | string[]) => {
      for (const x of Array.isArray(k) ? k : [k]) blobs.delete(x);
    },
  } as unknown as R2Bucket;

  const s = new NotesService({
    sql: fakeSql(),
    bucket,
    blobPrefix: () => "u/U/notes/",
    changed: () => undefined,
    index: async () => undefined,
    unindex: () => undefined,
    timeZone: () => "Asia/Shanghai",
    conversation: () => null,
  });
  s.init();
  return { s, blobs };
}

test("Review P0-01: strictRev 阻止并发保存互相覆盖（即使同一 client）", async () => {
  const { s } = makeNotesFixture();
  const created = await s.saveMd({ path: "B.md", baseRev: 0, content: "Alpha", client: "tab-1" }, "web");
  assert.equal(created.note.rev, 1);

  // 自动保存先落库到 rev=2
  const edit1 = await s.saveMd({ id: created.note.id, path: "B.md", baseRev: 1, content: "Alpha EDIT", client: "tab-1" }, "web");
  assert.equal(edit1.note.rev, 2);

  // 转链接基于旧 rev=1 + strictRev:true 必须 409 拒绝，不可借 ownBase 覆盖
  await assert.rejects(
    () => s.saveMd({ id: created.note.id, path: "B.md", baseRev: 1, content: "[[Alpha]]", client: "tab-1", strictRev: true }, "web"),
    (e: any) => e?.status === 409,
  );
  assert.equal(s.read({ id: created.note.id }).content, "Alpha EDIT");

  // 反向顺序：转链接以独立 client + strictRev 先写，自动保存再写时不得静默丢失（触发三方合并或冲突副本）
  const created2 = await s.saveMd({ path: "B2.md", baseRev: 0, content: "Alpha", client: "tab-1" }, "web");
  await s.saveMd({ id: created2.note.id, path: "B2.md", baseRev: 1, content: "[[Alpha]]", client: "mention:op-1", strictRev: true }, "web");
  const edit2 = await s.saveMd({ id: created2.note.id, path: "B2.md", baseRev: 1, content: "Alpha EDIT", client: "tab-1" }, "web");
  assert.ok(edit2.conflict, "同处并发修改应产出冲突副本而非静默覆盖");
  assert.equal(s.read({ id: created2.note.id }).content, "[[Alpha]]");
});

test("Review P0-02 & P1-10: 未链接提及保留精确原文偏移，跳过双链/代码/URL，支持重复词与单字中文", async () => {
  // 1) [[Alpha]] Alpha 与 `Alpha` Alpha 精确指向后面的裸提及
  const md1 = "[[Alpha]] Alpha";
  const m1 = findUnlinkedMentionsInMarkdown(md1, ["Alpha"], 5);
  assert.equal(m1.length, 1);
  assert.equal(m1[0].from, 10);
  assert.equal(m1[0].to, 15);
  assert.equal(md1.slice(m1[0].from, m1[0].to), "Alpha");
  assert.equal(md1.slice(0, m1[0].from) + "[[Alpha]]" + md1.slice(m1[0].to), "[[Alpha]] [[Alpha]]");

  const md2 = "`Alpha` Alpha";
  const m2 = findUnlinkedMentionsInMarkdown(md2, ["Alpha"], 5);
  assert.equal(m2.length, 1);
  assert.equal(md2.slice(0, m2[0].from) + "[[Alpha]]" + md2.slice(m2[0].to), "`Alpha` [[Alpha]]");

  // 2) Alphabet Alpha 不被前缀词误跳过
  const md3 = "Alphabet Alpha";
  const m3 = findUnlinkedMentionsInMarkdown(md3, ["Alpha"], 5);
  assert.equal(m3.length, 1);
  assert.equal(m3[0].from, 9);
  assert.equal(md3.slice(m3[0].from, m3[0].to), "Alpha");

  // 3) 4 波浪号围栏里的 ~~~ 和 HTML 注释里的提及均被忽略；单字中文标题可匹配
  const { s } = makeNotesFixture();
  await s.saveMd({ path: "道.md", baseRev: 0, content: "# 道" }, "web");
  await s.saveMd({
    path: "随笔.md",
    baseRev: 0,
    content: "~~~~\n~~~\n道\n~~~~\n<!-- 道 -->\n正文提到道。\n",
  }, "web");
  const um = s.unlinkedMentions("道.md");
  assert.equal(um.items.length, 1);
  assert.equal(um.items[0].matches[0].line, 5);
  assert.equal(um.items[0].matches[0].matched, "道");
});

test("Review P0-03 & P1-11 & P1-12: ZIP 导出排除代码示例附件、读取前拦截 25MB 超限、同名附件精确区分、buildZip 拒绝 ..", async () => {
  assert.throws(() => buildZip([{ name: "../escape.txt", data: new Uint8Array([1]) }]), /Unsafe ZIP/);

  const { s, blobs } = makeNotesFixture();
  await s.saveBlob("private.pdf", new Uint8Array([1, 2, 3]), "application/pdf", "web");
  await s.saveBlob("a.png", new Uint8Array([10, 11]), "image/png", "web");
  await s.saveBlob("dir/a.png", new Uint8Array([20, 21, 22]), "image/png", "web");

  // P0-03: 仅出现在代码围栏里的 [[private.pdf]] 不得被打包或改写
  const codeOnly = await s.saveMd({
    path: "示例.md",
    baseRev: 0,
    content: "```md\n[[private.pdf]]\n```\n<!-- ![[private.pdf]] -->\n`![[private.pdf]]`\n",
  }, "web");
  const z1 = await s.exportZip({ id: codeOnly.note.id });
  const r1 = readZip(z1.data);
  assert.deepEqual(r1.names(), ["示例.md"]);
  assert.ok((await r1.text("示例.md"))?.includes("[[private.pdf]]"));

  // P1-12: 同名附件 a.png 与 dir/a.png 各自指向 assets/a.png 与 assets/a-2.png
  const sameBase = await s.saveMd({
    path: "双图.md",
    baseRev: 0,
    content: "![[a.png]] ![[dir/a.png]]",
  }, "web");
  const z2 = await s.exportZip({ id: sameBase.note.id });
  const r2 = readZip(z2.data);
  assert.deepEqual(r2.names().sort(), ["assets/a-2.png", "assets/a.png", "双图.md"]);
  const md2 = await r2.text("双图.md");
  assert.equal(md2, "![](assets/a.png) ![](assets/a-2.png)");

  // P1-11: 超限附件在调用 arrayBuffer() 前被 413 拒绝
  const huge = await s.saveBlob("huge.bin", new Uint8Array([9]), "application/octet-stream", "web");
  // 直接在 SQLite 与模拟对象中将大小设为 25,000,001 字节
  (s as any).d.sql.exec("UPDATE notes SET size = 25000001 WHERE id = ?", huge.id);
  const blobEntry = [...blobs.values()].find((v) => v.type === "application/octet-stream")!;
  const bigNote = await s.saveMd({ path: "大附件.md", baseRev: 0, content: "[[huge.bin]]" }, "web");
  await assert.rejects(
    () => s.exportZip({ id: bigNote.note.id }),
    (e: any) => e?.status === 413,
  );
  assert.equal(blobEntry.arrayBufferCalls, 0, "超限附件不得先调用 arrayBuffer() 读入内存");
});

test("Review P1-04: Frontmatter 保留行尾注释、嵌套缩进列表、全部重复键与 CRLF", () => {
  // 1) tags: alpha # keep 不得把 keep 变成标签
  const e1 = parseFrontmatterEntries("tags: alpha # keep\ntitle: 测试");
  assert.equal(e1[0].kind, "raw");
  assert.equal(e1[1].kind, "prop");

  // 2) 不同缩进列表不扁平化
  const e2 = parseFrontmatterEntries("items:\n  - a\n    - nested");
  assert.equal(e2.length, 1);
  assert.equal(e2[0].kind, "raw");

  // 3) 重复键的全部出现均保留 raw
  const e3 = parseFrontmatterEntries("title: first\ntitle: second\ndone: true");
  assert.equal(e3[0].kind, "raw");
  assert.equal(e3[1].kind, "raw");
  assert.equal(e3[2].kind, "prop");

  // 4) CRLF 保留
  const crlf = "---\r\ntitle: A\r\n---\r\n\r\nBody\r\n";
  const entries = parseFrontmatterEntries("title: A");
  const out = setFrontmatterEntries(crlf, entries);
  assert.ok(out.startsWith("---\r\ntitle: A\r\n---\r\n"));
});

test("Review P1-05 & P1-06: 引号 TSV、普通多行文本不覆盖、100x100 粘贴线性性能", () => {
  // 引号内换行保持在同一格
  const quoted = parseTsvGrid('"a\nb"\tc');
  assert.deepEqual(quoted, [["a\nb", "c"]]);
  const pasted = pasteTabularGrid(parseTable(newTable(2, 1)), 1, 0, quoted!);
  assert.equal(pasted.rows[1][0], "a<br>b");
  assert.equal(pasted.rows[1][1], "c");

  // 无制表符的普通多行文本返回 null（不跨行覆盖下一格）
  assert.equal(parseTsvGrid("第一行\n第二行"), null);

  // 100×100 粘贴在一次克隆中完成
  const bigGrid = Array.from({ length: 100 }, (_, r) => Array.from({ length: 100 }, (__, c) => `${r}-${c}`));
  const t0 = performance.now();
  const res = pasteTabularGrid(parseTable(newTable(2, 1)), 1, 0, bigGrid);
  const dt = performance.now() - t0;
  assert.equal(res.rows.length, 101);
  assert.equal(res.aligns.length, 100);
  assert.equal(res.rows[100][99], "99-99");
  assert.ok(dt < 100, `100x100 paste should be fast, got ${dt.toFixed(1)}ms`);
});

test("Review P1-08 & P2-02: Alt+方向键保留起始编号/不越过父项/不插入围栏；折叠识别 4 波浪号围栏", () => {
  // 保留 5. 起始编号
  const ord = computeBlockMove(["5. A", "6. B"], 0, 0, 1);
  assert.deepEqual(ord?.lines, ["5. B", "6. A"]);

  // 首个子项不能上移越过父项
  assert.equal(computeBlockMove(["- Parent", "  - Child1", "  - Child2"], 1, 1, -1), null);

  // 列表项下移越过完整 ~~~ 围栏块，不会塞进围栏里
  const fenceMove = computeBlockMove(["- A", "~~~", "x", "~~~"], 0, 0, 1);
  assert.deepEqual(fenceMove?.lines, ["~~~", "x", "~~~", "- A"]);

  // 4 波浪号围栏内出现 ~~~ 后，# fake 仍处于围栏中不可折叠
  const doc = Text.of(["# Real", "~~~~", "~~~", "# fake", "body", "~~~~", "end"]);
  assert.equal(markdownFoldRange(doc, 4), null);
  assert.deepEqual(markdownFoldRange(doc, 1), { from: doc.line(1).to, to: doc.line(7).to });
});

test("Review P1-14: Spaces 第 201 个活跃文档不丢心跳，旧代次 leave 不删除新心跳", () => {
  const db = fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('u1','甲','active'),('u2','乙','active')");
  const spaces = new Spaces(db, () => {}, true);
  db.exec("INSERT INTO spaces VALUES('space','研发','u1',0,1)");
  db.exec("INSERT INTO space_grants VALUES('space','u:u2','editor')");
  const call = (actor: string, op: string, id: string, body: Record<string, unknown> = {}) =>
    spaces.run(actor, "POST", ["spaces", "space", op, id], body, false) as any;

  const docIds: string[] = [];
  for (let i = 0; i < 201; i++) {
    const docId = call("u1", "create", "", { kind: "note", title: `D${i}`, text: "x" }).id as string;
    docIds.push(docId);
    call("u1", "presence", docId, { client: "c1", editing: true, epoch: 1 });
  }
  const doc201 = docIds[200];
  const seen = call("u2", "presence", doc201, { client: "c2", editing: false, epoch: 1 });
  assert.equal(seen.others.length, 1);
  assert.equal(seen.others[0].actor, "u1");

  // u1 发送新心跳 epoch=2，随后乱序到达旧 leave epoch=1：不得删除 u1
  call("u1", "presence", doc201, { client: "c1", editing: true, epoch: 2 });
  call("u1", "presence", doc201, { client: "c1", leave: true, epoch: 1 });
  const afterStaleLeave = call("u2", "presence", doc201, { client: "c2", editing: false, epoch: 2 });
  assert.equal(afterStaleLeave.others.length, 1);
  assert.equal(afterStaleLeave.others[0].actor, "u1");
});

test("Review P2-01 & P2-03 & P2-04: 空文档 Hunk、反链精确行号、DOCX 嵌套样式与不规则表格", async () => {
  // P2-01: 空文档 "" -> "\nX"
  const emptyHunks = computeDiffHunks("", "\nX");
  assert.equal(emptyHunks.length, 1);
  assert.equal(applySingleAiHunk("", emptyHunks[0]), "\nX");

  // P2-03: 前 5 行普通 Alpha，第 6 行 [[Alpha]]，只返回第 6 行（0-based = 5）
  const { s } = makeNotesFixture();
  await s.saveMd({ path: "Alpha.md", baseRev: 0, content: "# Alpha" }, "web");
  await s.saveMd({ path: "Src.md", baseRev: 0, content: "Alpha\nAlpha\nAlpha\nAlpha\nAlpha\n见 [[Alpha]]" }, "web");
  const bl = s.backlinks("Alpha.md");
  assert.equal(bl.length, 1);
  assert.deepEqual(bl[0].matches.map((m) => m.line), [5]);

  // P2-04: DOCX 嵌套 **bold *inner*** 无残留星号；不规则表格保留第 3 格 D
  const docx = markdownToDocx("**bold *inner***\n\n| A | B |\n|---|---|\n| 1 | 2 | D |", "");
  const xml = await readZip(docx).text("word/document.xml");
  assert.ok(xml);
  assert.ok(!xml.includes("*"), `nested formatting should not leave stray asterisks: ${xml}`);
  assert.ok(xml.includes(">bold </w:t>"));
  assert.ok(xml.includes(">inner</w:t>"));
  assert.ok(xml.includes("<w:b/><w:i/>"));
  assert.ok(xml.includes(">D</w:t>"), "irregular 3rd cell D must be preserved");
});

// MARK: PR #513 Round-2 复审回归测试

function makeHeadlessEditor(initialDoc: string, extraExtensions: any[] = []) {
  let state = EditorState.create({ doc: initialDoc, extensions: [history(), ...extraExtensions] });
  const view = {
    get state() { return state; },
    dispatch(spec: any) {
      state = state.update(spec).state;
    },
  } as unknown as EditorView;
  return { view, getText: () => state.doc.toString() };
}

test("R2 P0-01: 已打开来源编辑器遭遇远端冲突时不得返回 applied，正常保存返回 applied", async () => {
  const { s } = makeNotesFixture();
  const created = await s.saveMd({ path: "B.md", baseRev: 0, content: "Alpha", client: "tab-open" }, "web");
  assert.equal(created.note.rev, 1);

  // 远端另一个客户端先把 Alpha 改成 Alpha EDIT（rev=2）
  await s.saveMd({ id: created.note.id, path: "B.md", baseRev: 1, content: "Alpha EDIT", client: "tab-remote" }, "web");

  // 已打开的旧文档（仍停在 rev=1, "Alpha"）执行转链接
  let localRev = 1;
  const ed = makeHeadlessEditor("Alpha");
  const saveConflict = async (): Promise<SaveOutcome> => {
    const r = await s.saveMd({
      id: created.note.id,
      path: "B.md",
      baseRev: localRev,
      content: ed.getText(),
      client: "tab-open",
    }, "web");
    localRev = Math.max(localRev, r.note.rev);
    if (r.conflict) {
      // 模拟 NoteEditor.save() 冲突分支：将服务端正文写回编辑器
      const serverBody = r.content ?? "";
      ed.view.dispatch({ changes: { from: 0, to: ed.getText().length, insert: serverBody } });
      return { status: "conflict", rev: localRev, content: serverBody, conflictPath: r.conflict.path };
    }
    return { status: "saved", rev: localRev, content: r.content ?? ed.getText() };
  };

  const outcome = await commitMentionLinkInView(ed.view, () => true, () => localRev, saveConflict, 0, 5, "Alpha", "[[Alpha]]");
  assert.equal(outcome, "conflict", "冲突时绝不能误报 applied");
  assert.equal(ed.getText(), "Alpha EDIT");
  assert.equal(s.read({ id: created.note.id }).content, "Alpha EDIT");

  // 阳性对照：无冲突时正常落库并返回 applied
  const c2 = await s.saveMd({ path: "C.md", baseRev: 0, content: "old Alpha EDIT", client: "tab-open" }, "web");
  let rev2 = c2.note.rev;
  const ed2 = makeHeadlessEditor("old Alpha EDIT");
  const saveOk = async (): Promise<SaveOutcome> => {
    const r = await s.saveMd({ id: c2.note.id, path: "C.md", baseRev: rev2, content: ed2.getText(), client: "tab-open" }, "web");
    rev2 = Math.max(rev2, r.note.rev);
    return { status: "saved", rev: rev2, content: r.content ?? ed2.getText() };
  };
  const okOutcome = await commitMentionLinkInView(ed2.view, () => true, () => rev2, saveOk, 4, 9, "Alpha", "[[Alpha]]");
  assert.equal(okOutcome, "applied");
  assert.equal(s.read({ id: c2.note.id }).content, "old [[Alpha]] EDIT");
});

test("R2 P0-02 & P1-10: 提及防漂移、同名目标消歧、缩进代码/引用围栏/括号URL/注释屏蔽与有界片段", () => {
  // 1) 行首插入 new Alpha and 后，旧命中（old Alpha）不得误改前面的 new Alpha
  const orig = "old Alpha";
  const [hit] = findUnlinkedMentionsInMarkdown(orig, ["Alpha"], 5);
  assert.ok(hit);
  const drifted = "new Alpha and old Alpha";
  const resolved = resolveValidatedMention(drifted, hit, false);
  assert.ok(resolved, "应能结合前后上下文唯一定位回原词 old Alpha");
  assert.equal(drifted.slice(0, resolved.from) + "[[Alpha]]" + drifted.slice(resolved.to), "new Alpha and old [[Alpha]]");

  // 2) 存在两处相同上下文（old Alpha and old Alpha）时拒绝猜测，要求重扫
  assert.equal(resolveValidatedMention("old Alpha and old Alpha", hit, false), null);

  // 3) 行尾追加 EDIT（old Alpha EDIT）仍保持唯一且上下文匹配
  const appended = "old Alpha EDIT";
  const resolvedAppend = resolveValidatedMention(appended, hit, false);
  assert.ok(resolvedAppend);
  assert.equal(appended.slice(0, resolvedAppend.from) + "[[Alpha]]" + appended.slice(resolvedAppend.to), "old [[Alpha]] EDIT");

  // 4) 同名目标消歧：dir2/B.md 引用 dir1/Alpha.md（同目录已有 dir2/Alpha.md）必须写完整路径
  const allMd = [
    { id: "n1", path: "dir1/Alpha.md" },
    { id: "n2", path: "dir2/Alpha.md" },
    { id: "nb", path: "dir2/B.md" },
  ];
  const link = buildDisambiguatedWikiLink(allMd[0], "dir2/B.md", "Alpha", allMd);
  assert.equal(link, "[[dir1/Alpha|Alpha]]");
  assert.equal(resolveLink("dir1/Alpha", allMd.map((n) => n.path), "dir2/B.md"), "dir1/Alpha.md");

  // 5) 缩进代码、引用块围栏、Obsidian %% 注释与含括号 URL 全部屏蔽
  const tricky = [
    "    Alpha",
    "",
    "> ~~~",
    "> Alpha",
    "> ~~~",
    "%% Alpha %%",
    "https://example.org/a(Alpha)",
    "正文 Alpha 结束",
  ].join("\n");
  const hits = findUnlinkedMentionsInMarkdown(tricky, ["Alpha"], 10);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].line, 7);
  assert.equal(tricky.slice(hits[0].from, hits[0].to), "Alpha");

  // 6) P1-10: 超长行片段有界截断（不再返回 100,006 字符）
  const longLine = "Alpha " + "x".repeat(100_000);
  const longHits = findUnlinkedMentionsInMarkdown(longLine, ["Alpha"], 3);
  assert.equal(longHits.length, 1);
  assert.ok(longHits[0].text.length <= 200, `snippet should be bounded, got ${longHits[0].text.length}`);
  assert.equal(longLine.slice(longHits[0].from, longHits[0].to), "Alpha");
});

test("R2 P0-03 & P1-11 & CI: 无效位置附件不得读取/打包/改写；缺失附件上报 missing；YAML #标签与 frontmatter 双链兼容", async () => {
  // CI-1: tags: 日记 #生活 保持解析，tags: alpha # keep 仍降级为 raw
  assert.deepEqual(
    parseProperties("tags: 日记 #生活")?.map(({ key, type, value }) => ({ key, type, value })),
    [{ key: "tags", type: "list", value: ["日记", "生活"] }],
  );
  assert.equal(parseProperties("tags: alpha # keep"), null);

  // CI-3: parseLinks 默认仍保留 frontmatter 中的 [[参会人]]（兼容会议笔记反向链接）
  const fmLinks = parseLinks('---\nattendees: ["[[张三]]"]\n---\n正文');
  assert.ok(fmLinks.some((l) => l.target === "张三"));

  const { s, blobs } = makeNotesFixture();
  await s.saveBlob("private.pdf", new Uint8Array([1, 2, 3, 4]), "application/pdf", "web");
  const privBlob = [...blobs.values()][0];

  const cases: { name: string; content: string }[] = [
    { name: "indented.md", content: "    [[private.pdf]]\n" },
    { name: "quote-fence.md", content: "> ~~~\n> [[private.pdf]]\n> ~~~\n" },
    { name: "obsidian-comment.md", content: "%% [[private.pdf]] %%\n" },
    { name: "yaml-trailing-spaces.md", content: "---  \nref: [[private.pdf]]\n---  \n正文无附件\n" },
  ];

  for (const c of cases) {
    const saved = await s.saveMd({ path: c.name, baseRev: 0, content: c.content }, "web");
    const z = await s.exportZip({ id: saved.note.id });
    const reader = readZip(z.data);
    assert.deepEqual(reader.names(), [c.name], `${c.name} 不得携带 private.pdf`);
    assert.equal(await reader.text(c.name), c.content, `${c.name} 示例原文不得被改写`);
  }
  assert.equal(privBlob.arrayBufferCalls, 0, "无效位置引用不得读取附件内容");

  // 阳性对照：真实正文引用正常读取、打包与改写
  const realNote = await s.saveMd({ path: "real.md", baseRev: 0, content: "请看 [[private.pdf]]" }, "web");
  const realZip = await s.exportZip({ id: realNote.note.id });
  const realReader = readZip(realZip.data);
  assert.deepEqual(realReader.names().sort(), ["assets/private.pdf", "real.md"]);
  assert.equal(privBlob.arrayBufferCalls, 1);

  // P1-11: 无元数据的缺失附件引用 ![[gone.png]] 列入 missing 清单
  const goneNote = await s.saveMd({ path: "missing.md", baseRev: 0, content: "图：![[gone.png]]" }, "web");
  const goneZip = await s.exportZip({ id: goneNote.note.id });
  assert.deepEqual(goneZip.missing, ["gone.png"]);
});

test("R2 P1-03: 接受 AI Hunk 与后续手输历史隔离，撤销一次仅撤回手输不误撤 AI 修改", () => {
  const ed = makeHeadlessEditor("A", [inlineAiDiffExtension()]);
  const hunks = computeDiffHunks("A", "B");
  assert.equal(hunks.length, 1);
  ed.view.dispatch({ effects: setInlineAiDiff.of({ hunks }) });
  assert.equal(acceptAiHunkInView(ed.view, hunks[0]), true);
  assert.equal(ed.getText(), "B");

  // 立即手输 !
  ed.view.dispatch({ changes: { from: 1, insert: "!" }, userEvent: "input.type" });
  assert.equal(ed.getText(), "B!");

  // 一次 undo 只撤回手输 !，AI 修改 B 仍保留
  undo(ed.view);
  assert.equal(ed.getText(), "B");

  // 再一次 undo 才撤回 AI 修改回到 A
  undo(ed.view);
  assert.equal(ed.getText(), "A");
});

test("R2 P1-05 & P1-06: 表格超限粘贴原子拒绝并给出明确原因（101 列 / 500x100 / >1 MiB UTF-8）", () => {
  const base = parseTable(newTable(2, 1));

  // 101 列 TSV 整次拒绝，不截断前 100 列
  const row101 = Array.from({ length: 101 }, (_, i) => (i === 100 ? "END" : `C${i}`)).join("\t");
  const parsed101 = parseTsvGridResult(row101);
  assert.deepEqual(parsed101, { kind: "limit", reason: "cols" });

  // 500x100 (>20,000 格) 返回明确失败原因 cells
  const big500x100 = Array.from({ length: 500 }, () => new Array<string>(100).fill("x"));
  assert.deepEqual(tryPasteTabularGrid(base, 1, 0, big500x100), { ok: false, reason: "cells" });

  // 36 万个「汉」+ 1 格 B：字符数 < 512K 但 UTF-8 字节 > 1 MiB，必须返回 size 拒绝
  const utf8Heavy = [["汉".repeat(360_000), "B"]];
  assert.deepEqual(tryPasteTabularGrid(base, 1, 0, utf8Heavy), { ok: false, reason: "size" });
});

test("R2 P1-08: 移块保留嵌套有序子列表起始编号，且完整携带空行分隔子树", () => {
  // 下移无序父项时，嵌套子有序列表 5. X / 6. Y 绝不被改成 1 / 2
  const nested = ["- A", "  5. X", "  6. Y", "- B"];
  const moved = computeBlockMove(nested, 0, 0, 1);
  assert.deepEqual(moved?.lines, ["- B", "- A", "  5. X", "  6. Y"]);

  // 空行分隔的延续子树随父项整体下移/上移
  const loose = ["- A", "", "  child A", "- B"];
  const looseDown = computeBlockMove(loose, 0, 0, 1);
  assert.deepEqual(looseDown?.lines, ["- B", "- A", "", "  child A"]);
  const looseUp = computeBlockMove(loose, 3, 3, -1);
  assert.deepEqual(looseUp?.lines, ["- B", "- A", "", "  child A"]);
});

test("R2 P1-14: Spaces 在线状态 ping(3) -> leave(5) -> 迟到 ping(4) 不复活编辑者，ping(6) 可重入", () => {
  const db = fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('u1','甲','active'),('u2','乙','active')");
  const spaces = new Spaces(db, () => {}, true);
  db.exec("INSERT INTO spaces VALUES('space','研发','u1',0,1)");
  db.exec("INSERT INTO space_grants VALUES('space','u:u2','editor')");
  const call = (actor: string, op: string, id: string, body: Record<string, unknown> = {}) =>
    spaces.run(actor, "POST", ["spaces", "space", op, id], body, false) as any;

  const docId = call("u1", "create", "", { kind: "note", title: "Presence", text: "x" }).id as string;
  call("u1", "presence", docId, { client: "c1", editing: true, epoch: 3 });
  call("u1", "presence", docId, { client: "c1", leave: true, epoch: 5 });
  // 迟到心跳 epoch=4（<= leave 的 5）不得复活 u1
  const late = call("u1", "presence", docId, { client: "c1", editing: true, epoch: 4 });
  assert.equal(late.stale, true);
  const seenAfterLate = call("u2", "presence", docId, { client: "c2", editing: false, epoch: 1 });
  assert.equal(seenAfterLate.others.length, 0);

  // 新代次 epoch=6 可以正常重新加入
  call("u1", "presence", docId, { client: "c1", editing: true, epoch: 6 });
  const seenAfterRejoin = call("u2", "presence", docId, { client: "c2", editing: false, epoch: 2 });
  assert.equal(seenAfterRejoin.others.length, 1);
  assert.equal(seenAfterRejoin.others[0].actor, "u1");
});

test("R3 P0-03: 列表/引用嵌套围栏与缩进代码双向对照 — 不打包示例 private.pdf、正文 visible.pdf 正常打包改写", async () => {
  const { s, blobs } = makeNotesFixture();
  await s.saveBlob("private.pdf", new Uint8Array([1, 2, 3, 4]), "application/pdf", "web");
  await s.saveBlob("visible.pdf", new Uint8Array([5, 6, 7, 8]), "application/pdf", "web");
  const privBlob = [...blobs.values()][0];
  const visBlob = [...blobs.values()][1];

  const cases: { name: string; content: string; expectedMd: string }[] = [
    {
      name: "list-fence.md",
      content: "- ~~~\n  [[private.pdf]]\n  ~~~\n\n[[visible.pdf]]\n",
      expectedMd: "- ~~~\n  [[private.pdf]]\n  ~~~\n\n[visible.pdf](assets/visible.pdf)\n",
    },
    {
      name: "list-indented-first.md",
      content: "-     [[private.pdf]]\n\n[[visible.pdf]]\n",
      expectedMd: "-     [[private.pdf]]\n\n[visible.pdf](assets/visible.pdf)\n",
    },
    {
      name: "quote-list-fence.md",
      content: "> - ~~~\n>   [[private.pdf]]\n>   ~~~\n\n[[visible.pdf]]\n",
      expectedMd: "> - ~~~\n>   [[private.pdf]]\n>   ~~~\n\n[visible.pdf](assets/visible.pdf)\n",
    },
    {
      name: "list-quote-fence.md",
      content: "- > ~~~\n  > [[private.pdf]]\n  > ~~~\n\n[[visible.pdf]]\n",
      expectedMd: "- > ~~~\n  > [[private.pdf]]\n  > ~~~\n\n[visible.pdf](assets/visible.pdf)\n",
    },
    {
      name: "list-unclosed-fence.md",
      content: "- ~~~\n  [[private.pdf]]\n\n[[visible.pdf]]\n",
      expectedMd: "- ~~~\n  [[private.pdf]]\n\n[visible.pdf](assets/visible.pdf)\n",
    },
    {
      name: "ordered-list-fence.md",
      content: "10. ~~~\n    [[private.pdf]]\n    ~~~\n\n[[visible.pdf]]\n",
      expectedMd: "10. ~~~\n    [[private.pdf]]\n    ~~~\n\n[visible.pdf](assets/visible.pdf)\n",
    },
  ];

  let expectedVisReads = 0;
  for (const c of cases) {
    const saved = await s.saveMd({ path: c.name, baseRev: 0, content: c.content }, "web");
    const z = await s.exportZip({ id: saved.note.id });
    expectedVisReads++;
    const reader = readZip(z.data);
    assert.deepEqual(reader.names().sort(), ["assets/visible.pdf", c.name], `${c.name} 必须只打包 visible.pdf 不打包 private.pdf`);
    assert.equal(await reader.text(c.name), c.expectedMd, `${c.name} 代码示例原样保留、仅正文改写`);
  }
  assert.equal(privBlob.arrayBufferCalls, 0, "列表/引用代码中的 private.pdf 全程不得读取");
  assert.equal(visBlob.arrayBufferCalls, expectedVisReads, "正文 visible.pdf 每次均正常读取");
});

test("R3 P0-02 & P1-10: Unicode U+0130 原串偏移、列表代码与引用式链接排除、第 201 候选流式歧义拒绝与 4 万字密集单行线性性能", () => {
  // 1. Unicode U+0130 (İ) 展开不导致原串偏移错位
  const unicodeDoc = "\u0130  项目!";
  const uHits = findUnlinkedMentionsInMarkdown(unicodeDoc, ["项目"], 10, { allPerLine: true });
  assert.equal(uHits.length, 1);
  assert.equal(uHits[0].from, 3);
  assert.equal(uHits[0].to, 5);
  assert.equal(uHits[0].matched, "项目");
  assert.equal(unicodeDoc.slice(uHits[0].from, uHits[0].to), "项目");
  const uResolved = resolveValidatedMention(unicodeDoc, uHits[0], true);
  assert.deepEqual(uResolved, { from: 3, to: 5, matched: "项目" });
  const uReplaced = unicodeDoc.slice(0, uResolved!.from) + "[[项目]]" + unicodeDoc.slice(uResolved!.to);
  assert.equal(uReplaced, "\u0130  [[项目]]!");

  // 2. 列表内围栏代码与引用式链接均不命中，仅正文命中
  const listCodeDoc = "- ~~~\n  Alpha\n  ~~~\n\nAlpha";
  const lHits = findUnlinkedMentionsInMarkdown(listCodeDoc, ["Alpha"], 10, { allPerLine: true });
  assert.equal(lHits.length, 1);
  assert.equal(lHits[0].from, listCodeDoc.lastIndexOf("Alpha"));
  const lResolved = resolveValidatedMention(listCodeDoc, lHits[0], true);
  assert.ok(lResolved);
  assert.equal(
    listCodeDoc.slice(0, lResolved!.from) + "[[Alpha]]" + listCodeDoc.slice(lResolved!.to),
    "- ~~~\n  Alpha\n  ~~~\n\n[[Alpha]]",
  );

  // 引用式链接（完整 / 折叠 / 简写）及其定义行均排除
  const refFull = "[Alpha][ref]\n\n[ref]: https://foo";
  assert.equal(findUnlinkedMentionsInMarkdown(refFull, ["Alpha"], 10, { allPerLine: true }).length, 0);
  const refCollapsed = "[Alpha][]\n\n[Alpha]: https://foo";
  assert.equal(findUnlinkedMentionsInMarkdown(refCollapsed, ["Alpha"], 10, { allPerLine: true }).length, 0);
  const refShortcut = "[Alpha]\n\n[alpha]: https://foo";
  assert.equal(findUnlinkedMentionsInMarkdown(refShortcut, ["Alpha"], 10, { allPerLine: true }).length, 0);

  // 3. 第 201 个重复候选不被 200 上限截断，revMatched=false 时流式判歧义拒绝写回
  const oldHit = findUnlinkedMentionsInMarkdown("old Alpha", ["Alpha"], 10, { allPerLine: true })[0];
  assert.ok(oldHit);
  const doc201 = "old Alpha\n" + "x Alpha\n".repeat(199) + "old Alpha";
  assert.equal(resolveValidatedMention(doc201, oldHit, false), null, "第 201 个相同候选必须触发歧义拒绝");

  // 超过 200 条但上下文唯一时，仍能正确定位写回
  const uniqueDoc251 = "x Alpha\n".repeat(250) + "old Alpha";
  const uniqueResolved = resolveValidatedMention(uniqueDoc251, oldHit, false);
  assert.ok(uniqueResolved);
  assert.equal(uniqueResolved!.from, uniqueDoc251.lastIndexOf("Alpha"));

  // 超过安全预算（>50,000 命中）未证实唯一时，fail-closed 拒绝写回
  const overBudgetDoc = "old Alpha\n" + "x Alpha\n".repeat(50_005);
  assert.equal(resolveValidatedMention(overBudgetDoc, oldHit, false), null, "超预算未扫描全文必须 fail-closed 拒绝");

  // 4. P1-10: 40,000 字密集单行线性扫描与流式早停（原需 ~2.6s，现应在数十毫秒内完成）
  const denseLine = "甲".repeat(40_000);
  const denseHit = findUnlinkedMentionsInMarkdown("甲甲甲", ["甲"], 1, { allPerLine: true })[0];
  assert.ok(denseHit);
  const t0 = performance.now();
  const denseRes = resolveValidatedMention(denseLine, denseHit, false);
  const elapsedMs = performance.now() - t0;
  assert.equal(denseRes, null);
  assert.ok(elapsedMs < 300, `40,000 字密集单行写回校验应保持线性耗时，实测 ${elapsedMs.toFixed(1)}ms`);

  // 40,000 密集字末尾带唯一上下文锚点，仍可线性扫描并精确写回
  const denseUniqueDoc = denseLine + "独特甲!";
  const tailHit = findUnlinkedMentionsInMarkdown("独特甲!", ["甲"], 1, { allPerLine: true })[0];
  const t1 = performance.now();
  const tailRes = resolveValidatedMention(denseUniqueDoc, tailHit, false);
  const tailMs = performance.now() - t1;
  assert.deepEqual(tailRes, { from: 40_002, to: 40_003, matched: "甲" });
  assert.ok(tailMs < 500, `40,000 字全行线性扫描应在 500ms 内完成，实测 ${tailMs.toFixed(1)}ms`);
});

test("R3 P1-14: 同标签页卸载后立即重挂载使用单调递增代次，不被 25 秒离开记录拦截且仍拦截迟到心跳", () => {
  const db = fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('u1','甲','active'),('u2','乙','active')");
  const spaces = new Spaces(db, () => {}, true);
  db.exec("INSERT INTO spaces VALUES('space','研发','u1',0,1)");
  db.exec("INSERT INTO space_grants VALUES('space','u:u2','editor')");
  const call = (actor: string, op: string, id: string, body: Record<string, unknown> = {}) =>
    spaces.run(actor, "POST", ["spaces", "space", op, id], body, false) as any;

  const docId = call("u1", "create", "", { kind: "note", title: "Remount", text: "x" }).id as string;

  // 挂载 #1：连续心跳后卸载发送 leave
  const e1 = nextPresenceEpoch();
  const e2 = nextPresenceEpoch(); // 模拟飞行中迟到心跳
  const eLeave = nextPresenceEpoch();
  assert.ok(e1 < e2 && e2 < eLeave);

  call("u1", "presence", docId, { client: TAB_CLIENT, editing: true, epoch: e1 });
  call("u1", "presence", docId, { client: TAB_CLIENT, leave: true, epoch: eLeave });

  // 迟到心跳 e2 (<= eLeave) 仍被拦截
  const stale = call("u1", "presence", docId, { client: TAB_CLIENT, editing: true, epoch: e2 });
  assert.equal(stale.stale, true);
  assert.equal(call("u2", "presence", docId, { client: "other-tab", editing: false, epoch: 1 }).others.length, 0);

  // 同标签页立即重挂载 #2：nextPresenceEpoch() 单调递增 (> eLeave)，服务端立即恢复可见
  const eRemount = nextPresenceEpoch();
  assert.ok(eRemount > eLeave);
  const rejoined = call("u1", "presence", docId, { client: TAB_CLIENT, editing: true, epoch: eRemount });
  assert.notEqual(rejoined.stale, true);
  const seen = call("u2", "presence", docId, { client: "other-tab", editing: false, epoch: 2 });
  assert.equal(seen.others.length, 1);
  assert.equal(seen.others[0].actor, "u1");
});

test("R4 P0-02 & P0-03: ATX 标题/分隔线/容器标题后的缩进代码不误转链也不打包附件，段落续行反向对照保留，跨行与引用内引用式定义均排除", async () => {
  const { s, blobs } = makeNotesFixture();
  await s.saveBlob("private.pdf", new Uint8Array([1, 2, 3, 4]), "application/pdf", "web");
  await s.saveBlob("visible.pdf", new Uint8Array([5, 6, 7, 8]), "application/pdf", "web");
  const privBlob = [...blobs.values()][0];
  const visBlob = [...blobs.values()][1];

  // 1. P0-03: 标题、列表标题、引用标题、分隔线后紧接缩进代码 -> private.pdf 绝不读取也不进 ZIP；visible.pdf 正常打包与改写
  const codeCases: { name: string; content: string; expectedMd: string }[] = [
    {
      name: "atx-indented.md",
      content: "# Example\n    [[private.pdf]]\n\n[[visible.pdf]]\n",
      expectedMd: "# Example\n    [[private.pdf]]\n\n[visible.pdf](assets/visible.pdf)\n",
    },
    {
      name: "list-heading-indented.md",
      content: "- # Heading\n      [[private.pdf]]\n\n[[visible.pdf]]\n",
      expectedMd: "- # Heading\n      [[private.pdf]]\n\n[visible.pdf](assets/visible.pdf)\n",
    },
    {
      name: "quote-heading-indented.md",
      content: "> # Heading\n>     [[private.pdf]]\n\n[[visible.pdf]]\n",
      expectedMd: "> # Heading\n>     [[private.pdf]]\n\n[visible.pdf](assets/visible.pdf)\n",
    },
    {
      name: "hr-indented.md",
      content: "---\n    [[private.pdf]]\n\n[[visible.pdf]]\n",
      expectedMd: "---\n    [[private.pdf]]\n\n[visible.pdf](assets/visible.pdf)\n",
    },
  ];

  let expectedVisReads = 0;
  for (const c of codeCases) {
    const saved = await s.saveMd({ path: c.name, baseRev: 0, content: c.content }, "web");
    const z = await s.exportZip({ id: saved.note.id });
    expectedVisReads++;
    const reader = readZip(z.data);
    assert.deepEqual(reader.names().sort(), ["assets/visible.pdf", c.name], `${c.name} 只能包含 visible.pdf`);
    assert.equal(await reader.text(c.name), c.expectedMd, `${c.name} 缩进代码示例不得改写`);
  }
  assert.equal(privBlob.arrayBufferCalls, 0, "标题/分隔线后的缩进代码附件全程不得读取");

  // 反向对照：普通段落后的 4 空格续行仍是正文，不得误当成缩进代码块屏蔽
  const paraCont = await s.saveMd({ path: "para-cont.md", baseRev: 0, content: "普通段落第一行\n    [[visible.pdf]]\n" }, "web");
  const paraZip = await s.exportZip({ id: paraCont.note.id });
  expectedVisReads++;
  const paraReader = readZip(paraZip.data);
  assert.deepEqual(paraReader.names().sort(), ["assets/visible.pdf", "para-cont.md"]);
  assert.equal(await paraReader.text("para-cont.md"), "普通段落第一行\n    [visible.pdf](assets/visible.pdf)\n");
  assert.equal(visBlob.arrayBufferCalls, expectedVisReads);

  // 2. P0-02: 标题后缩进代码不命中未链接提及，仅正文命中并正确写回；段落续行仍命中
  const bDoc = "# Example\n    Alpha\n\nAlpha";
  const bHits = findUnlinkedMentionsInMarkdown(bDoc, ["Alpha"], 10, { allPerLine: true });
  assert.equal(bHits.length, 1);
  assert.equal(bHits[0].from, bDoc.lastIndexOf("Alpha"));
  const bResolved = resolveValidatedMention(bDoc, bHits[0], true);
  assert.ok(bResolved);
  const bSaved = await s.saveMd(
    { path: "B.md", baseRev: 0, content: bDoc.slice(0, bResolved!.from) + "[[Alpha]]" + bDoc.slice(bResolved!.to) },
    "web",
  );
  assert.equal(s.read({ id: bSaved.note.id }).content, "# Example\n    Alpha\n\n[[Alpha]]");

  // 反向对照：普通段落后 4 空格续行仍可命中未链接提及
  const paraMentions = findUnlinkedMentionsInMarkdown("普通段落\n    Alpha", ["Alpha"], 10, { allPerLine: true });
  assert.equal(paraMentions.length, 1);
  assert.equal(paraMentions[0].matched, "Alpha");

  // 跨行与引用块内引用式链接定义均按 CommonMark 识别并排除对应引用链接
  const multilineRef = "[Alpha][ref]\n\n[ref]:\n  https://foo";
  assert.equal(findUnlinkedMentionsInMarkdown(multilineRef, ["Alpha"], 10, { allPerLine: true }).length, 0);
  const quoteRef = "[Alpha][ref]\n\n> [ref]: https://foo";
  assert.equal(findUnlinkedMentionsInMarkdown(quoteRef, ["Alpha"], 10, { allPerLine: true }).length, 0);
});

test("R4 P1-10: 非 BMP 字符候选词界不符时按完整码点严格前进，不死循环且能命中后续合法提及", async () => {
  const { execFileSync } = await import("node:child_process");

  // 直接调用快速返回
  const t0 = performance.now();
  assert.deepEqual(findUnlinkedMentionsInMarkdown("😀AB", ["😀A"], 10, { allPerLine: true }), []);
  assert.ok(performance.now() - t0 < 200);

  // 无效候选后仍有合法命中
  const mixed = "😀AB 😀A";
  const hits = findUnlinkedMentionsInMarkdown(mixed, ["😀A"], 10, { allPerLine: true });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].from, 5);
  assert.equal(hits[0].to, 8);
  assert.equal(hits[0].matched, "😀A");
  assert.deepEqual(resolveValidatedMention(mixed, hits[0], true), { from: 5, to: 8, matched: "😀A" });

  // 带超时独立子进程回归，防死循环回归
  const out = execFileSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "-e",
      `import { findUnlinkedMentionsInMarkdown } from "./src/notes/paths";
       const a = findUnlinkedMentionsInMarkdown("😀AB", ["😀A"], 10, { allPerLine: true });
       const b = findUnlinkedMentionsInMarkdown("😀AB 😀A", ["😀A"], 10, { allPerLine: true });
       console.log(JSON.stringify({ a: a.length, b: b.map(x => [x.from, x.to, x.matched]) }));`,
    ],
    { timeout: 2000, encoding: "utf8" },
  ).trim();
  assert.deepEqual(JSON.parse(out), { a: 0, b: [[5, 8, "😀A"]] });
});

test("R5 P0-02 & P0-03: HTML 属性/原始代码、外部 URL、转义括号与引用定义均不误转链也不打包附件，保留普通标签可见正文与双反斜杠对照", async () => {
  const { s, blobs } = makeNotesFixture();
  await s.saveBlob("private.pdf", new Uint8Array([1, 2, 3, 4]), "application/pdf", "web");
  await s.saveBlob("visible.pdf", new Uint8Array([5, 6, 7, 8]), "application/pdf", "web");
  const privBlob = [...blobs.values()][0];
  const visBlob = [...blobs.values()][1];

  // 1. P0-02: <span title="Alpha">test</span>\n\nAlpha 只改正文 Alpha，不改 title 属性
  const htmlAttrDoc = `<span title="Alpha">test</span>\n\nAlpha`;
  const h1 = findUnlinkedMentionsInMarkdown(htmlAttrDoc, ["Alpha"], 10, { allPerLine: true });
  assert.equal(h1.length, 1);
  assert.equal(h1[0].from, htmlAttrDoc.lastIndexOf("Alpha"));
  const r1 = resolveValidatedMention(htmlAttrDoc, h1[0], true);
  assert.ok(r1);
  const saved1 = await s.saveMd(
    { path: "html-attr-1.md", baseRev: 0, content: htmlAttrDoc.slice(0, r1!.from) + "[[Alpha]]" + htmlAttrDoc.slice(r1!.to) },
    "web",
  );
  assert.equal(s.read({ id: saved1.note.id }).content, `<span title="Alpha">test</span>\n\n[[Alpha]]`);

  // <span title="Alpha">Alpha</span> 只改标签内可见正文，属性原样保留
  const htmlVisibleDoc = `<span title="Alpha">Alpha</span>`;
  const h2 = findUnlinkedMentionsInMarkdown(htmlVisibleDoc, ["Alpha"], 10, { allPerLine: true });
  assert.equal(h2.length, 1);
  assert.equal(h2[0].from, 20);
  assert.equal(h2[0].to, 25);
  const r2 = resolveValidatedMention(htmlVisibleDoc, h2[0], true);
  assert.deepEqual(r2, { from: 20, to: 25, matched: "Alpha" });
  const saved2 = await s.saveMd(
    { path: "html-attr-2.md", baseRev: 0, content: htmlVisibleDoc.slice(0, r2!.from) + "[[Alpha]]" + htmlVisibleDoc.slice(r2!.to) },
    "web",
  );
  assert.equal(s.read({ id: saved2.note.id }).content, `<span title="Alpha">[[Alpha]]</span>`);

  // <pre><code>Alpha</code></pre> 与行内 <code>Alpha</code> 均 0 命中；属性中的 "<code>" 不误开启代码屏蔽
  assert.equal(findUnlinkedMentionsInMarkdown("<pre><code>Alpha</code></pre>", ["Alpha"], 10, { allPerLine: true }).length, 0);
  assert.equal(findUnlinkedMentionsInMarkdown("见 <code>Alpha</code> 说明", ["Alpha"], 10, { allPerLine: true }).length, 0);
  const quotedTagDoc = `<span title="<code>">Alpha</span>`;
  const h3 = findUnlinkedMentionsInMarkdown(quotedTagDoc, ["Alpha"], 10, { allPerLine: true });
  assert.equal(h3.length, 1);
  assert.equal(h3[0].from, quotedTagDoc.indexOf("Alpha"));

  // 2. P0-03: 外部 URL、链接标题、转义括号、HTML 代码与引用定义均不得读取/打包 private.pdf，仅改写并打包 visible.pdf
  const zipCases: { name: string; content: string; expectedMd: string }[] = [
    {
      name: "ext-url-wiki.md",
      content: "[Alpha](https://example.org/[[private.pdf]])\n\n[[visible.pdf]]\n",
      expectedMd: "[Alpha](https://example.org/[[private.pdf]])\n\n[visible.pdf](assets/visible.pdf)\n",
    },
    {
      name: "ext-title-wiki.md",
      content: `[Alpha](https://example.org "[[private.pdf]]")\n\n[[visible.pdf]]\n`,
      expectedMd: `[Alpha](https://example.org "[[private.pdf]]")\n\n[visible.pdf](assets/visible.pdf)\n`,
    },
    {
      name: "escaped-wiki.md",
      content: "\\[[private.pdf]]\n\n[[visible.pdf]]\n",
      expectedMd: "\\[[private.pdf]]\n\n[visible.pdf](assets/visible.pdf)\n",
    },
    {
      name: "html-pre-code.md",
      content: "<pre><code>[[private.pdf]]</code></pre>\n\n[[visible.pdf]]\n",
      expectedMd: "<pre><code>[[private.pdf]]</code></pre>\n\n[visible.pdf](assets/visible.pdf)\n",
    },
    {
      name: "link-ref-url.md",
      content: "[Alpha][r]\n\n[r]: https://example.org/[[private.pdf]]\n\n[[visible.pdf]]\n",
      expectedMd: "[Alpha][r]\n\n[r]: https://example.org/[[private.pdf]]\n\n[visible.pdf](assets/visible.pdf)\n",
    },
    {
      name: "inline-html-code-and-attr.md",
      content: `<span title="[[private.pdf]]">见 <code>[[private.pdf]]</code> 与 [[visible.pdf]]</span>\n`,
      expectedMd: `<span title="[[private.pdf]]">见 <code>[[private.pdf]]</code> 与 [visible.pdf](assets/visible.pdf)</span>\n`,
    },
    {
      name: "double-backslash-positive.md",
      content: "\\\\[[visible.pdf]]\n",
      expectedMd: "\\\\[visible.pdf](assets/visible.pdf)\n",
    },
  ];

  let expectedVisReads = 0;
  for (const c of zipCases) {
    const saved = await s.saveMd({ path: c.name, baseRev: 0, content: c.content }, "web");
    const z = await s.exportZip({ id: saved.note.id });
    expectedVisReads++;
    const reader = readZip(z.data);
    assert.deepEqual(reader.names().sort(), ["assets/visible.pdf", c.name], `${c.name} 只能包含 visible.pdf`);
    assert.equal(await reader.text(c.name), c.expectedMd, `${c.name} 非法区域必须逐字保留，仅改写阳性对照`);
  }
  assert.equal(privBlob.arrayBufferCalls, 0, "private.pdf 在所有场景下均不得被读取");
  assert.equal(visBlob.arrayBufferCalls, expectedVisReads, "visible.pdf 阳性对照全部正常读取");
});

test("R6 boundary: <details> 内围栏空行与 <pre><code> 语法边界显式回归", async () => {
  const { s, blobs } = makeNotesFixture();
  await s.saveBlob("private.pdf", new Uint8Array([1, 2, 3, 4]), "application/pdf", "web");
  await s.saveBlob("visible.pdf", new Uint8Array([5, 6, 7, 8]), "application/pdf", "web");
  const privBlob = [...blobs.values()][0];
  const visBlob = [...blobs.values()][1];

  // 1. 围栏前后带空行：CommonMark 解析为 FencedCode，不命中提及也不打包 private.pdf
  const withBlankLines = "<details>\n\n~~~\n[[private.pdf]] Alpha\n~~~\n\n</details>\n\n[[visible.pdf]]\n";
  assert.equal(findUnlinkedMentionsInMarkdown(withBlankLines, ["Alpha"], 10, { allPerLine: true }).length, 0);
  const s1 = await s.saveMd({ path: "details-fenced.md", baseRev: 0, content: withBlankLines }, "web");
  const z1 = readZip((await s.exportZip({ id: s1.note.id })).data);
  assert.deepEqual(z1.names().sort(), ["assets/visible.pdf", "details-fenced.md"]);
  assert.equal(await z1.text("details-fenced.md"), withBlankLines.replace("[[visible.pdf]]", "[visible.pdf](assets/visible.pdf)"));

  // 2. HTML 块内使用 <pre><code>：不命中提及也不打包 private.pdf
  const withPreCode = "<details>\n<pre><code>[[private.pdf]] Alpha</code></pre>\n</details>\n\n[[visible.pdf]]\n";
  assert.equal(findUnlinkedMentionsInMarkdown(withPreCode, ["Alpha"], 10, { allPerLine: true }).length, 0);
  const s2 = await s.saveMd({ path: "details-pre-code.md", baseRev: 0, content: withPreCode }, "web");
  const z2 = readZip((await s.exportZip({ id: s2.note.id })).data);
  assert.deepEqual(z2.names().sort(), ["assets/visible.pdf", "details-pre-code.md"]);
  assert.equal(await z2.text("details-pre-code.md"), withPreCode.replace("[[visible.pdf]]", "[visible.pdf](assets/visible.pdf)"));
  assert.equal(privBlob.arrayBufferCalls, 0, "合法代码块写法不得读取 private.pdf");
  assert.equal(visBlob.arrayBufferCalls, 2);

  // 3. 无空行写法按 CommonMark 属于普通 HTMLBlock 内可见文字（非代码块），显式固定其行为边界
  const withoutBlankLines = "<details>\n~~~\n[[private.pdf]] Alpha\n~~~\n</details>\n\n[[visible.pdf]]\n";
  assert.equal(findUnlinkedMentionsInMarkdown(withoutBlankLines, ["Alpha"], 10, { allPerLine: true }).length, 1);
  const s3 = await s.saveMd({ path: "details-raw-html.md", baseRev: 0, content: withoutBlankLines }, "web");
  const z3 = readZip((await s.exportZip({ id: s3.note.id })).data);
  assert.deepEqual(z3.names().sort(), ["assets/private.pdf", "assets/visible.pdf", "details-raw-html.md"]);
});
