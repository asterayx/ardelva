// fetch_webpage 打开的网上图片：存成附件，随工具结果交给模型看（两种接口格式），计入上下文预算
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { configureNetGuard } from "../src/netguard";
import { convert as openai } from "../src/llm/openai";
import { convert as anthropic } from "../src/llm/anthropic";
import { estimateRequest } from "../src/llm/budget";
import { newMessage } from "../src/protocol";
import { ToolError, type ToolContext } from "../src/tool";
import { readWebPage, webTool } from "../src/tools/web";
import { emptyConfig, type ServiceConfig } from "../src/types";

configureNetGuard({ ALLOW_PRIVATE_HOSTS: "127.0.0.1" });
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

async function site(t: { after(fn: () => void): void }) {
  const asked: string[] = [];
  const server = createServer((req, res) => {
    asked.push(req.url!);
    if (req.url!.startsWith("/reader/")) { res.setHeader("Content-Type", "application/json"); return res.end(JSON.stringify({ data: { title: "说明页", content: "图片说明" } })); }
    if (req.url === "/File:a.png") { res.setHeader("Content-Type", "text/html"); return res.end("<p>说明</p>"); }
    if (req.url === "/a.svg") { res.setHeader("Content-Type", "image/svg+xml"); return res.end("<svg><text>Revenue</text></svg>"); }
    res.setHeader("Content-Type", "image/png"); res.end(PNG);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const stored = new Map<string, Uint8Array | string>();
  const deps = { put: async (n: string, d: Uint8Array | string) => { stored.set("u/U/att/x/" + n, d); return "u/U/att/x/" + n; }, sandbox: () => null, newId: () => "IMG" };
  const ctx = (docs = true) => ({ userId: base + docs, secret: async () => "", signal: AbortSignal.timeout(5000), env: {}, ...(docs ? { docDeps: () => deps } : {}) }) as unknown as ToolContext;
  return { base, asked, stored, ctx };
}

test("网址是图片：存成附件交给模型；SVG 返回源码；导入网页时照旧报不是文本网页", async (t) => {
  const s = await site(t);
  const tool = webTool(emptyConfig());
  const out = await tool.run!({ url: s.base + "/media/HaF?format=png&name=orig" }, s.ctx());
  assert.deepEqual(out.attachments, [{ id: "IMG", kind: "image", filename: "HaF.png", mimeType: "image/png", fileKey: "u/U/att/x/HaF.png" }]);
  assert.deepEqual(s.stored.get("u/U/att/x/HaF.png"), PNG);
  assert.match(out.text, /图片「HaF\.png」/);
  assert.match((await tool.run!({ url: s.base + "/a.svg" }, s.ctx())).text, /<svg><text>Revenue<\/text><\/svg>/);
  await assert.rejects(tool.run!({ url: s.base + "/b.png" }, s.ctx(false)), /不是文本网页/);
  await assert.rejects(readWebPage(new URL(s.base + "/b.png"), emptyConfig(), s.ctx()), ToolError);
});

test("配置了提取服务时，图片仍由服务器直接下载；地址像图片的网页照常交给提取服务", async (t) => {
  const s = await site(t);
  const jina = { id: "j", name: "Jina", kind: "jinaReader", baseURL: s.base + "/reader", model: "", language: "", extraHeaders: "" } as ServiceConfig;
  const tool = webTool({ ...emptyConfig(), services: [jina] });
  assert.equal((await tool.run!({ url: s.base + "/c.png" }, s.ctx())).attachments?.length, 1);
  assert.deepEqual(s.asked, ["/c.png"]);
  assert.match((await tool.run!({ url: s.base + "/File:a.png" }, s.ctx())).text, /图片说明/);
});

test("工具结果里的图片：OpenAI 格式放在全部结果之后的用户消息里，Anthropic 放进 tool_result；不按 base64 长度算预算", () => {
  const img = (n: string) => ({ id: n, kind: "image" as const, filename: n + ".png", mimeType: "image/png", fileKey: n });
  const msgs = [
    newMessage("user", { text: "看图" }),
    newMessage("assistant", { toolCalls: ["a", "b"].map((id) => ({ id, name: "fetch_webpage", arguments: "{}" })) }),
    newMessage("tool", { toolCallId: "a", text: "图一", attachments: [img("a")] }),
    newMessage("tool", { toolCallId: "b", text: "图二", attachments: [img("b")] }),
    newMessage("assistant", { text: "看完了" }),
  ];
  const cache = { base64: () => "Q".repeat(400_000), text: () => undefined };
  const o = openai(msgs, cache, true);
  assert.deepEqual(o.map((m) => m.role), ["user", "assistant", "tool", "tool", "user", "assistant"]);
  assert.equal(o[4].content.filter((p: { type: string }) => p.type === "image_url").length, 2);
  assert.equal(openai(msgs.slice(0, 4), cache, true).at(-1).role, "user");
  assert.match(JSON.stringify(openai(msgs, cache, false)[4]), /当前模型不支持图片输入/);
  const a = anthropic(msgs, cache);
  const results = (a[2] as { content: { type: string; content: { type: string }[] }[] }).content;
  assert.deepEqual(results.map((r) => [r.type, ...r.content.map((x) => x.type)]), [["tool_result", "text", "image"], ["tool_result", "text", "image"]]);
  for (const messages of [o, a]) assert.ok(estimateRequest({ messages }, true) < 10_000);
});
