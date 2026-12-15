import { test } from "node:test";
import assert from "node:assert/strict";
import { chatDocumentKey, processChatAttachment } from "../src/attach/chat";
import { readAttachmentTool } from "../src/tools/attachments";
import { makeFile } from "../src/export";
import type { Attachment } from "../src/protocol";
import { truncate, type ToolContext } from "../src/tool";
import { Runner, type RunHost } from "../src/runner";
import { convert as openAI } from "../src/llm/openai";
import { convert as anthropic } from "../src/llm/anthropic";
import type { ChatMessage, Provider } from "../src/types";
import { makePDF } from "./fixtures.mjs";

const encode = (data: Uint8Array | string) => typeof data === "string" ? new TextEncoder().encode(data) : data;

function chat() {
  const blobs = new Map<string, Uint8Array>();
  const reads: string[] = [];
  const bucket = {
    async put(key: string, data: string | Uint8Array) { blobs.set(key, encode(data)); },
  } as unknown as R2Bucket;
  const files: Attachment[] = [];
  const userId = "U";
  const ctx = {
    userId, env: { FILES: bucket }, attachments: () => files,
    async readBlob(key: string) { reads.push(key); return blobs.get(key) ?? null; },
  } as ToolContext;
  async function upload(name: string, data: string | Uint8Array) {
    const id = crypto.randomUUID();
    const a = await processChatAttachment(encode(data), name, "application/octet-stream", {
      newId: () => id, sandbox: () => null,
      async put(name, data) {
        const key = `u/U/att/${id}/${name}`;
        blobs.set(key, encode(data));
        return key;
      },
    }, bucket, userId);
    files.push(a);
    return a;
  }
  const read = async (args: Record<string, unknown> = {}) => {
    const { text } = await readAttachmentTool.run!(args, ctx);
    assert.equal(text, truncate(text));
    return text;
  };
  return { blobs, files, reads, upload, read };
}

test("read_attachment：当前对话按 ID 区分重名文件，只接受本用户上传的附件", async () => {
  const { read, files, reads, upload } = chat();
  const a = await upload("同名.txt", "首次上传");
  const b = await upload("同名.txt", "第二次上传");
  files.push({ ...a, id: "foreign", fileKey: "u/OTHER/att/id/x", textKey: null },
    { ...a, id: "note", textKey: "u/U/notes-x/id/x", fileKey: null });
  const list = await read();
  assert.ok(list.indexOf(b.id) < list.indexOf(a.id));
  assert.doesNotMatch(list, /foreign|note/);
  assert.match(await read({ filename: "同名.txt" }), /多个同名附件/);
  for (const id of ["foreign", "note", "unrelated", a.fileKey]) {
    await assert.rejects(read({ attachment_id: id }), /当前对话中找不到/);
  }
  assert.equal(reads.length, 0);
  assert.match(await read({ attachment_id: b.id }), /第二次上传/);
  files.splice(1, 1);
  await assert.rejects(read({ attachment_id: b.id }), /找不到/);
  assert.match(await read({ filename: "同名.txt" }), /首次上传/);
});

test("read_attachment：长文本原件超过 20 万字符，按工具返回的 offset 逐字读完并搜索末尾", async () => {
  const { read, upload } = chat();
  const content = "文".repeat(17999) + "📝" + "长段落\n".repeat(49000) + "末尾标志";
  const a = await upload("会议记录.txt", content);
  let offset = 0;
  for (let i = 0; i < 20; i++) {
    const text = await read({ attachment_id: a.id, offset });
    const next = /用 offset=(\d+) 继续读/.exec(text);
    const end = next ? Number(next[1]) : content.length;
    assert.ok(end > offset && end - offset <= 18000);
    assert.ok(text.includes(`第 ${offset}–${end} 字）\n\n${content.slice(offset, end)}\n`));
    offset = end;
    if (!next) break;
  }
  assert.equal(offset, content.length);
  assert.match(await read({ query: "末尾标志" }), /第 49001 行 .*末尾标志/);
});

