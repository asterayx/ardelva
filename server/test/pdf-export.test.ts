// 后台导出 PDF（src/notes/pdfexports.ts）：提交、排队生成、下载、内容没变时复用、过期标记、失败重试
import { test } from "node:test";
import assert from "node:assert/strict";
import { NotesService, type NotesDeps } from "../src/notes/index";
import type { PdfExport } from "../src/notes/pdfexports";
import type { PrintJob } from "../src/notes/pdf";
import { fakeSql } from "./memory-helpers";

function fakeBucket() {
  const m = new Map<string, Uint8Array>();
  const bucket = {
    put: async (k: string, data: Uint8Array) => { m.set(k, new Uint8Array(data)); },
    get: async (k: string) => { const v = m.get(k); return v ? { size: v.byteLength, arrayBuffer: async () => v.buffer, body: new Blob([v as BlobPart]).stream() } : null; },
    delete: async (k: string | string[]) => { for (const x of Array.isArray(k) ? k : [k]) m.delete(x); },
  } as unknown as R2Bucket;
  return { m, bucket };
}

function setup(over: Partial<NotesDeps> = {}) {
  const b = fakeBucket();
  const events: PdfExport[] = [], finished: [PdfExport, string | null][] = [], jobs: PrintJob[] = [];
  let kicks = 0;
  let fail = 0;
  const notes = new NotesService({
    sql: fakeSql(), bucket: b.bucket, blobPrefix: () => "u/U/notes/", changed: () => undefined, index: async () => undefined, unindex: () => undefined,
    timeZone: () => "Asia/Shanghai", conversation: () => null,
    pdf: async (job) => {
      jobs.push(job);
      if (fail > 0) { fail--; return null; }
      return new TextEncoder().encode(`%PDF ${job.md}`);
    },
    pdfChanged: (j) => events.push(j),
    pdfFinished: (j, sid) => finished.push([j, sid]),
    pdfKick: () => { kicks++; },
    ...over,
  });
  notes.init();
  return { notes, b, events, finished, jobs, get kicks() { return kicks; }, failNext: (n: number) => { fail = n; } };
}

