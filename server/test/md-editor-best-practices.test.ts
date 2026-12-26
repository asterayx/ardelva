// Markdown 编辑器 P0 / P1 / P2 改进全量单元测试：
// - P0-A/B: 图片尺寸语法与拖拽写回、选中文字粘贴 URL、标题与嵌套列表折叠、中英混排字数统计、结构化块/列表子树移动
// - P1-A: 表格多行 <br>、列重排、TSV 多格粘贴自动扩展、容错 Frontmatter 无损保留注释与嵌套 YAML
// - P1-B: 纯 TS ZIP 打包、Markdown → Word (.docx) 导出、Markdown + 附件 .zip 打包与链接改写
// - P2: 文内 AI 逐块（Hunk）差异计算、单块接受与防错位校验
import { test } from "node:test";
import assert from "node:assert/strict";
import { Text } from "@codemirror/state";
import {
  computeBlockMove,
  countDocumentStats,
  formatUrlPaste,
  markdownFoldRange,
  parseImageSpec,
  updateImageWidthMarkdown,
} from "../web/ui/notes/editorEnhancements";
import {
  cellToEditorText,
  moveCol,
  newTable,
  parseTable,
  parseTsvGrid,
  pasteTabularGrid,
  setCellMultiline,
  tableMarkdown,
} from "../src/notes/table";
import {
  parseFrontmatterEntries,
  parseProperties,
  setFrontmatterEntries,
} from "../src/notes/properties";
import { buildMarkdownZip, buildZip, markdownToDocx } from "../src/notes/export";
import { readZip } from "../src/attach/zip";
import { applySingleAiHunk, computeDiffHunks } from "../web/ui/notes/InlineAiDiff";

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
