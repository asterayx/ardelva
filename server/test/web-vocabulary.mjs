// Chromium + isolated Worker + deterministic model. No microphone or external provider.
import assert from "node:assert/strict";
import http from "node:http";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const dev = await startDevServer(18772, "speech-test-token", { "other-token": "other" });
const model = http.createServer((req, res) => {
  req.resume();
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: '{"terms":["青岚","苏州","不存在"]}' }, finish_reason: "stop" }] }));
});
let browser;
try {
  await new Promise(resolve => model.listen(0, "127.0.0.1", resolve));
  const { config } = await dev.api("GET", "/config");
  const provider = { id: "VOCAB", name: "Mock", format: "openai", baseURL: "http://127.0.0.1:" + model.address().port + "/v1",
    model: "test", maxTokens: 1000, stream: true, authStyle: "bearer", extraHeaders: "" };
  await dev.api("PUT", "/config", { config: { ...config, providers: [provider], selectedProviderID: provider.id }, secrets: { "provider.VOCAB": "test" } });
  await dev.api("POST", "/memory", { content: "青岚小组在苏州办公" });
  browser = await launchBrowser();
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 360, height: 800 } });
  const button = (name, scope = page) => scope.getByRole("button", { name, exact: true });
  const panel = page.locator(".speech-panel");
  const hints = async () => (await dev.api("GET", "/speech-hints")).hints;
  async function submit(button, path) {
    const response = page.waitForResponse(r => r.url().endsWith("/api/" + path) && r.request().method() === "POST");
    await button.click();
    const result = await response;
    assert.ok(result.ok(), await result.text());
  }
  await page.goto(dev.base + "/memory");
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await button("进入").click();
  await page.getByRole("tab", { name: "语音词库", exact: true }).click();
  await button("重新生成", panel).click();
  await button("排除「青岚」").waitFor();
  const search = panel.locator('[type="search"]');
  await search.fill("青");
  assert.equal(await button("排除「苏州」").count(), 0);
  await button("排除「青岚」").click();
  await button("恢复「青岚」").waitFor();
  await search.fill("");
  await submit(button("重新生成", panel), "memory/vocabulary/refresh");
  assert.deepEqual(await hints(), ["苏州"]);
  const custom = panel.locator("textarea");
  await custom.fill("Ardelva，苏州\n新词");
  await submit(button("保存热词"), "config/ops");
  assert.deepEqual(await hints(), ["Ardelva", "苏州", "新词"]);
  await page.reload({ waitUntil: "networkidle" });
  await page.getByRole("tab", { name: "语音词库", exact: true }).click();
  await button("恢复「青岚」").click();
  await button("排除「青岚」").waitFor();
  assert.equal(await custom.inputValue(), "Ardelva，苏州\n新词");
  await panel.getByPlaceholder("识别错的写法").fill("青蓝");
  await panel.getByPlaceholder("正确写法").fill("青岚");
  await button("添加纠错").click();
  await button("编辑", panel).click();
  await panel.getByPlaceholder("识别错的写法").fill("安德瓦");
  await panel.getByPlaceholder("正确写法").fill("Ardelva");
  await button("保存纠错").click();
  await panel.getByText("「安德瓦」→「Ardelva」").waitFor();
  await button("删除", panel).click();
  await button("确定", page.getByRole("dialog")).click();
  await panel.getByText("还没有纠错。").waitFor();
  assert.deepEqual(await hints(), ["Ardelva", "苏州", "新词", "青岚"]);
  assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  const other = await fetch(dev.base + "/api/speech-hints", { headers: { authorization: "Bearer other-token" } });
  assert.deepEqual((await other.json()).hints, []);
  await submit(panel.locator(".switch"), "config/ops");
  assert.deepEqual(await hints(), []);
  await custom.fill("未保存的草稿");
  await dev.api("POST", "/config/ops", { ops: [{ op: "settings", patch: { speechCustomWords: "远端新词" } }] });
  await panel.getByText(/其他设备已修改热词/).waitFor();
  assert.equal(await custom.inputValue(), "未保存的草稿");
  assert.ok(await button("保存热词").isDisabled());
  await button("取消", panel).click();
  assert.equal(await custom.inputValue(), "远端新词");
  console.log("✓ Web 个人语音词库、重新生成、排除与恢复、纠错编辑、账号隔离和并发草稿");
} finally {
  await browser?.close();
  model.close();
  dev.stop();
}
