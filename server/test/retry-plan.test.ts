// 任务出错后的「重试」：撤掉哪些消息、哪些提问只能重新发送（src/retry.ts）
import { test } from "node:test";
import assert from "node:assert/strict";
import { newMessage } from "../src/protocol";
import { retryPlan } from "../src/retry";
import { prepare } from "../src/runner";

const user = (text: string, init = {}) => newMessage("user", { text, ...init });
const errorNote = () => newMessage("assistant", { text: "请求失败：连接中断", isNote: true, noteKind: "error" });

test("请求直接被拒绝：只撤掉错误提示", () => {
  const msgs = [user("问题"), errorNote()];
  const plan = retryPlan(msgs);
  assert.equal(plan.kind, "retry");
  assert.deepEqual(plan.kind === "retry" && plan.remove, [msgs[1].id]);
});

test("输出到一半断开、自动重试用完：半截回答也撤掉，重跑时模型收到的历史以提问结尾", () => {
  const partial = newMessage("assistant", { text: "回答到一", isError: true });
  const msgs = [user("问题"), partial, errorNote()];
  const plan = retryPlan(msgs);
  assert.ok(plan.kind === "retry");
  assert.deepEqual(new Set(plan.remove), new Set([partial.id, msgs[2].id]));
  const left = prepare(msgs.filter((m) => !plan.remove.includes(m.id)));
  assert.deepEqual(left.map((m) => [m.role, m.text]), [["user", "问题"]]);
});

test("这一轮已经执行完的工具调用和结果留着（重跑不会重复执行），只撤掉后面那半截", () => {
  const call = newMessage("assistant", { text: "", toolCalls: [{ id: "c1", name: "search_web", arguments: "{}" }] });
  const result = newMessage("tool", { text: "结果", toolCallId: "c1", toolName: "search_web" });
  const partial = newMessage("assistant", { text: "根据搜索", isError: true });
  const msgs = [user("问题"), call, result, partial, errorNote()];
  const plan = retryPlan(msgs);
  assert.ok(plan.kind === "retry");
  const left = prepare(msgs.filter((m) => !plan.remove.includes(m.id)));
  assert.deepEqual(left.map((m) => m.role), ["user", "assistant", "tool"]);
});

test("上一轮正常的回答不动", () => {
  const msgs = [user("一"), newMessage("assistant", { text: "答一" }), user("二"), errorNote()];
  const plan = retryPlan(msgs);
  assert.ok(plan.kind === "retry");
  assert.equal(plan.user.text, "二");
  assert.deepEqual(plan.remove, [msgs[3].id]);
});

test("绑定了文档版本、表格选区、本机内容的提问：只能重新发送，不显示重试", () => {
  for (const context of [{ revisions: { n1: 3 } }, { table: { id: "t", name: "表" } }, { local: true }]) {
    assert.equal(retryPlan([user("问题", { context }), errorNote()]).kind, "resend");
  }
});

test("最后一条不是错误提示、没有提问：没有可重试的", () => {
  assert.equal(retryPlan([user("问题"), newMessage("assistant", { text: "答" })]).kind, "none");
  assert.equal(retryPlan([errorNote()]).kind, "none");
  assert.equal(retryPlan([]).kind, "none");
});

test("已停止生成（cancelled）与未获得回复的末尾提问都支持重试 (#237 #251)", () => {
  const cancelNote = newMessage("assistant", { text: "已停止生成", isNote: true, noteKind: "cancelled" });
  const u = user("帮我总结");
  const p1 = retryPlan([u, cancelNote]);
  assert.equal(p1.kind, "retry");
  if (p1.kind === "retry") assert.deepEqual(p1.remove, [cancelNote.id]);

  const p2 = retryPlan([u]);
  assert.equal(p2.kind, "retry");
  if (p2.kind === "retry") {
    assert.equal(p2.user.id, u.id);
    assert.deepEqual(p2.remove, []);
  }
});

