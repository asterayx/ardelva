import { test } from "node:test";
import assert from "node:assert/strict";
import { limitPublic } from "../src/limits";
import { forwardOutbound } from "../src/mail/outbound";
import type { Env } from "../src/types";

function fixture() {
  const calls: string[] = [];
  const env = {
    PUBLIC_RATE_PER_MIN: "2",
    USER: {
      idFromString: (owner: string) => calls.push(owner),
      get: () => ({ fetch: () => new Response(null, { status: 204 }) }),
    },
  } as unknown as Env;
  return { calls, env };
}

function request(ip: string, method = "GET") {
  return new Request("https://example.org/", {
    method,
    headers: { "cf-connecting-ip": ip, "webhook-signature": "fake", "x-ardelva-event-key": "fake" },
    body: method === "POST" ? "{}" : undefined,
  });
}

const owner = "b".repeat(64);
const token = crypto.randomUUID();

test("同一来源换账户、链接和渠道仍共用入口额度，限流早于读正文和访问用户对象", async () => {
  const { env, calls } = fixture();
  const ip = "192.0.2.1";
  const read = request(ip);
  const time = 1000;
  for (let i = 0; i < 6000; i++) {
    const action = ["open", "unsubscribe", "events"][i % 3];
    const event = action === "events";
    const res = await forwardOutbound(
      event ? request(ip, "POST") : read,
      env,
      i.toString(16).padStart(64, "0"),
      action,
      event ? "ses" : crypto.randomUUID(),
      time,
    );
    assert.equal(res.status, 204);
  }
  for (const key of ["smartlead", "ses"]) {
    const event = request(ip, "POST");
    assert.equal((await forwardOutbound(event, env, owner, "events", key, time)).status, 429);
    assert.equal(event.bodyUsed, false);
  }
  assert.equal((await forwardOutbound(read, env, owner, "open", token, time)).status, 429);
  assert.equal((await forwardOutbound(read, env, owner, "unsubscribe", token, time)).status, 429);
  assert.equal(calls.length, 6000);
  assert.equal((await forwardOutbound(request(ip, "POST"), env, owner, "unsubscribe", token, time)).status, 204);
  assert.equal((await forwardOutbound(request("192.0.2.2"), env, owner, "open", token, time)).status, 204);
  assert.equal((await forwardOutbound(read, env, owner, "open", token, time + 1000)).status, 204);
});

test("单链接独立限速，批量打开不清空登录兑换的计数", async () => {
  const { env } = fixture();
  const read = request("192.0.2.3");
  const open = (req: Request, key: string) => forwardOutbound(req, env, owner, "open", key, 1000);
  for (const status of [204, 204, 429]) assert.equal((await open(read, token)).status, status);
  for (let i = 0; i < 2; i++) assert.equal(limitPublic(read, env, "/auth/redeem", 1000), null);
  for (let j = 4; j < 8; j++) {
    const proxy = request("192.0.2." + j);
    for (let i = 0; i < 5001; i++) assert.equal((await open(proxy, crypto.randomUUID())).status, 204);
  }
  assert.equal(limitPublic(read, env, "/auth/redeem", 1000)?.status, 429);
});
