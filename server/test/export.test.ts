// 导出模块测试：生成 docx / xlsx / pptx / html / csv，用 python-docx / openpyxl / python-pptx 打开校验。
// 运行：npx tsx --test test/export.test.ts
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { makeFile, PdfNotSupported, exportFormats, svgSource, type Sheet, type Slide } from "../src/export";
import { crc32 } from "../src/export/zip";
import { parse, runs } from "../src/export/markdown";
import { slidesFromMarkdown } from "../src/export/pptx";
import { columnName } from "../src/export/xlsx";
import { cleanFilename, createFileTool, formatSize } from "../src/tools/files";
import { DelegateToClient, ToolError, type ToolContext } from "../src/tool";

const CUSTOM_OUT = process.env.EXPORT_TEST_OUT;
const OUT = CUSTOM_OUT ?? mkdtempSync(join(tmpdir(), "ardelva-export-"));
mkdirSync(OUT, { recursive: true });
after(() => {
  if (!CUSTOM_OUT) rmSync(OUT, { recursive: true, force: true });
});

function hasPyModule(mod: string): boolean {
  if (process.env.CI) return true;
  try {
    execFileSync("python3", ["-I", "-c", `import ${mod}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const MD = `# 2026 年度计划

产品部 · 内部讨论稿

## 目标

我们要做到 **营收增长 30%**，同时 *控制成本*，详见 [官网](https://example.com/plan?a=1&b=2) 和 \`config.yaml\`。

- 第一层要点 A
  - 第二层要点 A.1
    - 第三层要点 A.1.a
- 第一层要点 B **加粗**

步骤如下：

1. 第一步
2. 第二步
   1. 子步骤一
3. 第三步

> 引用：好的计划是成功的一半。

## 数据

| 季度 | 收入（万元） | 备注 |
|---|---:|---|
| Q1 | 120 | 开局 |
| Q2 | 150 | **增长** |
| Q3 | 180 | 含 \\| 竖线 |

---

\`\`\`python
def hello():
    print("hi <&>")
\`\`\`

结束段落。
`;

const SHEETS: Sheet[] = [
  {
    name: "销售/汇总",
    rows: [
      ["产品", "单价", "数量", "金额"],
      ["苹果", 3.5, 10, "=B2*C2"],
      ["香蕉", "2", "20", "=B3*C3"],
      ["合计", null, "=SUM(C2:C3)", "=SUM(D2:D3)"],
      ["已结算", true, "007", "A&B <x>"],
    ],
  },
  { name: "销售/汇总", rows: [["重复名"], ["x"]] },
];

const SLIDES: Slide[] = [
  { title: "2026 年度计划", subtitle: "产品部 · 内部讨论", bullets: [] },
  { title: "目标", bullets: ["营收增长 **30%**", "  其中海外 10%", "    海外细分 & <测试>", "发布 3 款新品"] },
  { title: "时间表", bullets: ["Q1：调研", "Q2：开发", "Q3：发布", "Q4：复盘"] },
];

function save(name: string, bytes: Uint8Array) {
  const p = join(OUT, name);
  writeFileSync(p, bytes);
  return p;
}

function py(script: string, ...args: string[]): string {
  return execFileSync("python3", ["-I", "-c", script, ...args], { encoding: "utf8" });
}

const files: Record<string, string> = {};

test("markdown 解析", () => {
  const blocks = parse(MD);
  const kinds = blocks.map((b) => b.kind);
  assert.ok(kinds.includes("table") && kinds.includes("code") && kinds.includes("rule") && kinds.includes("quote"));
  const items = blocks.filter((b) => b.kind === "listItem");
  assert.deepEqual(items.map((b) => b.kind === "listItem" && b.level), [0, 1, 2, 0, 0, 0, 1, 0]);
  const r = runs("a **b** *c* `d` [e](http://x) \\*f");
  assert.deepEqual(r.map((x) => x.text), ["a ", "b", " ", "c", " ", "d", " ", "e", " *f"]);
  assert.equal(r[7].link, "http://x");
  assert.equal(columnName(0), "A");
  assert.equal(columnName(26), "AA");
  assert.equal(columnName(701), "ZZ");
});

test("CRC32", () => {
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  assert.equal(crc32(new Uint8Array()), 0);
});

test("生成并写出文件", () => {
  files.docx = save("test.docx", makeFile("docx", { title: "测试文档", content: MD }).bytes);
  files.xlsx = save("test.xlsx", makeFile("xlsx", { title: "测试表格", content: "", sheets: SHEETS }).bytes);
  files.xlsxmd = save("test-md.xlsx", makeFile("xlsx", { title: "表格", content: MD }).bytes);
  files.pptx = save("test.pptx", makeFile("pptx", { title: "测试演示", content: "", slides: SLIDES }).bytes);
  files.pptxmd = save("test-md.pptx", makeFile("pptx", { title: "演示", content: MD }).bytes);
  files.html = save("test.html", makeFile("html", { title: "测试 <网页>", content: MD }).bytes);
  files.csv = save("test.csv", makeFile("csv", { title: "c", content: "", sheets: SHEETS }).bytes);
  files.csvmd = save("test-md.csv", makeFile("csv", { title: "c", content: MD }).bytes);
  assert.throws(() => makeFile("pdf", { title: "x", content: "x" }), PdfNotSupported);
  assert.throws(() => makeFile("xlsx", { title: "x", content: "没有表格" }), ToolError);
  assert.equal(exportFormats.length, 10);
});

test("ZIP 完整性（unzip -t 与 python zipfile.testzip）", () => {
  for (const k of ["docx", "xlsx", "pptx", "xlsxmd", "pptxmd"]) {
    const out = execFileSync("unzip", ["-t", files[k]], { encoding: "utf8" });
    assert.match(out, /No errors detected/);
    const r = py("import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(z.testzip()); [__import__('xml.dom.minidom').dom.minidom.parseString(z.read(n)) for n in z.namelist() if n.endswith(('.xml','.rels'))]", files[k]);
    assert.equal(r.trim(), "None");
  }
});

test("docx：python-docx 校验", { skip: !hasPyModule("docx") && "未安装 python-docx" }, () => {
  const out = py(`
import sys, json, docx
d = docx.Document(sys.argv[1])
ps = [(p.style.name, p.text) for p in d.paragraphs]
t = d.tables[0]
cells = [[c.text for c in r.cells] for r in t.rows]
bold = [r.bold for r in t.rows[0].cells[0].paragraphs[0].runs]
links = [r.target_ref for r in d.part.rels.values() if r.reltype.endswith('/hyperlink')]
print(json.dumps({"ps": ps, "cells": cells, "bold": bold, "links": links, "title": d.core_properties.title}, ensure_ascii=False))
`, files.docx);
  const r = JSON.parse(out);
  const texts = r.ps.map((p: [string, string]) => p[1]);
  const style = (t: string) => r.ps.find((p: [string, string]) => p[1] === t)?.[0];
  assert.equal(r.title, "测试文档");
  assert.equal(style("2026 年度计划"), "Heading 1");
  assert.equal(style("目标"), "Heading 2");
  assert.ok(texts.includes("我们要做到 营收增长 30%，同时 控制成本，详见 官网 和 config.yaml。") || texts.some((t: string) => t.startsWith("我们要做到 营收增长 30%")));
  assert.equal(style("第二层要点 A.1"), "List Paragraph");
  assert.equal(style("引用：好的计划是成功的一半。"), "Quote");
  assert.ok(texts.includes("def hello():"));
  assert.ok(texts.includes('    print("hi <&>")'));
  assert.equal(style("def hello():"), "Code");
  assert.deepEqual(r.cells[0], ["季度", "收入（万元）", "备注"]);
  assert.deepEqual(r.cells[3], ["Q3", "180", "含 | 竖线"]);
  assert.deepEqual(r.bold, [true]);
  assert.deepEqual(r.links, ["https://example.com/plan?a=1&b=2"]);
  assert.equal(texts[texts.length - 1], "结束段落。");
});

test("xlsx：openpyxl 校验（公式、表头、冻结、列宽、重名工作表）", { skip: !hasPyModule("openpyxl") && "未安装 openpyxl" }, () => {
  const out = py(`
import sys, json, openpyxl
wb = openpyxl.load_workbook(sys.argv[1])
ws = wb.worksheets[0]
rows = [[c.value for c in r] for r in ws.iter_rows()]
print(json.dumps({"names": wb.sheetnames, "rows": rows, "freeze": ws.freeze_panes,
  "bold": ws["A1"].font.b, "fill": ws["A1"].fill.fgColor.rgb, "wA": ws.column_dimensions["A"].width,
  "wD": ws.column_dimensions["D"].width, "types": [ws["B2"].data_type, ws["A5"].data_type, ws["B5"].data_type, ws["C5"].data_type]}, ensure_ascii=False, default=str))
`, files.xlsx);
  const r = JSON.parse(out);
  assert.deepEqual(r.names, ["销售汇总", "销售汇总 (2)"]);
  assert.deepEqual(r.rows[0], ["产品", "单价", "数量", "金额"]);
  assert.deepEqual(r.rows[1], ["苹果", 3.5, 10, "=B2*C2"]);
  assert.deepEqual(r.rows[2], ["香蕉", 2, 20, "=B3*C3"]);
  assert.deepEqual(r.rows[3], ["合计", null, "=SUM(C2:C3)", "=SUM(D2:D3)"]);
  assert.deepEqual(r.rows[4], ["已结算", true, "007", "A&B <x>"]);
  assert.equal(r.freeze, "A2");
  assert.equal(r.bold, true);
  assert.equal(r.fill, "FFEDEFF3");
  assert.equal(r.wA, 8);
  assert.equal(r.wD, 13);   // "=SUM(D2:D3)" 11 + 2

  const md = JSON.parse(py(`
import sys, json, openpyxl
wb = openpyxl.load_workbook(sys.argv[1])
print(json.dumps({"names": wb.sheetnames, "rows": [[c.value for c in r] for r in wb.worksheets[0].iter_rows()]}, ensure_ascii=False))
`, files.xlsxmd));
  assert.deepEqual(md.names, ["数据"]);
  assert.deepEqual(md.rows[2], ["Q2", 150, "增长"]);
});

test("pptx：python-pptx 校验（16:9、封面、层级要点）", { skip: !hasPyModule("pptx") && "未安装 python-pptx" }, () => {
  const script = `
import sys, json, pptx
p = pptx.Presentation(sys.argv[1])
slides = []
for s in p.slides:
    slides.append([[(para.level, para.text) for para in sh.text_frame.paragraphs] for sh in s.shapes if sh.has_text_frame and sh.text_frame.text])
print(json.dumps({"w": p.slide_width, "h": p.slide_height, "slides": slides}, ensure_ascii=False))
`;
  const r = JSON.parse(py(script, files.pptx));
  assert.equal(r.w, 12192000);
  assert.equal(r.h, 6858000);
  assert.equal(r.slides.length, 3);
  assert.deepEqual(r.slides[0], [[[0, "2026 年度计划"]], [[0, "产品部 · 内部讨论"]]]);
  assert.deepEqual(r.slides[1][0], [[0, "目标"]]);
  assert.deepEqual(r.slides[1][1], [[0, "营收增长 30%"], [1, "其中海外 10%"], [2, "海外细分 & <测试>"], [0, "发布 3 款新品"]]);
  assert.deepEqual(r.slides[1][2], [[0, "2"]]);

  const m = JSON.parse(py(script, files.pptxmd));
  const expected = slidesFromMarkdown(MD, "演示");
  assert.equal(m.slides.length, expected.length);
  assert.equal(m.slides.length, 4);   // 封面、目标、数据、分隔线后的代码块（标题用文档标题）
  assert.deepEqual(m.slides[0], [[[0, "2026 年度计划"]], [[0, "产品部 · 内部讨论稿"]]]);
  assert.equal(m.slides[1][0][0][1], "目标");
  assert.deepEqual(m.slides[1][1].slice(1, 4), [[0, "第一层要点 A"], [1, "第二层要点 A.1"], [2, "第三层要点 A.1.a"]]);
  assert.equal(m.slides[2][0][0][1], "数据");
  assert.deepEqual(m.slides[2][1].map((p: [number, string]) => p[1]), ["季度  |  收入（万元）  |  备注", "Q1  |  120  |  开局", "Q2  |  150  |  **增长**", "Q3  |  180  |  含 | 竖线"].map((t) => t.replace(/\*\*/g, "")));
  assert.equal(m.slides[3][0][0][1], "演示");
  assert.deepEqual(m.slides[3][1].map((p: [number, string]) => p[1]), ["def hello():", 'print("hi <&>")', "结束段落。"]);
});

test("html / csv 内容", () => {
  const html = readFileSync(files.html, "utf8");
  assert.ok(html.startsWith("<!DOCTYPE html>"));
  assert.ok(html.includes("<title>测试 &lt;网页&gt;</title>"));
  assert.ok(html.includes("<h1>2026 年度计划</h1>"));
  assert.ok(html.includes("<ul><li>第一层要点 A</li><ul><li>第二层要点 A.1</li><ul><li>第三层要点 A.1.a</li></ul></ul><li>第一层要点 B <strong>加粗</strong></li></ul>"));
  assert.ok(html.includes("<ol><li>第一步</li><li>第二步</li><ol><li>子步骤一</li></ol><li>第三步</li></ol>"));
  assert.ok(html.includes('<a href="https://example.com/plan?a=1&amp;b=2">官网</a>'));
  assert.ok(html.includes("<code>config.yaml</code>"));
  assert.ok(html.includes("<th>季度</th>"));
  assert.ok(html.includes("<pre><code>def hello():\n    print(&quot;hi &lt;&amp;&gt;&quot;)</code></pre>"));
  assert.ok(html.includes("<hr>"));
  // 与 iOS 一致的已知行为：空行不会结束列表，紧跟的编号列表并入上一个列表
  const quirk = makeFile("html", { title: "q", content: "- a\n\n1. b" });
  assert.ok(new TextDecoder().decode(quirk.bytes).includes("<ul><li>a</li><li>b</li></ul>"));

  const csv = readFileSync(files.csv, "utf8");
  assert.equal(csv, "﻿产品,单价,数量,金额\r\n苹果,3.5,10,=B2*C2\r\n香蕉,2,20,=B3*C3\r\n合计,,=SUM(C2:C3),=SUM(D2:D3)\r\n已结算,1,007,A&B <x>");
  const csvmd = readFileSync(files.csvmd, "utf8");
  assert.equal(csvmd, "﻿季度,收入（万元）,备注\r\nQ1,120,开局\r\nQ2,150,增长\r\nQ3,180,含 | 竖线");
  const r = JSON.parse(py("import sys,csv,json; print(json.dumps(list(csv.reader(open(sys.argv[1], encoding='utf-8-sig'))), ensure_ascii=False))", files.csv));
  assert.equal(r.length, 5);
});

test("create_file 工具", async () => {
  const saved: { name: string; mime: string; size: number }[] = [];
  const ctx = {
    async saveFile(bytes: Uint8Array, filename: string, mimeType: string) {
      saved.push({ name: filename, mime: mimeType, size: bytes.length });
      return { id: "F1", filename, size: bytes.length, remoteKey: "k" };
    },
  } as unknown as ToolContext;
  const run = createFileTool.run!;
  const out = await run({ filename: "年度计划.docx", format: "DOCX", content: MD }, ctx);
  assert.equal(saved[0].name, "年度计划.docx");
  assert.match(saved[0].mime, /wordprocessingml/);
  assert.match(out.text, /^已生成「年度计划\.docx」（\d+ KB）。文件卡片将在最终回复时显示/);
  assert.equal(out.files?.length, 1);

  await run({ filename: "表", format: ".xlsx", sheets: SHEETS }, ctx);
  assert.equal(saved[1].name, "表.xlsx");
  await run({ filename: "演示", format: "pptx", slides: JSON.stringify(SLIDES) }, ctx);
  assert.equal(saved[2].name, "演示.pptx");
  await run({ filename: "说明", format: "markdown", content: "# hi" }, ctx);
  assert.equal(saved[3].name, "说明.md");

  await assert.rejects(run({ filename: "x", format: "pdf", content: "# hi" }, ctx), DelegateToClient);

  // 文件名里自己带了扩展名：不再变成「译文.md.txt」「译文.md.pdf」
  const at = saved.length;
  for (const [filename, format] of [["译文.md", "txt"], ["译文.md.txt", "txt"], ["译文.md", "md"], ["译文.md", "docx"], ["图1.svg", "svg"]] as const) {
    await run({ filename, format, content: "<svg viewBox='0 0 1 1'></svg>" }, ctx);
  }
  assert.deepEqual(saved.slice(at).map((f) => f.name), ["译文.md", "译文.md", "译文.md", "译文.docx", "图1.svg"]);
  assert.equal(saved.at(-1)!.mime, "image/svg+xml");
  assert.equal(cleanFilename("译文.md.txt"), "译文.md");
  assert.equal(cleanFilename("说明.txt"), "说明.txt");
  await assert.rejects(run({ filename: "译文.md", format: "pdf", content: "# hi" }, ctx),
    (e: unknown) => e instanceof DelegateToClient && e.args?.filename === "译文");
  saved.length = at;

  // 长内容分几次写：带 more 的只存下，最后一段才生成文件，内容按顺序接起来
  const drafts: Record<string, string> = {};
  const dctx = {
    ...ctx,
    draft: { get: (k: string) => drafts[k] ?? "", set: (k: string, v: string | null) => { if (v === null) delete drafts[k]; else drafts[k] = v; } },
  } as unknown as ToolContext;
  const n = saved.length;
  const p1 = await run({ filename: "长文", format: "md", content: "# 第一节\n\n正文一", more: true }, dctx);
  assert.match(p1.text, /文件还没有生成/);
  assert.equal(p1.files, undefined);
  await run({ filename: "长文.md", format: "md", content: "## 第二节", more: true }, dctx);
  assert.equal(saved.length, n);
  const last = await run({ filename: "长文", format: "md", content: "## 第三节\n" }, dctx);
  assert.equal(last.files?.length, 1);
  assert.equal(saved[n].size, new TextEncoder().encode("# 第一节\n\n正文一\n## 第二节\n## 第三节\n").length);
  assert.deepEqual(drafts, {});
  // PDF 交给设备生成时带上拼好的全文
  await run({ filename: "长文", format: "pdf", content: "# 一", more: true }, dctx);
  await assert.rejects(run({ filename: "长文", format: "pdf", content: "# 二" }, dctx),
    (e: unknown) => e instanceof DelegateToClient && e.args?.content === "# 一\n# 二" && e.args?.filename === "长文");
  await assert.rejects(run({ filename: "x", format: "md", more: true }, dctx), ToolError);
  await assert.rejects(run({ filename: "x", format: "doc", content: "# hi" }, ctx), ToolError);
  await assert.rejects(run({ filename: "x", format: "docx" }, ctx), ToolError);
  assert.equal(formatSize(512), "512 字节");
  assert.equal(formatSize(12_345), "12 KB");
  assert.equal(formatSize(1_234_567), "1.2 MB");
});

test("SVG 文件：去掉代码围栏、补上 xmlns，写了一半的不生成", () => {
  assert.equal(svgSource("```svg\n<svg viewBox=\"0 0 1 1\"><g/></svg>\n```"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><g/></svg>');
  const ok = '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>';
  assert.equal(svgSource(ok), ok);
  for (const bad of ["<svg viewBox='0 0 1 1'><text>写到一", "一张图", "<svg viewBox='0 0 1 1'><g/>"]) assert.throws(() => svgSource(bad), ToolError);
});

test("LibreOffice 渲染（可选）", { skip: !process.env.PATH?.split(delimiter).some(dir => dir && existsSync(join(dir, "soffice"))) }, () => {
  const dir = join(OUT, "render");
  mkdirSync(dir, { recursive: true });
  for (const k of ["docx", "xlsx", "pptx", "pptxmd"]) {
    const sub = join(dir, k);
    mkdirSync(sub, { recursive: true });
    execFileSync("soffice", ["--headless", "--convert-to", "pdf", "--outdir", sub, files[k]], { stdio: "ignore", timeout: 120_000 });
    const pdf = join(sub, files[k].split("/").pop()!.replace(/\.\w+$/, ".pdf"));
    assert.ok(existsSync(pdf), `${k} 转 PDF 失败`);
    try {
      execFileSync("pdftoppm", ["-png", "-r", "60", pdf, pdf.replace(/\.pdf$/, "")], { stdio: "ignore" });
    } catch { /* 没有 pdftoppm 就只检查 PDF */ }
  }
});

test("Word / PPT 用设置里的品牌字体（标题字体单独设置时写在标题样式上）", () => {
  const fonts = { latin: "Noto Sans", cjk: "Noto Sans CJK SC", headLatin: "Georgia", headCjk: "Noto Serif CJK SC" };
  const unzip = (bytes: Uint8Array, entry: string) => {
    const f = join(OUT, `brandfont-${entry.replace(/\W/g, "_")}.zip`);
    writeFileSync(f, bytes);
    return execFileSync("unzip", ["-p", f, entry], { encoding: "utf8" });
  };
  const styles = unzip(makeFile("docx", { title: "t", content: "# 标题\n\n正文", fonts }).bytes, "word/styles.xml");
  assert.ok(styles.includes('w:eastAsia="Noto Sans CJK SC"'));
  assert.ok(!styles.includes("Microsoft YaHei"));
  assert.match(styles, /w:styleId="Heading1">.*?<w:rPr><w:rFonts w:ascii="Georgia" w:eastAsia="Noto Serif CJK SC"/);
  const theme = unzip(makeFile("pptx", { title: "t", content: "", slides: [{ title: "a", bullets: ["b"] }], fonts }).bytes, "ppt/theme/theme1.xml");
  assert.ok(theme.includes('<a:majorFont><a:latin typeface="Georgia"/><a:ea typeface="Noto Serif CJK SC"/>'));
  assert.ok(theme.includes('<a:minorFont><a:latin typeface="Noto Sans"/><a:ea typeface="Noto Sans CJK SC"/>'));
  // 没有品牌字体：保持默认
  assert.ok(unzip(makeFile("docx", { title: "t", content: "x" }).bytes, "word/styles.xml").includes('w:eastAsia="Microsoft YaHei"'));
});
