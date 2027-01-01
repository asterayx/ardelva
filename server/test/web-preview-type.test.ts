// 网页点附件：能直接看又不会运行脚本的（图片、PDF、音视频、纯文本）在新标签页预览，其他的下载
import { test } from "node:test";
import assert from "node:assert/strict";

const g = globalThis as Record<string, unknown>;
const mem = new Map<string, string>();
g.localStorage ??= { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
g.sessionStorage ??= g.localStorage;
const { previewType } = await import("../web/lib/api");

test("按服务器给的类型判断；纯文本补上 UTF-8", () => {
  assert.equal(previewType("application/pdf", "a.bin"), "application/pdf");
  assert.equal(previewType("image/png", "x"), "image/png");
  assert.equal(previewType("text/plain", "a.txt"), "text/plain; charset=utf-8");
  assert.equal(previewType("text/plain; charset=gbk", "a.txt"), "text/plain; charset=gbk");
});

test("没有类型或是 octet-stream：按扩展名判断", () => {
  assert.equal(previewType("", "纪要.TXT"), "text/plain; charset=utf-8");
  assert.equal(previewType("application/octet-stream", "海报.jpg"), "image/jpeg");
  assert.equal(previewType("", "录音.m4a"), "audio/mp4");
  assert.equal(previewType("", "报告.pdf"), "application/pdf");
});

test("会运行脚本或浏览器显示不了的：下载", () => {
  for (const [type, name] of [["image/svg+xml", "a.svg"], ["text/html", "a.html"], ["", "a.svg"], ["", "a.html"], ["", "报价.xlsx"], ["", "合同.docx"], ["", "无扩展名"], ["application/xml", "a.xml"]])
    assert.equal(previewType(type, name), null, `${type} ${name}`);
});
