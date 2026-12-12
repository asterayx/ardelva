// 默认服务上的 Inkling 不发送 max_tokens：新账号的默认值，和已有账号的一次性迁移（src/defaults.ts）
import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultConfig, unlimitInklingOutput } from "../src/defaults";
import type { Provider } from "../src/types";

const TG = "https://tg.example.com/v1";
const base = defaultConfig(false, { baseURL: TG }).providers[0];
const p = (o: Partial<Provider>): Provider => ({ ...base, maxTokens: 16000, ...o });

test("新账号：默认的 Inkling 不发送 max_tokens", () => {
  assert.equal(base.model, "inkling-2-small");
  assert.equal(base.maxTokens, 0);
});

test("迁移：只改默认服务上还是 16000 的 Inkling", () => {
  const list = [
    p({}), p({ baseURL: TG + "/" }),
    p({ maxTokens: 32000 }),                                   // 用户自己改过
    p({ baseURL: "https://api.fireworks.ai/inference/v1", model: "accounts/fireworks/models/inkling-2-small" }), // 别家托管
    p({ model: "deepseek-chat" }),
  ];
  assert.deepEqual(unlimitInklingOutput(list, TG).map((x) => x.maxTokens), [0, 0, 32000, 16000, 16000]);
  assert.equal(list[0].maxTokens, 16000, "不改原来的对象");
});

test("没有要改的、没有配置默认服务时原样返回", () => {
  const list = [p({ maxTokens: 8000 })];
  assert.equal(unlimitInklingOutput(list, TG), list);
  const all = [p({})];
  assert.equal(unlimitInklingOutput(all, undefined), all);
});
