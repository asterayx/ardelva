// 回复、.md 文件里写到的文件名对应到对话里的文件（web/lib/chatFiles.ts）
import { test } from "node:test";
import assert from "node:assert/strict";
import { filePreviewKind, fileRef, findFile, isMarkdownFile } from "../web/lib/chatFiles";

const o = "https://demo.example.com";

test("编出来的下载路径认得出是哪个文件", () => {
  for (const href of ["报告.pdf", "./output/报告.pdf", "/output/报告.pdf", "sandbox:/mnt/data/报告.pdf", "file:///workspace/output/报告.pdf",
    "attachment:报告.pdf", o + "/files/报告.pdf?download=1", encodeURI("output/报告.pdf")]) assert.equal(fileRef(href, o), "报告.pdf", href);
});

test("网站、站内页面、没有地址的不是文件", () => {
  for (const href of [undefined, "", "#", "#user-content-fn-1", "https://example.com/a.pdf", "//example.com/a.pdf", "mailto:a@b.c", "/notes/abc.md",
    "/tables/tb_1", "/api/blobs/x.png", "data:image/png;base64,AA"]) assert.equal(fileRef(href, o), null, String(href));
});

test("同名的取最新一份；译文.md 能找到以前生成的译文.md.txt", () => {
  const files = [{ id: "1", filename: "图1.svg" }, { id: "2", filename: "译文.md.txt" }, { id: "3", filename: "图1.svg" }];
  assert.equal(findFile("图1.SVG", files)?.id, "3");
  assert.equal(findFile("译文.md", files)?.id, "2");
  assert.equal(findFile("报告.pdf", files), undefined);
  assert.deepEqual(["a.md", "a.MD.txt", "a.markdown", "a.txt", "md"].map(isMarkdownFile), [true, true, true, false, false]);
});

test("对话文件面板按文件名和 MIME 分类预览方式", () => {
  assert.equal(filePreviewKind("总结.md"), "markdown");
  assert.equal(filePreviewKind("demo.html"), "html");
  assert.equal(filePreviewKind("chart.svg"), "image");
  assert.equal(filePreviewKind("photo.PNG"), "image");
  assert.equal(filePreviewKind("报告.pdf"), "document");
  assert.equal(filePreviewKind("汇报.pptx"), "document");
  assert.equal(filePreviewKind("合同.docx"), "office");
  assert.equal(filePreviewKind("明细.xlsx"), "office");
  assert.equal(filePreviewKind("录音.mp3"), "audio");
  assert.equal(filePreviewKind("录屏.mp4"), "video");
  assert.equal(filePreviewKind("data.json"), "text");
  assert.equal(filePreviewKind("notes", "text/plain"), "text");
  assert.equal(filePreviewKind("archive.zip"), "unsupported");
});
