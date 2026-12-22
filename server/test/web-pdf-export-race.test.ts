// 网页的后台导出 PDF（web/lib/pdfExports.ts）：生成得快时，结果的推送会比提交的返回先到，不能退回「生成中」一直转圈
import { test } from "node:test";
import assert from "node:assert/strict";

const g = globalThis as Record<string, unknown>;
const mem = new Map<string, string>();
g.localStorage ??= { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
g.sessionStorage ??= g.localStorage;
const tips: string[] = [];
const el = () => ({ setAttribute() {}, appendChild() {}, remove() {}, set textContent(v: string) { tips.push(v); }, set className(_: string) {}, onclick: null });
g.document ??= { createElement: el, body: { appendChild() {} }, documentElement: {} };

const { usePdfExports, PdfExportsAPI } = await import("../web/lib/pdfExports");

const job = (id: string, status: "pending" | "running" | "done" | "error", more = {}) =>
  ({ id, noteId: "N", path: "a.md", title: "a", status, created: 1, ...more }) as never;

/// 提交的返回放行之前，先把服务器推来的事件交给页面
function answerAfter(events: unknown[], response: unknown) {
  g.fetch = async () => {
    for (const e of events) usePdfExports.getState().set(e as never);
    return new Response(JSON.stringify(response), { status: 200, headers: { "content-type": "application/json" } });
  };
}

test("失败的推送比提交的返回先到：显示失败、提示一次，不再显示「生成中」", async () => {
  usePdfExports.setState({ byNote: {} }); tips.length = 0;
  answerAfter([job("J1", "pending"), job("J1", "error", { error: "生成 PDF 失败，请稍后再试" })], { job: job("J1", "pending") });
  const got = await PdfExportsAPI.submit("N");
  assert.equal(got?.status, "error");
  assert.equal(usePdfExports.getState().byNote.N.status, "error", "不能被提交返回的「生成中」盖掉");
  assert.equal(tips.length, 1); assert.match(tips[0], /生成 PDF 失败，请稍后再试$/);
});

test("完成的推送比提交的返回先到：交给调用方下载，不再另外提示", async () => {
  usePdfExports.setState({ byNote: {} }); tips.length = 0;
  answerAfter([job("J2", "done", { name: "a.pdf" })], { job: job("J2", "pending") });
  const got = await PdfExportsAPI.submit("N");
  assert.equal(got?.status, "done");
  assert.equal(usePdfExports.getState().byNote.N.status, "done");
  assert.deepEqual(tips, []);
});

test("正常顺序：先返回「生成中」，之后推来失败，提示一次", async () => {
  usePdfExports.setState({ byNote: {} }); tips.length = 0;
  answerAfter([], { job: job("J3", "pending") });
  assert.equal((await PdfExportsAPI.submit("N"))?.status, "pending");
  usePdfExports.getState().set(job("J3", "running"));
  usePdfExports.getState().set(job("J3", "error", { error: "超时" }));
  usePdfExports.getState().set(job("J3", "error", { error: "超时" }));
  assert.equal(usePdfExports.getState().byNote.N.status, "error");
  assert.equal(tips.length, 1); assert.match(tips[0], /超时$/);
});
