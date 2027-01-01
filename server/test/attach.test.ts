// 服务器端附件解析测试：Office 用自己的导出代码生成再读回来；PDF 手写一个最小文件；沙盒用假的。
// 运行：npx tsx --test test/attach.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { processAttachment, kindOf, AttachmentError, type AttachmentDeps } from "../src/attach";
import { preparePages, readDocument } from "../src/tools/document";
import { pdfText } from "../src/attach";
import { walkXML } from "../src/attach/office";
import { makeFile } from "../src/export";
import type { RunResult, SandboxHandle } from "../src/tools/sandbox";

function deps(box: SandboxHandle | null = null) {
  const store = new Map<string, { data: Uint8Array | string; type: string }>();
  const sandboxRuns: { ok: boolean; error: string | null }[] = [];
  let n = 0;
  const d: AttachmentDeps = {
    put: async (name, data, type) => { const k = `u/test/att/x/${name}`; store.set(k, { data, type }); return k; },
    sandbox: () => box,
    recordSandbox: (r) => sandboxRuns.push({ ok: r.ok, error: r.error }),
    newId: () => `ID${++n}`,
  };
  const text = (k: string | null | undefined) => {
    const v = k ? store.get(k)?.data : undefined;
    return typeof v === "string" ? v : v ? new TextDecoder().decode(v) : undefined;
  };
  return { d, store, text, sandboxRuns };
}

