// 设置 → MCP：保存前先试连。连不上要说明原因并问是否仍然保存，取消就不保存；连得上直接保存
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

// 最小的 MCP 服务器（Streamable HTTP，JSON 响应）：initialize、tools/list
const mcp = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const msg = JSON.parse(raw || "{}");
  if (msg.id === undefined) { res.writeHead(202).end(); return; }
  const result = msg.method === "initialize"
    ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
    : msg.method === "tools/list" ? { tools: [{ name: "echo", description: "回声", inputSchema: { type: "object" } }] } : {};
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
});
await new Promise((r) => mcp.listen(0, "127.0.0.1", r));
const good = `http://127.0.0.1:${mcp.address().port}/mcp`;

const dev = await startDevServer(19391, "mcp-tester");
let browser;
try {
  // 接口：连得上返回工具数；地址无效、连不上返回错误原因
  const ok = await dev.api("POST", "/config/mcp-test", { url: good, headers: "" });
  assert.deepEqual(ok, { ok: true, tools: 1 });
  await assert.rejects(dev.api("POST", "/config/mcp-test", { url: "ftp://x" }), /400.*MCP 地址无效/);
  await assert.rejects(dev.api("POST", "/config/mcp-test", { url: "http://127.0.0.1:9/mcp" }), /422 .*MCP/);

  browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(dev.base + "/settings#mcp");
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await page.getByRole("button", { name: "进入", exact: true }).click();
  const main = page.locator("main");
  await main.getByRole("button", { name: "添加" }).first().click();
  const form = page.getByRole("dialog").filter({ hasText: "添加 MCP 服务器" });
  const fill = async (name, url) => {
    await form.locator("input").nth(0).fill(name);
    await form.getByPlaceholder("https://mcp.example.com/mcp").fill(url);
    await form.getByRole("button", { name: "保存" }).click();
  };

  // 1. 连不上：弹出原因，选「取消」不保存，表单还在
  await fill("坏的", "http://127.0.0.1:9/mcp");
  const warn = page.getByRole("dialog").filter({ hasText: "连不上「坏的」" });
  await warn.waitFor();
  // 弹窗里是连不上的原因（MCP 客户端的错误文字），不只是状态码
  assert.match(await warn.innerText(), /MCP .{4,}/);
  await warn.getByRole("button", { name: "取消" }).click();
  await form.getByText("没有保存：连不上这个 MCP 服务器").waitFor();
  assert.equal((await dev.api("GET", "/config")).config.mcpServers.length, 0);

  // 2. 换成连得上的地址：直接保存，不再询问
  await fill("好的", good);
  await main.getByText("好的", { exact: true }).waitFor();
  const saved = (await dev.api("GET", "/config")).config.mcpServers;
  assert.deepEqual(saved.map((s) => [s.name, s.url]), [["好的", good]]);
  assert.deepEqual(errors, []);
  console.log("mcp-settings-e2e: 连不上提示并可取消、连得上直接保存 OK");
} finally {
  await browser?.close();
  dev.stop();
  mcp.close();
}
