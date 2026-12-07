// 各家 OpenAI 兼容接口的用量字段：缓存命中数放的位置不同（src/llm/openai.ts openaiUsage）
import { test } from "node:test";
import assert from "node:assert/strict";
import { openaiUsage } from "../src/llm/openai";

test("cached tokens from different providers", () => {
  assert.equal(openaiUsage({ prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 80 } }).cacheRead, 80);
  assert.equal(openaiUsage({ prompt_tokens: 100, completion_tokens: 5, prompt_cache_hit_tokens: 64, prompt_cache_miss_tokens: 36 }).cacheRead, 64);
  assert.equal(openaiUsage({ prompt_tokens: 100, completion_tokens: 5, cached_tokens: 50 }).cacheRead, 50);
  assert.equal(openaiUsage({ prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } }).cacheRead, 0);
});

test("not reported stays undefined", () => {
  const u = openaiUsage({ prompt_tokens: 100, completion_tokens: 5 });
  assert.deepEqual(u, { input: 100, output: 5, cacheRead: undefined });
  assert.equal(openaiUsage({ prompt_tokens: 100, prompt_tokens_details: null }).cacheRead, undefined);
});
