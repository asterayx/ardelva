// 默认服务上的 Inkling 不发送 max_tokens：新账号的默认值，和已有账号的一次性迁移（src/defaults.ts）
import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultConfig, unlimitInklingOutput } from "../src/defaults";
import { Store } from "../src/store";
import type { Provider } from "../src/types";
import { fakeSql } from "./memory-helpers";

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

for (const existing of [false, true]) {
  test(`${existing ? "已有账号迁移" : "新账号初始化"}后手动设置 16000，重新加载时保留`, () => {
    const sql = fakeSql();
    const opts = { defaultSearchMCP: false, defaultModels: { baseURL: TG } };
    const store = new Store(sql, opts);
    store.init();
    if (existing) {
      const old = defaultConfig(false, opts.defaultModels);
      old.providers[0].maxTokens = 16000;
      store.setKV("config", JSON.stringify(old));
    }
    const config = store.config();
    assert.equal(config.providers[0].maxTokens, 0);
    assert.equal(store.configRev(), existing ? 1 : 0);
    store.setConfig({ ...config, providers: [{ ...config.providers[0], maxTokens: 16000 }] });
    const reopened = new Store(sql, opts);
    assert.equal(reopened.config().providers[0].maxTokens, 16000);
    assert.equal(reopened.configRev(), existing ? 1 : 0);
  });
}
