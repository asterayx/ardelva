// 对话列表分页读的过程中：WebSocket 到的任务事件不被旧的一页、旧的重连快照盖住；列表读完才算「完整」
import { test } from "node:test";
import assert from "node:assert/strict";

const g = globalThis as Record<string, unknown>;
const mem = new Map<string, string>();
g.localStorage ??= { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
g.sessionStorage ??= g.localStorage;

const { API } = await import("../web/lib/api");
const { useStore, runClock, LIST_RETRIES } = await import("../web/lib/store");
LIST_RETRIES.splice(0, LIST_RETRIES.length, 1, 1);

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

const msg = (id: string, text: string) => ({ id, role: "assistant", text, createdAt: 2, toolCalls: [] }) as never;

test("对话详情还在路上时回答到了、任务结束了：旧的详情回来不能把回答盖没、把任务改回运行中", async () => {
  useStore.setState({ conversations: [conv("a", running("a"))], runs: { a: running("a") }, messages: {}, more: {} });
  let release!: () => void;
  // 服务器给详情时任务还在跑，一条消息都没有
  API.conversationPage = (async () => { await new Promise<void>((r) => { release = r; }); return { conversation: conv("a"), messages: [], run: running("a"), more: false }; }) as never;
  const since = runClock();
  const detail = useStore.getState().loadConversation("a");
  await new Promise((r) => setTimeout(r, 0));
  useStore.getState().upsertMessage("a", msg("m1", "完整的回答"));
  useStore.getState().setRun("a", null);
  release();
  await detail;
  // 重连时的任务快照这时候才用上
  useStore.getState().setRuns([running("a")], since);
  assert.equal(useStore.getState().runs.a, null);
  assert.deepEqual(useStore.getState().messages.a.map((m) => m.text), ["完整的回答"]);
});

test("详情请求期间改了、删了的消息：以事件为准；没有新事件时照常用详情", async () => {
  useStore.setState({ conversations: [conv("b")], runs: {}, messages: {}, more: {} });
  let release!: () => void;
  API.conversationPage = (async () => { await new Promise<void>((r) => { release = r; }); return { conversation: conv("b"), messages: [msg("m1", "半截"), msg("m2", "要撤掉的")], run: running("b"), more: false }; }) as never;
  const detail = useStore.getState().loadConversation("b");
  await new Promise((r) => setTimeout(r, 0));
  useStore.getState().upsertMessage("b", msg("m1", "半截补全了"));
  useStore.getState().removeMessage("b", "m2");
  release();
  await detail;
  assert.deepEqual(useStore.getState().messages.b.map((m) => m.text), ["半截补全了"]);
  assert.ok(useStore.getState().runs.b, "任务状态这期间没有事件：用详情里的");

  // 详情比更早取的重连快照新：快照回头不能把它盖掉
  const since = runClock();
  API.conversationPage = (async () => ({ conversation: conv("b"), messages: [msg("m1", "半截补全了")], run: null, more: false })) as never;
  await useStore.getState().loadConversation("b");
  useStore.getState().setRuns([running("b")], since);
  assert.equal(useStore.getState().runs.b, null);
});

test("第二页一直读不到：不抛错，第一页留着，标成失败（等列表的地方不再等）；之后读成功就恢复", async () => {
  useStore.setState({ conversations: [], runs: {}, listLoaded: false, listComplete: false, listFailed: false });
  let calls = 0;
  API.conversationsPage = (async (_n: number, cursor: string | null) => {
    calls += 1;
    if (cursor) throw new Error("offline");
    return { conversations: [conv("a")], next: "p2" };
  }) as never;
  await useStore.getState().loadList();
  assert.equal(calls, 4, "第一页 1 次，第二页试 3 次");
  const s = useStore.getState();
  assert.deepEqual([s.listLoaded, s.listComplete, s.listFailed], [true, false, true]);
  assert.deepEqual(s.conversations.map((c) => c.id), ["a"]);

  API.conversationsPage = (async (_n: number, cursor: string | null) => cursor ? { conversations: [conv("old")], next: null } : { conversations: [conv("a")], next: "p2" }) as never;
  await useStore.getState().loadList();
  const t = useStore.getState();
  assert.deepEqual([t.listComplete, t.listFailed], [true, false]);
  assert.deepEqual(t.conversations.map((c) => c.id).sort(), ["a", "old"]);
});

test("偶尔失败一次：重试后接着读完，不算失败", async () => {
  useStore.setState({ conversations: [], runs: {}, listLoaded: false, listComplete: false, listFailed: false });
  let failedOnce = false;
  API.conversationsPage = (async () => { if (!failedOnce) { failedOnce = true; throw new Error("blip"); } return { conversations: [conv("a")], next: null }; }) as never;
  await useStore.getState().loadList();
  assert.deepEqual([useStore.getState().listComplete, useStore.getState().listFailed], [true, false]);
});

test("重连快照已确认结束：之前发出的详情请求不能恢复旧任务", async () => {
  const id = "reconnected";
  useStore.setState({ conversations: [conv(id, running(id))], runs: { [id]: running(id) } });
  API.conversationPage = (async () => ({ conversation: conv(id), messages: [], run: running(id), more: false })) as never;
  const loading = useStore.getState().loadConversation(id);
  useStore.getState().setRuns([]);
  await loading;
  assert.equal(useStore.getState().runs[id], null);
  assert.equal(useStore.getState().conversations[0].run, null);
});