const http = (notes: NotesService, method: string, path: string, body?: unknown) => {
  const url = new URL(`https://x/api${path}`);
  const req = new Request(url, { method, body: body ? JSON.stringify(body) : undefined, headers: { "x-session-id": "S1" } });
  return notes.handleHTTP(req, url.pathname.replace(/^\/api\//, "").split("/"), url, "iPhone");
};

test("导出 PDF：提交后马上返回，后台生成，存到 R2，可以下载", async () => {
  const s = setup();
  const n = (await s.notes.saveMd({ path: "项目/方案.md", content: "# 方案\n\n第一版", baseRev: 0 }, "Mac")).note;
  const res = await http(s.notes, "POST", "/notes/pdf-export", { id: n.id });
  const { job } = await res.json() as { job: PdfExport };
  assert.equal(job.status, "pending");
  assert.equal(job.title, "方案");
  assert.equal(s.kicks, 1);
  assert.equal(s.jobs.length, 0, "提交时不等生成");

  await s.notes.pdfExports!.runDue();
  assert.deepEqual(s.events.map((e) => e.status), ["pending", "running", "done"]);
  const latest = (await (await http(s.notes, "GET", `/notes/pdf-export?id=${n.id}`)).json() as { job: PdfExport }).job;
  assert.equal(latest.status, "done");
  assert.equal(latest.stale, false);
  assert.equal(latest.name, "方案.pdf");
  assert.deepEqual(s.finished.map(([j, sid]) => [j.status, sid]), [["done", "S1"]]);
  assert.deepEqual([...s.b.m.keys()], [`u/U/exports/${job.id}.pdf`]);

  const file = await http(s.notes, "GET", `/notes/pdf-export/${job.id}/file`);
  assert.equal(file.status, 200);
  assert.match(file.headers.get("content-disposition") ?? "", /%E6%96%B9%E6%A1%88\.pdf/);
  assert.match(await file.text(), /^%PDF # 方案/);
});

test("导出 PDF：内容没变时直接给上次的；改了以后标成过期，重新导出只留最新一份", async () => {
  const s = setup();
  await s.notes.saveMd({ path: "附录.md", content: "附录原文", baseRev: 0 }, "Mac");
  let n = (await s.notes.saveMd({ path: "方案.md", content: "# 方案\n\n![[附录]]", baseRev: 0 }, "Mac")).note;
  const read = () => s.notes.read({ id: n.id });
  const first = s.notes.pdfExports!.submit({ ...n, title: "方案", content: read().content! }, "S1");
  await s.notes.pdfExports!.runDue();
  assert.equal(s.jobs.length, 1);
  assert.match(s.jobs[0].md, /附录原文/);

  // 什么都没改：同一份，不再生成
  const again = s.notes.pdfExports!.submit({ ...n, title: "方案", content: read().content! }, "S1");
  assert.equal(again.id, first.id);
  assert.equal(again.status, "done");
  assert.equal(s.kicks, 1);

  // 嵌入的页面改了：过期
  const a = s.notes.read({ path: "附录.md" }).note;
  await s.notes.saveMd({ id: a.id, path: a.path, content: "附录新的", baseRev: a.rev }, "Mac");
  assert.equal(s.notes.pdfExports!.latest(n.id)!.stale, true);

  // 重新导出：新的一份，旧文件删掉
  n = read().note;
  const second = s.notes.pdfExports!.submit({ ...n, title: "方案", content: read().content! }, "S1");
  assert.notEqual(second.id, first.id);
  // 生成中再点一次：还是那个任务
  assert.equal(s.notes.pdfExports!.submit({ ...n, title: "方案", content: read().content! }, "S1").id, second.id);
  await s.notes.pdfExports!.runDue();
  assert.match(s.jobs[1].md, /附录新的/);
  assert.deepEqual([...s.b.m.keys()], [`u/U/exports/${second.id}.pdf`]);
  assert.equal(s.notes.pdfExports!.latest(n.id)!.stale, false);

  // 内容没改，但要求重新生成（比如改了品牌）：新的一份，旧文件删掉
  const third = s.notes.pdfExports!.submit({ ...n, title: "方案", content: read().content! }, "S1", true);
  assert.notEqual(third.id, second.id);
  await s.notes.pdfExports!.runDue();
  assert.equal(s.jobs.length, 3);
  assert.deepEqual([...s.b.m.keys()], [`u/U/exports/${third.id}.pdf`]);
});

test("导出 PDF：用提交时的内容；生成失败自动再试一次，还失败就报错", async () => {
  const s = setup();
  const n = (await s.notes.saveMd({ path: "方案.md", content: "# 方案\n\n提交时", baseRev: 0 }, "Mac")).note;
  s.notes.pdfExports!.submit({ ...n, title: "方案", content: "# 方案\n\n提交时" }, "S1");
  await s.notes.saveMd({ id: n.id, path: n.path, content: "# 方案\n\n提交后又改了", baseRev: n.rev }, "Mac");
  s.failNext(1);
  await s.notes.pdfExports!.runDue();
  assert.equal(s.jobs.length, 2, "失败一次后再试");
  assert.match(s.jobs[1].md, /提交时/);
  const done = s.notes.pdfExports!.latest(n.id)!;
  assert.equal(done.status, "done");
  assert.equal(done.stale, true, "提交后又改过");

  const n2 = s.notes.read({ id: n.id });
  s.notes.pdfExports!.submit({ ...n2.note, title: "方案", content: n2.content! }, null);
  s.failNext(2);
  await s.notes.pdfExports!.runDue();
  const err = s.notes.pdfExports!.latest(n.id)!;
  assert.equal(err.status, "error");
  assert.equal(err.error, "生成 PDF 失败，请稍后再试");
  assert.deepEqual(s.finished.at(-1)!.map((x) => (typeof x === "object" && x ? (x as PdfExport).status : x)), ["error", null]);
  // 失败的任务不挡新的
  const retry = s.notes.pdfExports!.submit({ ...n2.note, title: "方案", content: n2.content! }, null);
  assert.equal(retry.status, "pending");
});

test("导出 PDF：没有沙盒时返回 503（网页退回浏览器打印）", async () => {
  const s = setup({ pdf: undefined });
  const n = (await s.notes.saveMd({ path: "a.md", content: "x", baseRev: 0 }, "Mac")).note;
  const res = await http(s.notes, "POST", "/notes/pdf-export", { id: n.id });
  assert.equal(res.status, 503);
});

test('PDF view snapshot is frozen; changing only table data invalidates cached PDF', async () => {
  const { TablesService } = await import('../src/tables');
  const { tableViewSpec, viewSource } = await import('../src/views/protocol');
  const tables = new TablesService({ sql: fakeSql(), changed() {}, timeZone: () => 'Asia/Shanghai', note: () => null, findNote: () => null, searchNotes: () => [] });
  tables.init();
  const table = tables.createTable({ name: 'Demo', columns: [{ name: 'Name', type: 'text' }] });
  tables.insertRows(table.id, [{ Name: 'Before' }]);
  const s = setup({ view: async spec => tables.view(spec), viewVersion: () => String(tables.seq()) });
  const n = (await s.notes.saveMd({ path: 'view.md', content: viewSource(tableViewSpec(table.id)), baseRev: 0 }, 'test')).note;
  await http(s.notes, 'POST', '/notes/pdf-export', { id: n.id });
  await s.notes.pdfExports!.runDue();
  assert.match(s.jobs[0].md, /Before/);
  assert.doesNotMatch(s.jobs[0].md, /```view/);
  tables.insertRows(table.id, [{ Name: 'After' }]);
  const latest = await (await http(s.notes, 'GET', `/notes/pdf-export?id=${n.id}`)).json() as { job: PdfExport };
  assert.equal(latest.job.stale, true);
  assert.doesNotMatch(s.jobs[0].md, /After/);
  await http(s.notes, 'POST', '/notes/pdf-export', { id: n.id });
  await s.notes.pdfExports!.runDue();
  assert.match(s.jobs[1].md, /After/);
});
