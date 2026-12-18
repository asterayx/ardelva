// 对话详情：回执只认服务器这次真返回的消息；同一对话几个详情请求同时在路上时，按发出的先后算新旧
import { test } from "node:test";
import assert from "node:assert/strict";

const g = globalThis as Record<string, unknown>;
const mem = new Map<string, string>();
g.localStorage ??= { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
g.sessionStorage ??= g.localStorage;

const { API } = await import("../web/lib/api");
const { useStore, runClock } = await import("../web/lib/store");
const { useOutbox, loadConfirmed, failedMessage } = await import("../web/lib/outbox");

const conv = (id: string, run: unknown = null) => ({ id, title: id, preview: "", createdAt: 1, updatedAt: 1, run }) as never;
const running = (convId: string, queued: unknown[] = []) => ({ convId, state: "running", step: 0, pending: [], calls: [], results: {}, updatedAt: 1, queued }) as never;
const msg = (id: string, text: string, role = "user") => ({ id, role, text, createdAt: 2, toolCalls: [] }) as never;
const tick = () => new Promise((r) => setTimeout(r, 0));

/// 每次调用返回一个要手动放行的详情响应
function gated() {
  const calls: { answer(detail: unknown): void }[] = [];
  API.conversationPage = (() => new Promise((resolve) => calls.push({ answer: resolve }))) as never;
  return calls;
}
const detail = (id: string, messages: unknown[], run: unknown) => ({ conversation: conv(id), messages, run, more: false });

test("普通消息：详情在路上时本机先显示、随后发送失败，服务器没有这条：发件箱里留着", async () => {
  useStore.setState({ conversations: [conv("a")], runs: {}, messages: { a: [] }, more: {} });
  const calls = gated();
  const m = msg("u1", "还没送到的话");
  const entry = { convId: "a", message: m, fresh: false, sending: true };
  useOutbox.setState({ items: [entry] });
  const loading = loadConfirmed("a");
  await tick();
  useStore.getState().upsertMessage("a", m);      // 界面先显示
  failedMessage(entry, new Error("offline"));     // 发送失败
  calls[0].answer(detail("a", [], null));
  await loading;
  assert.deepEqual(useOutbox.getState().items.map((e) => e.message.id), ["u1"], "服务器没收到：不能当成已送达清掉");
  assert.equal(useOutbox.getState().items[0].error, "offline");
  assert.deepEqual(useStore.getState().messages.a.map((x) => x.id), ["u1"], "界面上这条还在，能重试");
});

test("排队消息：本机任务状态里先放了排队的这条、发送失败，服务器的任务里没有：发件箱里留着", async () => {
  const m = msg("q1", "排在后面的话");
  useStore.setState({ conversations: [conv("b")], runs: { b: running("b") }, messages: { b: [] }, more: {} });
  const calls = gated();
  const entry = { convId: "b", message: m, fresh: false, sending: false, error: "offline" };
  useOutbox.setState({ items: [entry] });
  const loading = loadConfirmed("b");
  await tick();
  useStore.getState().setRun("b", running("b", [m]));   // 详情发出后本机才放进排队
  calls[0].answer(detail("b", [], running("b")));
  await loading;
  assert.deepEqual(useOutbox.getState().items.map((e) => e.message.id), ["q1"]);
});

test("服务器这次确实返回了（消息里或排队里）：才从发件箱清掉", async () => {
  const a = msg("u2", "送到了"), b = msg("q2", "排上了");
  useStore.setState({ conversations: [conv("c")], runs: {}, messages: {}, more: {} });
  useOutbox.setState({ items: [{ convId: "c", message: a, fresh: false, sending: false }, { convId: "c", message: b, fresh: false, sending: false }] });
  API.conversationPage = (async () => detail("c", [a], running("c", [b]))) as never;
  await loadConfirmed("c");
  assert.deepEqual(useOutbox.getState().items, []);
});

test("两个详情请求按发出的顺序回来：后一个（任务已结束）不能被前一个判成过期", async () => {
  useStore.setState({ conversations: [conv("d")], runs: {}, messages: {}, more: {} });
  useOutbox.setState({ items: [] });
  const calls = gated();
  const first = useStore.getState().loadConversation("d");
  const second = useStore.getState().loadConversation("d");
  await tick();
  calls[0].answer(detail("d", [msg("m1", "问")], running("d")));
  await first;
  assert.ok(useStore.getState().runs.d);
  calls[1].answer(detail("d", [msg("m1", "问"), msg("m2", "答", "assistant")], null));
  await second;
  assert.equal(useStore.getState().runs.d, null, "后发出的详情里任务已经结束");
  assert.deepEqual(useStore.getState().messages.d.map((x) => x.id), ["m1", "m2"]);
});

test("两个详情请求倒着回来：先发出的那份是旧的，不写消息也不写任务状态", async () => {
  useStore.setState({ conversations: [conv("e")], runs: {}, messages: {}, more: {} });
  const calls = gated();
  const first = useStore.getState().loadConversation("e");
  const second = useStore.getState().loadConversation("e");
  await tick();
  calls[1].answer(detail("e", [msg("m1", "问"), msg("m2", "答", "assistant")], null));
  await second;
  calls[0].answer(detail("e", [msg("m1", "问")], running("e")));
  const receipt = await first;
  assert.equal(useStore.getState().runs.e, null, "旧详情不能把任务改回运行中");
  assert.deepEqual(useStore.getState().messages.e.map((x) => x.id), ["m1", "m2"], "旧详情不能盖掉新消息");
  assert.deepEqual(receipt.map((x) => x.id), ["m1"], "回执仍是它自己这次响应里的");
});

test("两个详情之间 WebSocket 说任务结束了：后回来的详情（都在事件之前发出）不能改回运行中", async () => {
  useStore.setState({ conversations: [conv("f")], runs: {}, messages: {}, more: {} });
  const calls = gated();
  const since = runClock();
  const first = useStore.getState().loadConversation("f");
  const second = useStore.getState().loadConversation("f");
  await tick();
  calls[0].answer(detail("f", [], running("f")));
  await first;
  useStore.getState().upsertMessage("f", msg("m9", "答完了", "assistant"));
  useStore.getState().setRun("f", null);
  calls[1].answer(detail("f", [], running("f")));
  await second;
  assert.equal(useStore.getState().runs.f, null);
  assert.deepEqual(useStore.getState().messages.f.map((x) => x.id), ["m9"]);
  useStore.getState().setRuns([running("f")], since);
  assert.equal(useStore.getState().runs.f, null, "更早的重连快照也盖不回来");
});
