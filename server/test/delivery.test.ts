import assert from "node:assert/strict";
import test from "node:test";
import { confirmDelivery, deliver, UnconfirmedDelivery } from "../web/lib/delivery";

const noWait = async () => {};
const lost = () => { throw new TypeError("Load failed"); };

test("发送响应丢失时用推送确认，其他对话和其他消息不算", async () => {
  let sends = 0;
  const receipt = await deliver("c", "m", async () => {
    sends++;
    confirmDelivery("other", "m");
    confirmDelivery("c", "other");
    if (sends === 2) confirmDelivery("c", "m");
    return lost();
  }, async () => undefined, noWait);
  assert.equal(sends, 2);
  assert.equal(receipt.queued, false);
});

test("响应和推送同时丢失时，可从服务端确认排队或已入对话的消息", async () => {
  for (const queued of [true, false]) {
    let sends = 0;
    const result = await deliver("c", "m", async () => {
      sends++;
      throw { status: 504 };
    }, async () => ({ ok: true, queued }), noWait);
    assert.equal(result.queued, queued);
    assert.equal(sends, 1);
  }
});

test("网络持续断开时有界重试，明确拒绝不重试", async () => {
  let sends = 0;
  await assert.rejects(deliver("c", "m", async () => { sends++; return lost(); }, lost, noWait), UnconfirmedDelivery);
  assert.equal(sends, 3);
  for (const status of [400, 401, 403, 409, 413, 429]) {
    sends = 0;
    await assert.rejects(deliver("c", "m", async () => { sends++; throw { status }; }, lost, noWait), { status });
    assert.equal(sends, 1);
  }
});

test("服务端推送立即结束挂起的发送或查询，无需等待超时", async () => {
  for (const stage of ["post", "sleep", "lookup"]) {
    const hang = async (): Promise<never> => {
      queueMicrotask(() => confirmDelivery("c", "m"));
      return new Promise(() => {});
    };
    const receipt = await deliver("c", "m", stage === "post" ? hang : lost,
      stage === "lookup" ? hang : lost, stage === "sleep" ? hang : noWait);
    assert.equal(receipt.ok, true);
  }
});
