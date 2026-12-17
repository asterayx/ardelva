import { test } from "node:test";
import assert from "node:assert/strict";
import { RateLimiter, clientAddress, limitPublic, tooLarge, publicMessage } from "../src/limits";
import type { Env } from "../src/types";

const req = (headers: Record<string, string> = {}) => new Request("https://x.test/auth/redeem", { method: "POST", headers });

test("令牌桶：用完就拒绝，过一会儿补回来，各来源互不影响", () => {
  const l = new RateLimiter(3, 3);
  const t = 1_000_000;
  assert.deepEqual([1, 2, 3, 4].map(() => l.take("a", t)), [true, true, true, false]);
  assert.equal(l.take("b", t), true);
  assert.equal(l.take("a", t + 10_000), false);   // 10 秒只补回半次
  assert.equal(l.take("a", t + 30_000), true);    // 再过 20 秒补满一次
  assert.equal(l.take("a", t + 30_000), false);
});

test("令牌桶：来源太多时不会无限增长", () => {
  const l = new RateLimiter(1, 1, 100);
  for (let i = 0; i < 1000; i++) l.take("k" + i, 5);
  assert.ok((l as unknown as { buckets: Map<string, unknown> }).buckets.size <= 100);
});

test("来源地址：优先用代理给的真实地址，都没有时不认", () => {
  assert.equal(clientAddress(req({ "cf-connecting-ip": "1.1.1.1", "x-forwarded-for": "2.2.2.2" })), "1.1.1.1");
  assert.equal(clientAddress(req({ "x-forwarded-for": "2.2.2.2, 10.0.0.1" })), "2.2.2.2");
  assert.equal(clientAddress(req()), null);
});

test("不用登录的接口：同一来源超过每分钟次数返回 429，可用 PUBLIC_RATE_PER_MIN 调整或关掉", async () => {
  const env = { PUBLIC_RATE_PER_MIN: "2" } as Env;
  const from = { "x-forwarded-for": "9.9.9.1" };
  assert.equal(limitPublic(req(from), env, "/auth/redeem", 0), null);
  assert.equal(limitPublic(req(from), env, "/auth/redeem", 0), null);
  const res = limitPublic(req(from), env, "/auth/redeem", 0);
  assert.equal(res?.status, 429);
  assert.equal(res?.headers.get("retry-after"), "30");
  assert.equal(limitPublic(req(from), env, "/api/link/read", 0), null);                    // 别的接口另算
  assert.equal(limitPublic(req({ "x-forwarded-for": "9.9.9.2" }), env, "/auth/redeem", 0), null); // 别的来源另算
  assert.equal(limitPublic(req(), env, "/auth/redeem", 0), null);                         // 分不出来源：不限
  const off = { PUBLIC_RATE_PER_MIN: "0" } as Env;
  for (let i = 0; i < 500; i++) assert.equal(limitPublic(req(from), off, "/auth/redeem", 0), null);
});

test("请求体：请求头声明超过上限的直接 413", () => {
  const big = (n: number) => new Request("https://x.test/api/notes/import", { method: "POST", headers: { "content-length": String(n) } });
  assert.equal(tooLarge(big(100 * 1024 * 1024), {} as Env), null);
  assert.equal(tooLarge(big(111 * 1024 * 1024), {} as Env)?.status, 413);
  assert.equal(tooLarge(big(3 * 1024 * 1024), { MAX_REQUEST_MB: "2" } as Env)?.status, 413);
  assert.equal(tooLarge(new Request("https://x.test/api/me"), {} as Env), null);
  // 已经把录音导入上限调大的部署：没另外配 MAX_REQUEST_MB 也照样能传
  const audio = { MAX_AUDIO_IMPORT_MB: "500" } as Env;
  assert.equal(tooLarge(big(200 * 1024 * 1024), audio), null);
  assert.equal(tooLarge(big(500 * 1024 * 1024), audio), null);
  assert.equal(tooLarge(big(600 * 1024 * 1024), audio)?.status, 413);
  // 明确配了 MAX_REQUEST_MB 的以它为准
  assert.equal(tooLarge(big(200 * 1024 * 1024), { MAX_AUDIO_IMPORT_MB: "500", MAX_REQUEST_MB: "150" } as Env)?.status, 413);
});

test("500 的文字：自己写的提示原样给，内部异常不回传", () => {
  assert.equal(publicMessage(new Error("对话不存在")), "对话不存在");
  assert.equal(publicMessage(new Error("SQLITE_CONSTRAINT: UNIQUE constraint failed: notes.path_key")), "服务器内部错误，请稍后再试");
  assert.equal(publicMessage(new TypeError("Cannot read properties of undefined (reading 'x')")), "服务器内部错误，请稍后再试");
});
