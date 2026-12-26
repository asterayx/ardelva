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

// MARK: PR #513 Review 回归测试（P0 × 3 + P1 + P2）

import { NotesService } from "../src/notes/index";
import { findUnlinkedMentionsInMarkdown } from "../src/notes/paths";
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
