// 知识库导入：Markdown、docx、zip（相对链接改成双链、图片进附件、目录结构、重名加编号）
// 运行：npx tsx --test test/importer.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { importDocuments, relinkMarkdown, cleanSegment, ImportError, type ImportDeps } from "../src/notes/importer";
import { makeFile } from "../src/export";
import { ZipWriter } from "../src/export/zip";

function vault(existing: string[] = []) {
  const notes = new Map<string, string>();
  const files = new Map<string, { data: Uint8Array; type: string }>();
  const attachments = new Map<string, Uint8Array>();
  const all = () => [...existing, ...notes.keys(), ...files.keys()];
  const deps: ImportDeps = {
    taken: (p) => all().some((x) => x.toLowerCase() === p.toLowerCase() || x.toLowerCase().startsWith(p.toLowerCase() + "/")),
    saveNote: async (p, c) => { notes.set(p, c); },
    saveFile: async (p, d, t) => { files.set(p, { data: d, type: t }); },
    storeAttachment: async (d, name) => { attachments.set(name, d); return name; },
  };
  return { deps, notes, files, attachments };
}

function zip(entries: Record<string, string | Uint8Array>): Uint8Array {
  const z = new ZipWriter();
  for (const [k, v] of Object.entries(entries)) z.add(k, v);
  return z.finish();
}

const enc = (s: string) => new TextEncoder().encode(s);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

test("单个 Markdown：存到指定文件夹，重名加编号", async () => {
  const v = vault(["资料/笔记.md"]);
  const r = await importDocuments("笔记.md", enc("﻿# 标题\r\n\r\n正文"), "资料", v.deps);
  assert.deepEqual(r.notes, ["资料/笔记 2.md"]);
  assert.equal(r.root, "资料/笔记 2.md");
  assert.equal(v.notes.get("资料/笔记 2.md"), "# 标题\n\n正文");
});

test("docx：标题、粗体、链接、列表、表格", async () => {
  const { bytes } = makeFile("docx", { title: "报告", content: "# 第一章\n\n这是**重点**和*强调*，见[官网](https://example.com/a b)。\n\n- 第一项\n- 第二项\n\n| 名称 | 数量 |\n|---|---|\n| 苹果 | 3 |" });
  const v = vault();
  const r = await importDocuments("报告.docx", bytes, "", v.deps);
  assert.deepEqual(r.notes, ["报告.md"]);
  const md = v.notes.get("报告.md")!;
  assert.match(md, /^## 第一章$|^# 第一章$/m);
  assert.match(md, /\*\*重点\*\*/);
  assert.match(md, /\*强调\*/);
  assert.match(md, /\[官网\]\(https:\/\/example\.com\/a%20b\)/);
  assert.match(md, /- 第一项\n- 第二项/);
  assert.match(md, /\| 苹果 \| 3 \|/);
});

test("docx 里的图片存进附件，放回原来的位置", async () => {
  const doc = `<?xml version="1.0"?><w:document xmlns:w="w" xmlns:a="a" xmlns:r="r"><w:body>
    <w:p><w:r><w:t>图片前</w:t></w:r></w:p>
    <w:p><w:r><w:drawing><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rId9"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></w:drawing></w:r></w:p>
    <w:p><w:r><w:t>图片后</w:t></w:r><w:r><w:drawing><a:blip r:embed="rId10"/></w:drawing></w:r></w:p>
  </w:body></w:document>`;
  const rels = `<?xml version="1.0"?><Relationships><Relationship Id="rId9" Type="image" Target="media/image1.png"/><Relationship Id="rId10" Type="image" Target="media/image2.emf"/></Relationships>`;
  const docx = zip({ "word/document.xml": doc, "word/_rels/document.xml.rels": rels, "word/media/image1.png": PNG, "word/media/image2.emf": PNG });
  const v = vault();
  await importDocuments("带图.docx", docx, "", v.deps);
  assert.equal(v.notes.get("带图.md"), "图片前\n\n![[带图-image1.png]]\n\n图片后\n");
  assert.deepEqual([...v.attachments.keys()], ["带图-image1.png"]);
});

test("zip：保留目录，相对链接改成双链，系统文件跳过", async () => {
  const v = vault();
  const data = zip({
    "导出/首页.md": "见 [子页](子目录/子%20页.md) 和 ![图](images/a.png)，外链 [x](https://a.com)，`[不动](images/a.png)`",
    "导出/子目录/子 页.md": "回到 [首页](../首页.md#开头)\n\n```\n[代码里](../首页.md)\n```",
    "导出/images/a.png": PNG,
    "导出/.DS_Store": "x",
    "__MACOSX/导出/._首页.md": "x",
  });
  const r = await importDocuments("导出.zip", data, "收件箱", v.deps);
  assert.equal(r.root, "收件箱/导出");
  assert.deepEqual(r.files, ["收件箱/导出/images/a.png"]);
  assert.deepEqual(r.notes.sort(), ["收件箱/导出/子目录/子 页.md", "收件箱/导出/首页.md"]);
  assert.equal(v.notes.get("收件箱/导出/首页.md"),
    "见 [[收件箱/导出/子目录/子 页|子页]] 和 ![[收件箱/导出/images/a.png]]，外链 [x](https://a.com)，`[不动](images/a.png)`");
  assert.equal(v.notes.get("收件箱/导出/子目录/子 页.md"), "回到 [[收件箱/导出/首页]]\n\n```\n[代码里](../首页.md)\n```");
});

test("zip 没有单一顶层文件夹：用 zip 文件名建文件夹；已存在时加编号", async () => {
  const v = vault(["资料/旧.md"]);
  const r = await importDocuments("资料.zip", zip({ "a.md": "A", "b/c.md": "C" }), "", v.deps);
  assert.equal(r.root, "资料 2");
  assert.deepEqual(r.notes.sort(), ["资料 2/a.md", "资料 2/b/c.md"]);
});

test("zip 里的 docx 也转成笔记；同名的 md 和 docx 不互相覆盖", async () => {
  const { bytes } = makeFile("docx", { title: "t", content: "Word 内容" });
  const v = vault();
  const r = await importDocuments("包.zip", zip({ "包/说明.md": "MD 内容", "包/说明.docx": bytes }), "", v.deps);
  assert.deepEqual(r.notes.sort(), ["包/说明 2.md", "包/说明.md"]);
  assert.match([...v.notes.values()].join("\n"), /Word 内容/);
});

test("不支持的格式、空 zip", async () => {
  const v = vault();
  await assert.rejects(importDocuments("a.pdf", enc("x"), "", v.deps), ImportError);
  await assert.rejects(importDocuments("a.doc", enc("x"), "", v.deps), /另存为 \.docx/);
  await assert.rejects(importDocuments("a.zip", zip({ ".hidden": "x" }), "", v.deps), /没有可以导入/);
});

test("路径里的特殊字符", () => {
  assert.equal(cleanSegment("a#b[1]|c.md"), "a b 1 c.md");
  assert.equal(cleanSegment(".hidden"), "hidden");
  assert.equal(relinkMarkdown("[x](../../out.md)", "a.md", new Map()), "[x](../../out.md)");
});