test("read_attachment：Word 章段、PPT 页码、Excel 超过 2000 行的范围和搜索使用完整缓存", async () => {
  const { upload, read, reads } = chat();
  await upload("报告.docx", makeFile("docx", { title: "报告", content: "# 简介\n\n前言\n\n# 交付\n\n最终期限" }).bytes);
  await upload("演示.pptx", makeFile("pptx", { title: "演示", content: "", slides: [
    { title: "首张", bullets: ["介绍"] }, { title: "尾页", bullets: ["验收结果"] },
  ] }).bytes);
  const rows = Array.from({ length: 2200 }, (_, i) => ["甲".repeat(100), `第${i + 1}笔`]);
  await upload("明细.xlsx", makeFile("xlsx", { title: "清单", content: "", sheets: [{ name: "订单", rows }] }).bytes);
  const section = await read({ filename: "报告.docx", section: "交付" });
  assert.match(section, /最终期限/);
  assert.doesNotMatch(section, /前言/);
  assert.match(await read({ filename: "报告.docx", paragraphs: "4" }), /最终期限/);
  assert.match(await read({ filename: "演示.pptx", query: "验收" }), /pages=2/);
  assert.doesNotMatch(await read({ filename: "演示.pptx", pages: "2" }), /首张/);
  assert.match(await read({ filename: "明细.xlsx", query: "第2200笔" }), /订单!B2200/);
  const last = await read({ filename: "明细.xlsx", sheet: "订单", rows: "2200", columns: "B" });
  assert.match(last, /B2200=第2200笔/);
  assert.doesNotMatch(last, /甲/);
  assert.ok(reads.every(key => key.endsWith("/document-v1.json")));
});

test("read_attachment：旧 PDF 或缓存损坏时重建，缺失原件只展示明确标注的预览", async () => {
  const { upload, read, blobs, reads } = chat();
  const a = await upload("合同.pdf", makePDF(["First page contains the title and header", "Last page includes the delivery schedule"]));
  const key = chatDocumentKey(a, "U")!;
  blobs.delete(key);
  assert.match(await read({ filename: "合同.pdf", query: "DELIVERY" }), /pages=2/);
  assert.ok(blobs.has(key));
  await read({ filename: "合同.pdf", pages: "1" });
  assert.equal(reads.filter(k => k === a.fileKey).length, 1);
  blobs.set(key, encode("invalid"));
  assert.match(await read({ filename: a.filename, pages: 2 }), /delivery schedule/);
  blobs.delete(key);
  blobs.delete(a.fileKey!);
  assert.match(await read({ filename: a.filename }), /仅能读取已保存的预览/);
});

test("普通对话：OpenAI 和 Anthropic 只内联长附件预览，小 PDF 保留原生输入", async () => {
  const { upload, blobs } = chat();
  const doc = await upload("长.txt", "文".repeat(5999) + "📝末尾");
  const small = await upload("短.pdf", makePDF(["A short report with one ordinary paragraph."]));
  const large = await upload("长.pdf", makePDF(Array(15).fill("abcdefgh".repeat(100)), 8000));
  const runner = new Runner({
    userId: () => "U", readBlob: async (k: string) => blobs.get(k) ?? null,
  } as RunHost);
  const history = [{ role: "user", text: "核对附件", attachments: [doc, small, large] }] as ChatMessage[];
  const cache = await runner["attachmentCache"](history, new Map(), { format: "anthropic" } as Provider);
  assert.ok(cache.base64(small.fileKey!));
  assert.equal(cache.base64(large.fileKey!), undefined);
  const open = await runner["attachmentCache"](history, new Map(), { format: "openai" } as Provider);
  assert.equal(open.base64(small.fileKey!), undefined);
  for (const text of [JSON.stringify(anthropic(history, cache)), JSON.stringify(openAI(history, open, true))]) {
    assert.ok(text.includes("attachment_id=" + doc.id));
    assert.ok(text.includes("attachment_id=" + large.id));
    assert.doesNotMatch(text, /末尾|\\ud83d/i);
  }
});
