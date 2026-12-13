import assert from "node:assert/strict";
import test from "node:test";
import { providerPresets, servicePresets } from "../web/lib/presets";
import { defaultConfig } from "../src/defaults";

test("Web 和内嵌页面中的四项个人预设与云端模型一致", () => {
  const baseURL = "https://tg.ardelva.ai/v1";
  const presets = [...providerPresets, ...Object.values(servicePresets).flat()];
  const config = defaultConfig(true, { baseURL });
  const models = (items: { baseURL: string; model: string }[]) =>
    items.filter(p => p.baseURL === baseURL).map(p => p.model).sort();
  assert.equal(models(presets).length, 4);
  assert.deepEqual(models(presets), models([...config.providers, ...config.services]));
});
