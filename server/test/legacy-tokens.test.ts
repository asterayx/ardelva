import { test } from "node:test";
import assert from "node:assert/strict";
import { LegacyTokens } from "../src/legacyTokens";
import { sha256 } from "../src/oidc";

test("并发请求共享固定令牌索引，每个请求只计算一次传入令牌的摘要", async () => {
  let digests = 0;
  const tokens = new LegacyTokens(async value => { digests++; return sha256(value); });
  const entries = Array.from({ length: 200 }, (_, i) => ["key-" + i, "user-" + i]);
  const raw = JSON.stringify(Object.fromEntries(entries));
  assert.deepEqual(await Promise.all(entries.map(([key]) => tokens.resolve(raw, key))), entries.map(([, uid]) => uid));
  assert.equal(digests, 400);
  assert.equal(await tokens.resolve(raw, "missing"), null);
  assert.equal(digests, 401);
});

test("固定令牌轮换不沿用旧索引，无效配置、令牌或用户映射均拒绝", async () => {
  const tokens = new LegacyTokens();
  const a = JSON.stringify({ alpha: "a", common: "a" });
  const b = JSON.stringify({ beta: "b", common: "b" });
  assert.deepEqual(await Promise.all([tokens.resolve(a, "common"), tokens.resolve(b, "common")]), ["a", "b"]);
  assert.equal(await tokens.resolve(b, "alpha"), null);
  for (const raw of ["{", "null", '["x"]', '{"alpha":"invalid user"}', undefined]) assert.equal(await tokens.resolve(raw, "alpha"), null);
  assert.equal(await tokens.resolve(b, "beta"), "b");
});

test("演示账号仅接受匹配的原始随机凭据，摘要本身不能登录", async () => {
  const token = "A".repeat(43), digest = await sha256(token);
  const config = JSON.stringify({[digest]:"demo-owner"});
  assert.equal(await LegacyTokens.verified(config,token),"demo-owner");
  for (const value of [digest, "A".repeat(42), "B".repeat(43), ""])
    assert.equal(await LegacyTokens.verified(config,value), null);
  assert.equal(await LegacyTokens.verified("{}",token),null);
  assert.equal(await LegacyTokens.verified("invalid",token),null);
});
