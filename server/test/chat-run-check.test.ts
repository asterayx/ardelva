// 对话显示运行中时向服务器核对任务状态：漏收结束事件能恢复，真的还在运行、网络出错、状态已经更新过都不动
import { test } from "node:test";
import assert from "node:assert/strict";

const g = globalThis as Record<string, unknown>;
const mem = new Map<string, string>();
g.localStorage ??= { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
g.sessionStorage ??= g.localStorage;

const { API } = await import("../web/lib/api");
const { useStore } = await import("../web/lib/store");
const { checkRun, useOutbox } = await import("../web/lib/outbox");

const conversation = { id: "c", title: "c", createdAt: 1, updatedAt: 1 };
const running = (logId = "r1") => ({ convId: "c", logId, state: "running", step: 0, pending: [], calls: [], results: {}, updatedAt: 1 }) as never;
const message = (id: string, role: string, text: string) => ({ id, role, text, toolCalls: [] }) as never;
const page = (run: unknown, messages: unknown[] = []) => ({ conversation, messages, run }) as never;

/// 每次核对前：本机认为 c 还在运行，只有用户那一条消息
function start() {
  useOutbox.setState({ items: [] });
  useStore.setState({ conversations: [], messages: { c: [message("u", "user", "问题")] }, runs: {} });
  useStore.getState().setRun("c", running());
  const calls: number[] = [];
  return calls;
}

test("服务器已经没有任务：重读对话，清掉运行状态并补上回答", async () => {
  const calls = start();
  const done = [message("u", "user", "问题"), message("a", "assistant", "回答")];
  API.conversationPage = (async (_id: string, limit: number) => { calls.push(limit); return page(null, limit === 1 ? done.slice(-1) : done); }) as never;
  await checkRun("c");
  assert.equal(calls[0], 1, "先只取一条");
  assert.equal(calls.length, 2, "确认结束后才读完整的一页");
  assert.equal(useStore.getState().runs.c, null);
  assert.deepEqual(useStore.getState().messages.c.map((m) => m.id), ["u", "a"]);
});

test("服务器上还在运行：不重读，不动运行状态", async () => {
  const calls = start();
  const before = useStore.getState().runs.c;
  API.conversationPage = (async (_id: string, limit: number) => { calls.push(limit); return page(running()); }) as never;
  await checkRun("c");
  assert.deepEqual(calls, [1]);
  assert.equal(useStore.getState().runs.c, before);
});

test("本机没有显示运行中：不发请求", async () => {
  const calls = start();
  useStore.getState().setRun("c", null);
  API.conversationPage = (async () => { calls.push(0); return page(null); }) as never;
  await checkRun("c");
  assert.deepEqual(calls, []);
});

test("网络出错不算结束", async () => {
  start();
  const before = useStore.getState().runs.c;
  API.conversationPage = (async () => { throw new Error("offline"); }) as never;
  await assert.rejects(checkRun("c"));
  assert.equal(useStore.getState().runs.c, before);
});

test("核对期间下一轮已经开始：不把新的任务清掉", async () => {
  const calls = start();
  const next = running("r2");
  API.conversationPage = (async (_id: string, limit: number) => {
    calls.push(limit);
    // 请求在路上时：上一轮结束、下一轮开始的事件都到了
    useStore.getState().setRun("c", null);
    useStore.getState().setRun("c", next);
    return page(null);
  }) as never;
  await checkRun("c");
  assert.deepEqual(calls, [1]);
  assert.equal(useStore.getState().runs.c, next);
});

test("发送回执还在路上：不核对", async () => {
  const calls = start();
  useOutbox.setState({ items: [{ convId: "c", message: message("u2", "user", "下一条"), fresh: false, sending: true }] });
  API.conversationPage = (async () => { calls.push(0); return page(null); }) as never;
  await checkRun("c");
  assert.deepEqual(calls, []);
  assert.ok(useStore.getState().runs.c);
});

test("排队等上一轮结束的消息不挡核对", async () => {
  const calls = start();
  useOutbox.setState({ items: [{ convId: "c", message: message("u2", "user", "下一条"), fresh: false, sending: true, waiting: true }] });
  API.conversationPage = (async (_id: string, limit: number) => { calls.push(limit); return page(null, [message("u", "user", "问题")]); }) as never;
  await checkRun("c");
  assert.equal(calls.length, 2);
  assert.equal(useStore.getState().runs.c, null);
});
