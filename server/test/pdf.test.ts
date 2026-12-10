// 服务器导出 PDF：笔记整理成排版页要的数据（容器里的部分在 selfhost-e2e 里测）
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPrintJob, pdfFileName, PRINT_ORIGIN } from "../src/notes/pdf";

test("buildPrintJob：嵌入展开、图片写成文件、表格原样、去掉属性和查询块", async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const content = "---\ntags: [a]\n---\n正文 [[客户|客户背景]] %%备注%%\n\n![[客户]]\n\n![[图.png]]\n\n![[图.png|300]]\n\n| a | b |\n| - | - |\n| 2 | =A2*3 |\n\n```tasks\nnot done\n```\n";
  const reads: string[] = [];
  const { job, files } = await buildPrintJob({
    content, path: "项目/方案.md", updated: 123, today: "2026-12-06",
    paths: ["项目/方案.md", "项目/客户.md", "附件/图.png"],
    read: async (p) => { reads.push(p); return p === "项目/客户.md" ? "# 客户\n\n老牌工厂" : null; },
    readBlob: async (p) => (p === "附件/图.png" ? png : null),
  });
  assert.equal(job.title, "方案");
  assert.equal(job.path, "项目/方案.md");
  assert.equal(job.updated, 123);
  assert.equal(job.today, "2026-12-06");
  assert.match(job.md, /^# 方案\n/);
  assert.match(job.md, /正文 客户背景 \n/);
  assert.match(job.md, /### 客户\n\n老牌工厂/);
  assert.ok(!job.md.includes("tags") && !job.md.includes("备注") && !job.md.includes("```tasks"));
  assert.match(job.md, /\| 2 \| =A2\*3 \|/);
  // 同一张图只写一次
  assert.equal(files.length, 1);
  assert.equal(files[0].name, "img-1.png");
  assert.deepEqual(files[0].data, png);
  assert.ok(job.md.includes(`![图.png](${PRINT_ORIGIN}/_job/img-1.png)`));
  assert.ok(job.md.includes(`![w=300](${PRINT_ORIGIN}/_job/img-1.png)`));
  assert.deepEqual(reads, ["项目/客户.md"]);
});

test("pdfFileName：去掉文件名里不能用的字符", () => {
  assert.equal(pdfFileName("周报 / 12 月:总结", "a/b.md"), "周报 12 月 总结.pdf");
  assert.equal(pdfFileName("", "笔记/会议记录.md"), "会议记录.pdf");
});
