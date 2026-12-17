// 对话列表分页读的过程中：WebSocket 到的任务事件不被旧的一页、旧的重连快照盖住；列表读完才算「完整」
import { test } from "node:test";
import assert from "node:assert/strict";

const g = globalThis as Record<string, unknown>;
const mem = new Map<string, string>();
g.localStorage ??= { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
g.sessionStorage ??= g.localStorage;

const { API } = await import("../web/lib/api");
const { useStore, runClock } = await import("../web/lib/store");

const conv = (id: string, run: unknown = null) => ({ id, title: id, preview: "", createdAt: 1, updatedAt: 1, run }) as never;
const running = (convId: string) => ({ convId, state: "running", step: 0, pending: [], calls: [], results: {}, updatedAt: 1 }) as never;

test("分页期间到的任务事件比快照新：读完后用重连快照时不盖住", async () => {
  useStore.setState({ conversations: [], runs: {}, listLoaded: false, listComplete: false });
  const gates: (() => void)[] = [];
  const pages = [{ conversations: [conv("a", running("a")), conv("b")], next: "p2" }, { conversations: [conv("c")], next: null }];
  let n = 0;
  API.conversationsPage = (async () => { const page = pages[n++]; await new Promise<void>((r) => gates.push(r)); return page; }) as never;

  const since = runClock();
  const loading = useStore.getState().loadList();
  // 第一页还在路上：a 的任务结束了，b 开始了一个
  useStore.getState().setRun("a", null);
  useStore.getState().setRun("b", running("b"));
  gates.shift()!();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(useStore.getState().listLoaded, true, "第一页到了就能显示");
  assert.equal(useStore.getState().listComplete, false, "还有一页：不算读完");
  assert.equal(useStore.getState().runs.a, null, "这一页是事件之前取的，不能把 a 改回运行中");
  assert.ok(useStore.getState().runs.b);
  gates.shift()!();
  await loading;
  assert.equal(useStore.getState().listComplete, true);

  // 重连时的快照（a 在运行、b 没有）比这两个事件旧
  useStore.getState().setRuns([running("a")], since);
  assert.equal(useStore.getState().runs.a, null);
  assert.ok(useStore.getState().runs.b, "快照之后才开始的任务不能被清掉");
  assert.equal(useStore.getState().conversations.find((c) => c.id === "a")?.run, null);
});

test("没有更新的事件时，快照照常生效（结束了的任务清掉）", () => {
  useStore.setState({ conversations: [conv("x", running("x"))], runs: { x: running("x") } });
  useStore.getState().setRuns([running("y")]);
  assert.equal(useStore.getState().runs.x, null);
  assert.ok(useStore.getState().runs.y);
});