/// 最小的 PDF：每页一段文字（空字符串 = 没有文字层的「扫描页」）
function makePDF(pages: string[]): Uint8Array {
  const objs: string[] = ["<< /Type /Catalog /Pages 2 0 R >>"];
  objs.push(`<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + i * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`);
  const fontId = 3 + pages.length * 2;
  pages.forEach((t, i) => {
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents ${4 + i * 2} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`);
    const s = t ? `BT /F1 12 Tf 20 100 Td (${t}) Tj ET` : "";
    objs.push(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
  });
  objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  let out = "%PDF-1.4\n";
  const offs: number[] = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map((o) => String(o).padStart(10, "0") + " 00000 n \n").join("");
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

/// 假沙箱：runPython 时按 job.json 写出 result.json 和图片
class FakeBox implements SandboxHandle {
  files = new Map<string, Uint8Array>();
  runs: string[] = [];
  constructor(private fail = false) {}
  async prepare() { return true; }
  async writeFile(p: string, d: Uint8Array) { this.files.set(p, d); }
  async listFiles() { return []; }
  async readFile(p: string) {
    const f = this.files.get(p);
    if (!f) throw new Error(`no file ${p}`);
    return f;
  }
  async runPython(runId: string, code: string): Promise<RunResult> {
    this.runs.push(runId);
    const base: RunResult = { exitCode: 0, stdout: "", stderr: "", stdoutBytes: 0, stderrBytes: 0, timedOut: false, durationMs: 5 };
    if (code.includes("rmtree")) return base;
    if (this.fail) return { ...base, exitCode: 1, stderr: "Traceback\nModuleNotFoundError: No module named 'fitz'" };
    const jobPath = /os\.environ\["JOB"\] = "([^"]+)"/.exec(code)![1];
    const job = JSON.parse(new TextDecoder().decode(this.files.get(jobPath)!));
    const enc = new TextEncoder();
    if (job.extractAll) {
      this.files.set(`${job.dir}/p2.jpg`, enc.encode("jpeg2"));
      this.files.set(`${job.dir}/result.json`, enc.encode(JSON.stringify({
        texts: ["Large PDF page one has extracted text from fitz", ""],
        pages: [{ page: 2, image: `${job.dir}/p2.jpg`, text: "大PDF扫描第2页" }],
        ocr: true,
      })));
    } else if (job.pages) {
      const pages = job.pages.map((n: number) => {
        this.files.set(`${job.dir}/p${n}.jpg`, enc.encode(`jpeg${n}`));
        return { page: n, image: `${job.dir}/p${n}.jpg`, text: `扫描第${n}页的文字` };
      });
      this.files.set(`${job.dir}/result.json`, enc.encode(JSON.stringify({ pages, ocr: true })));
    } else {
      this.files.set(`${job.dir}/out.jpg`, enc.encode("jpeg-small"));
      this.files.set(`${job.dir}/result.json`, enc.encode(JSON.stringify({ image: `${job.dir}/out.jpg`, text: "图片里的一段文字内容" })));
    }
    return base;
  }
  async abort() {}
}

test("XML 扫描器：属性、实体、自闭合、CDATA", () => {
  const ev: string[] = [];
  walkXML(`<?xml version="1.0"?><a x="1 &amp; 2"><b/>A&lt;B<![CDATA[<raw>]]><!-- c --></a>`, {
    start: (n, a) => ev.push(`+${n}${a.x ? `(${a.x})` : ""}`),
    end: (n) => ev.push(`-${n}`),
    text: (s) => ev.push(`"${s}"`),
  });
  assert.deepEqual(ev, ["+a(1 & 2)", "+b", "-b", "\"A<B\"", "\"<raw>\"", "-a"]);
});

test("类型判断", () => {
  assert.equal(kindOf("a.docx", "application/octet-stream"), "office");
  assert.equal(kindOf("a.PDF", ""), "pdf");
  assert.equal(kindOf("a.heic", ""), "image");
  assert.equal(kindOf("a.py", ""), "text");
  assert.throws(() => kindOf("a.doc", ""), AttachmentError);
});

test("文本文件：UTF-8 和 GB18030", async () => {
  const { d, text } = deps();
  const a = await processAttachment(new TextEncoder().encode("你好，世界"), "a.txt", "text/plain", d);
  assert.equal(a.kind, "text");
  assert.equal(text(a.textKey), "你好，世界");
  assert.equal(a.summary, "文本 · 5 字");
  // 「中文」的 GBK 编码
  const gbk = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]);
  const b = await processAttachment(gbk, "b.csv", "", d);
  assert.equal(text(b.textKey), "中文");
  await assert.rejects(processAttachment(new Uint8Array([0, 1, 2, 0xff, 0xfe, 0, 0]), "c.bin", "application/octet-stream", d), AttachmentError);
});

test("解析上限和上传上限一致（50 MiB）：30 至 50 MiB 的文件能解析，超过的说明原因", async () => {
  const { MAX_ATTACHMENT_BYTES } = await import("../src/notes/paths");
  const big = new Uint8Array(37 * 1024 * 1024).fill(0x61);
  const att = await processAttachment(big, "big.txt", "text/plain", deps().d);
  assert.equal(att.kind, "text");
  await assert.rejects(processAttachment(new Uint8Array(MAX_ATTACHMENT_BYTES + 1).fill(0x61), "huge.txt", "text/plain", deps().d),
    (e: unknown) => e instanceof AttachmentError && e.status === 413 && /文件超过 50 MiB：huge\.txt/.test(e.message));
});

test("Word：标题、段落、表格", async () => {
  const { bytes } = makeFile("docx", { title: "报告", content: "# 第一章\n\n正文一段。\n\n| 名称 | 数量 |\n|---|---|\n| 苹果 | 3 |\n\n- 列表项" });
  const { d, text } = deps();
  const a = await processAttachment(bytes, "报告.docx", "", d);
  assert.equal(a.kind, "office");
  const md = text(a.textKey)!;
  assert.match(md, /^#+ 第一章/m);
  assert.match(md, /正文一段。/);
  assert.match(md, /\| 名称 \| 数量 \|\n\| --- \| --- \|\n\| 苹果 \| 3 \|/);
  assert.match(md, /列表项/);
  assert.match(a.summary!, /^Word · \d+ 段 · 1 个表格 · 0 张图片$/);
});

test("Excel：工作表、数字", async () => {
  const { bytes } = makeFile("xlsx", { title: "表", content: "", sheets: [{ name: "销售", rows: [["月份", "金额"], ["一月", 1200], ["二月", 3.5]] }] });
  const { d, text } = deps();
  const a = await processAttachment(bytes, "表.xlsx", "", d);
  const md = text(a.textKey)!;
  assert.match(md, /## 工作表：销售（3 行 × 2 列）/);
  assert.match(md, /\| 一月 \| 1200 \|/);
  assert.match(md, /\| 二月 \| 3\.5 \|/);
  assert.equal(a.summary, "Excel · 1 个工作表");
});

test("Excel：只有公式、没存结果的格子给出公式（助理生成的表合计格不是空的）", async () => {
  const { bytes } = makeFile("xlsx", { title: "表", content: "", sheets: [{ name: "预算", rows: [["城市", "预算"], ["北京", 8000], ["上海", 6000], ["合计", "=SUM(B2:B3)"]] }] });
  const { d, text } = deps();
  const a = await processAttachment(bytes, "表.xlsx", "", d);
  assert.match(text(a.textKey)!, /\| 合计 \| =SUM\(B2:B3\) \|/);
});

test("PowerPoint：按顺序的幻灯片", async () => {
  const { bytes } = makeFile("pptx", { title: "汇报", content: "", slides: [{ title: "开场", bullets: ["第一点"] }, { title: "结尾", bullets: ["谢谢"] }] });
  const { d, text } = deps();
  const a = await processAttachment(bytes, "汇报.pptx", "", d);
  const md = text(a.textKey)!;
  assert.ok(md.indexOf("开场") < md.indexOf("结尾"));
  assert.match(md, /## 第 \d+ 页\n[\s\S]*第一点/);
  assert.match(a.summary!, /^PPT · \d+ 页 · 0 张图片$/);
});

test("PDF：文字层；扫描页交给沙盒渲染和 OCR", async () => {
  const box = new FakeBox();
  const { d, text, store, sandboxRuns } = deps(box);
  const a = await processAttachment(makePDF(["This page has a real text layer with enough characters", ""]), "合同.pdf", "application/pdf", d);
  assert.equal(a.kind, "pdf");
  const t = text(a.textKey)!;
  assert.match(t, /--- 第 1 页 ---\nThis page has a real text layer/);
  assert.match(t, /--- 第 2 页（扫描页，OCR 识别）---\n扫描第2页的文字/);
  assert.equal(a.imageKeys?.length, 1);
  assert.equal(store.get(a.imageKeys![0])!.type, "image/jpeg");
  assert.equal(a.summary, "PDF · 2 页 · 1 页扫描件已 OCR");
  assert.deepEqual(sandboxRuns, [{ ok: true, error: null }]);
  assert.ok(box.runs.some((r) => r.endsWith("-rm")), "处理完删除临时目录");
});

test("PDF：扫描页超过 30 页时指出未识别范围，按页补识别，复用已获得的文字", async () => {
  const box = new FakeBox();
  const { d, sandboxRuns } = deps(box);
  const data = makePDF(Array(33).fill(""));
  const { document } = await pdfText(data, d);
  assert.deepEqual(document.pending, [31, 32, 33]);
  assert.match(readDocument("", document, { query: "未出现" }), /31、32、33.*OCR/);
  const args = { pages: "31-32", query: "扫描第32页" };
  assert.equal(await preparePages(document, args, async () => data, d), true);
  assert.deepEqual(document.pending, [33]);
  assert.match(readDocument("", document, args), /pages=32 .*扫描第32页/);
  assert.equal(await preparePages(document, args, async () => data, d), false);
  assert.equal(sandboxRuns.length, 2);
});

test("PDF：没有沙盒时照样提取文字，扫描页标注出来", async () => {
  const { d, text } = deps(null);
  const a = await processAttachment(makePDF(["", "Second page text layer is long enough to keep"]), "x.pdf", "", d);
  assert.match(text(a.textKey)!, /第 1 页 ---\n\[扫描页，服务器没有启用沙盒，无法识别\]/);
  assert.equal(a.imageKeys, null);
  assert.equal(a.summary, "PDF · 2 页");
});

test("PDF：沙盒出错时退回到只有文字", async () => {
  const { d, text, sandboxRuns } = deps(new FakeBox(true));
  const a = await processAttachment(makePDF(["", "Second page text layer is long enough to keep"]), "x.pdf", "", d);
  assert.match(text(a.textKey)!, /Second page/);
  assert.equal(sandboxRuns[0].ok, false);
  assert.match(sandboxRuns[0].error!, /No module named/);
});

test("图片：小的原样保存；大的或 HEIC 交给沙盒转换", async () => {
  const { d, store, text } = deps(new FakeBox());
  const small = await processAttachment(new Uint8Array(1000), "a.png", "image/png", d);
  assert.equal(small.mimeType, "image/png");
  assert.equal(small.textKey, undefined);

  const heic = await processAttachment(new Uint8Array(1000), "IMG_1.HEIC", "image/heic", d);
  assert.equal(heic.filename, "IMG_1.jpg");
  assert.equal(heic.mimeType, "image/jpeg");
  assert.equal(store.get(heic.fileKey!)!.type, "image/jpeg");
  assert.equal(text(heic.textKey), "图片里的一段文字内容");
  assert.equal(heic.summary, "图片 · 含文字");

  const { d: noBox } = deps(null);
  await assert.rejects(processAttachment(new Uint8Array(1000), "b.heic", "", noBox), /无法转换/);
  await assert.rejects(processAttachment(new Uint8Array(5_000_000), "c.jpg", "image/jpeg", noBox), /图片太大/);
});

test("超大 PDF（> 16 MiB）优先整份交给沙盒提取文字与 OCR；无沙盒且 > 24 MiB 时优雅报 413 防止 Worker 内存溢出", async () => {
  const bigPdf = new Uint8Array(17 * 1024 * 1024);
  bigPdf.set(new TextEncoder().encode("%PDF-1.4\n"));
  const { d, text, sandboxRuns } = deps(new FakeBox());
  const att = await processAttachment(bigPdf, "large.pdf", "application/pdf", d);
  assert.equal(att.summary, "PDF · 2 页 · 1 页扫描件已 OCR");
  assert.match(text(att.textKey)!, /Large PDF page one/);
  assert.match(text(att.textKey)!, /大PDF扫描第2页/);
  assert.equal(sandboxRuns.length, 1);

  const hugePdf = new Uint8Array(25 * 1024 * 1024);
  hugePdf.set(new TextEncoder().encode("%PDF-1.4\n"));
  await assert.rejects(
    processAttachment(hugePdf, "huge.pdf", "application/pdf", deps(null).d),
    (e: unknown) => e instanceof AttachmentError && e.status === 413 && /24 MiB/.test(e.message),
  );
});

test("ZIP 解压：不信任伪造的中央目录 size，流式逐块强制拦截单条目与整包内存上限（25 MB / 50 MB）", async () => {
  const { deflateRawSync } = await import("node:zlib");
  const { MAX_ENTRY_BYTES, MAX_TOTAL_BYTES, readZip } = await import("../src/attach/zip");
  const { crc32 } = await import("../src/export/zip");
  assert.equal(MAX_ENTRY_BYTES, 25_000_000);
  assert.equal(MAX_TOTAL_BYTES, 50_000_000);

  const makeDeflateZip = (entries: { name: string; raw: Uint8Array; claimedSize: number }[]) => {
    const enc = new TextEncoder();
    const parts: Uint8Array[] = [];
    const cd: Uint8Array[] = [];
    let offset = 0;
    const push = (arr: Uint8Array, buf: Uint8Array[]) => { buf.push(arr); return arr.byteLength; };
    for (const e of entries) {
      const nameBytes = enc.encode(e.name);
      const comp = new Uint8Array(deflateRawSync(e.raw));
      const crc = crc32(e.raw);
      const lfh = new Uint8Array(30 + nameBytes.byteLength);
      const lv = new DataView(lfh.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(8, 8, true); // method = 8 (DEFLATE)
      lv.setUint32(14, crc, true);
      lv.setUint32(18, comp.byteLength, true);
      lv.setUint32(22, e.claimedSize, true);
      lv.setUint16(26, nameBytes.byteLength, true);
      lfh.set(nameBytes, 30);
      const localOffset = offset;
      offset += push(lfh, parts) + push(comp, parts);

      const cdfh = new Uint8Array(46 + nameBytes.byteLength);
      const cv = new DataView(cdfh.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(10, 8, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, comp.byteLength, true);
      cv.setUint32(24, e.claimedSize, true);
      cv.setUint16(28, nameBytes.byteLength, true);
      cv.setUint32(42, localOffset, true);
      cdfh.set(nameBytes, 46);
      push(cdfh, cd);
    }
    const cdSize = cd.reduce((s, b) => s + b.byteLength, 0);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, offset, true);
    const total = offset + cdSize + 22;
    const out = new Uint8Array(total);
    let pos = 0;
    for (const b of [...parts, ...cd, eocd]) { out.set(b, pos); pos += b.byteLength; }
    return out;
  };

  const archive = makeDeflateZip([
    { name: "a.xml", raw: new Uint8Array(64 * 1024).fill(0x41), claimedSize: 16 },
    { name: "b.xml", raw: new Uint8Array(64 * 1024).fill(0x42), claimedSize: 16 },
  ]);
  const smallEntryCap = readZip(archive, { maxEntryBytes: 32 * 1024, maxTotalBytes: 200 * 1024 });
  assert.equal(smallEntryCap.size("a.xml"), 16);
  await assert.rejects(smallEntryCap.bytes("a.xml"), /解压后太大/);

  const smallTotalCap = readZip(archive, { maxEntryBytes: 80 * 1024, maxTotalBytes: 100 * 1024 });
  assert.equal((await smallTotalCap.bytes("a.xml"))?.byteLength, 64 * 1024);
  await assert.rejects(smallTotalCap.bytes("b.xml"), /解压后太大/);
});
