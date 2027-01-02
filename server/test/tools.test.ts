import { prioritizeParallel } from "../src/tools/parallel";
import { readFileSync } from "node:fs";
import { readWebPage } from "../src/tools/web";
import { MCPClient } from "../src/tools/mcp";
// 服务端工具测试：用本地 node:http 模拟各个第三方接口和 MCP 服务器。
// 运行：npx tsx --test test/tools.test.ts
import { test, before, after } from "node:test";
import { configureNetGuard } from "../src/netguard";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { ToolError, type AgentToolDef, type ToolContext } from "../src/tool";
import { emptyConfig, type CustomToolDef, type MCPServer, type ServiceConfig, type ServiceKind, type UserConfig } from "../src/types";
import { serverTools, loadMCPTools } from "../src/tools";
import { htmlToText, DateParse, encodeStrict } from "../src/tools/util";
import { baseURL, htmlToMarkdown } from "../src/tools/htmlmd";
import { CoordConvert, mapsTools } from "../src/tools/maps";
import { exposedName, mcpClient } from "../src/tools/mcp";
import { timeTool } from "../src/tools/time";
import { mdLink } from "../src/tools/search";

// 测试用本机的模拟服务器
configureNetGuard({ ALLOW_PRIVATE_HOSTS: "localhost,127.0.0.1" });

// MARK: 模拟服务器

interface Logged { method: string; url: string; headers: IncomingMessage["headers"]; body: string }
const log: Logged[] = [];
let base = "";
type Handler = (req: Logged, res: ServerResponse) => void;
const routes = new Map<string, Handler>();

const json = (res: ServerResponse, obj: unknown, status = 200, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(obj));
};

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const entry: Logged = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body };
    log.push(entry);
    const path = new URL(entry.url, "http://x").pathname;
    const h = routes.get(path);
    if (h) h(entry, res);
    else { res.writeHead(404); res.end("not found"); }
  });
});

before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); });

const lastTo = (path: string) => [...log].reverse().find((l) => new URL(l.url, "http://x").pathname === path)!;

// MARK: 工具上下文

function ctx(config: UserConfig, secrets: Record<string, string> = {}): ToolContext {
  return {
    env: {} as ToolContext["env"],
    userId: "u1", convId: "c1", config,
    secret: async (k) => secrets[k] ?? "",
    saveFile: async () => { throw new Error("不用"); },
    readBlob: async () => null,
    attachments: () => [],
    signal: new AbortController().signal,
    timeZone: "Asia/Shanghai",
  };
}

const svc = (id: string, kind: ServiceKind, name: string, baseURL = ""): ServiceConfig =>
  ({ id, name, kind, baseURL, model: "", language: "", extraHeaders: "" });

function configWith(patch: Partial<UserConfig>): UserConfig {
  return { ...emptyConfig(), ...patch };
}

const tool = (tools: AgentToolDef[], name: string) => {
  const t = tools.find((x) => x.name === name);
  assert.ok(t, `缺少工具 ${name}`);
  return t!;
};

// MARK: 工具集合

test("serverTools：内置开关、自定义工具去重、地图服务选择", () => {
  const custom = (name: string, enabled = true): CustomToolDef => ({
    id: name, name, description: "", method: "GET", urlTemplate: "https://x/{{q}}", headers: "", bodyTemplate: "",
    params: [], requiresApproval: false, enabled,
  });
  let cfg = configWith({
    services: [svc("m1", "appleMaps", "Apple 地图"), svc("m2", "amap", "高德地图")],
    customTools: [custom("my_api"), custom("http_request"), custom("off", false)],
  });
  let names = serverTools(cfg).map((t) => t.name);
  // Apple 地图是当前地图服务（第一个）→ 服务端不提供地点工具
  assert.deepEqual(names, ["get_current_datetime", "search_web", "fetch_webpage", "create_file", "http_request", "read_attachment", "my_api"]);
  for (const t of serverTools(cfg)) assert.equal(t.where, "server");

  cfg = { ...cfg, activeServiceIDs: { maps: "m2" }, settings: { ...cfg.settings, disabledBuiltins: ["files", "http"] } };
  names = serverTools(cfg).map((t) => t.name);
  assert.deepEqual(names, ["get_current_datetime", "search_web", "fetch_webpage", "search_places", "geocode", "read_attachment", "my_api", "http_request"]);
  // 只有一个服务端可用的地图服务 → 没有 engine 参数
  const sp = tool(serverTools(cfg), "search_places").schema as any;
  assert.equal(sp.properties.engine, undefined);

  const flags = serverTools(configWith({}));
  assert.equal(tool(flags, "search_web").untrusted, true);
  assert.equal(tool(flags, "fetch_webpage").untrusted, true);
  assert.equal(tool(flags, "http_request").untrusted, true);
  // 内置 HTTP 写请求始终需要确认
  assert.equal(tool(flags, "http_request").external, true);
  const approval = tool(flags, "http_request").needsApproval!;
  for (const method of ["POST", "put", "PATCH", "DELETE"]) assert.equal(approval({ method }), true);
  assert.equal(approval({ method: "get" }), false);
});

test("get_current_datetime 与 DateParse", async () => {
  const out = await timeTool.run!({}, ctx(configWith({})));
  assert.match(out.text, /^本地时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2} 周[日一二三四五六]\nISO8601：\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00\n时区：Asia\/Shanghai$/);
  const d = new Date("2026-12-04T06:30:00Z");
  assert.equal(DateParse.display(d, "Asia/Shanghai"), "2026-12-04 14:30 周五");
  assert.equal(DateParse.iso(d, "Asia/Shanghai"), "2026-12-04T14:30:00+08:00");
  assert.equal(DateParse.iso(d, "UTC"), "2026-12-04T06:30:00Z");
  assert.equal(DateParse.iso(new Date("2026-07-01T12:00:00Z"), "America/New_York"), "2026-07-01T08:00:00-04:00");
  assert.equal(DateParse.parse("2026-12-04 14:30", "Asia/Shanghai")?.toISOString(), "2026-12-04T06:30:00.000Z");
  assert.equal(DateParse.parse("2026-12-04T14:30:00+09:00", "Asia/Shanghai")?.toISOString(), "2026-12-04T05:30:00.000Z");
});

// MARK: 搜索

test("search_web：Tavily 与 SearXNG 解析，engine 参数", async () => {
  routes.set("/search", (req, res) => {
    if (req.method === "POST") {
      json(res, {
        answer: "答案在这里",
        results: [
          { title: "结果一", url: "https://a.example/1", content: "<b>加粗</b> &amp; 摘要" },
          { title: "结果二", url: "https://a.example/2", content: "第二条" },
        ],
      });
    } else {
      json(res, { answers: ["SearX 答案"], results: [{ title: "S1", url: "https://s/1", content: "内容 1" }] });
    }
  });
  const cfg = configWith({
    services: [svc("s1", "tavily", "Tavily", base), svc("s2", "searxng", "SearXNG", base + "/search/")],
  });
  const t = tool(serverTools(cfg), "search_web");
  assert.deepEqual((t.schema as any).properties.engine.enum, ["Tavily", "SearXNG"]);

  const c = ctx(cfg, { "service.s1": "tvly-key", "service.s2": "sx-key" });
  const out = await t.run!({ query: "天气", count: 1 }, c);
  assert.equal(out.text, "[Tavily] 答案摘要：答案在这里\n\n1. [结果一](https://a.example/1)\n加粗 & 摘要");
  const req = lastTo("/search");
  assert.equal(req.headers.authorization, "Bearer tvly-key");
  assert.deepEqual(JSON.parse(req.body), { query: "天气", max_results: 1, include_answer: true });

  const out2 = await t.run!({ query: "a b", engine: "SearXNG" }, c);
  assert.equal(out2.text, "[SearXNG] 答案摘要：SearX 答案\n\n1. [S1](https://s/1)\n内容 1");
  const req2 = lastTo("/search");
  assert.equal(req2.method, "GET");
  assert.equal(new URL(req2.url, base).searchParams.get("q"), "a b");
  assert.equal(new URL(req2.url, base).searchParams.get("format"), "json");
  assert.equal(req2.headers.authorization, "Bearer sx-key");

  // 没有配置
  await assert.rejects(tool(serverTools(configWith({})), "search_web").run!({ query: "x" }, c), /还没有配置搜索服务/);
});

test("search_web：HTTP 错误提取 message", async () => {
  routes.set("/err/search", (_req, res) => json(res, { error: { message: "额度用完" } }, 429));
  const cfg = configWith({ services: [svc("s1", "tavily", "Tavily", base + "/err")] });
  await assert.rejects(tool(serverTools(cfg), "search_web").run!({ query: "x" }, ctx(cfg)), /HTTP 429：额度用完/);
});

test("search_web：Keenable 有 Key / 免 Key、路径规范化与策略支持", async () => {
  const { serverDefaults } = await import("../src/serverDefaults");
  const { orgAllows } = await import("../src/org/libraryPolicy");
  const { inferKind } = await import("../src/apilog");

  routes.set("/v1/search", (_req, res) => {
    json(res, {
      query: "quantization",
      mode: "pro",
      results: [
        { title: "Paper 1", url: "https://arxiv.org/abs/2611.00286", snippet: "<b>Post-training</b> &amp; outliers", published_at: "2026-10-30T00:00:00Z" },
        { title: "Paper 2", url: "https://arxiv.org/abs/2610.40345", snippet: "Second snippet" },
      ],
    });
  });
  routes.set("/v1/search/public", (_req, res) => {
    json(res, {
      query: "public query",
      mode: "pro",
      results: [{ title: "Public Hit", url: "https://example.com/public", snippet: "Keyless snippet" }],
    });
  });
  routes.set("/keenable-err/v1/search/public", (_req, res) => {
    json(res, { error: "Invalid parameter", message: "\"query\" is required" }, 400);
  });

  // 有 Key（同时验证末尾带 /v1 不会拼成 /v1/v1/search）
  const keyedCfg = configWith({ services: [svc("k1", "keenable", "Keenable", base + "/v1")] });
  const keyedTool = tool(serverTools(keyedCfg), "search_web");
  const outKeyed = await keyedTool.run!({ query: "quantization", count: 1 }, ctx(keyedCfg, { "service.k1": "keen_secret" }));
  assert.equal(outKeyed.text, "[Keenable] 1. [Paper 1](https://arxiv.org/abs/2611.00286)\nPost-training & outliers");
  const reqKeyed = lastTo("/v1/search");
  assert.equal(reqKeyed.method, "POST");
  assert.equal(reqKeyed.headers["x-api-key"], "keen_secret");
  assert.equal(reqKeyed.headers["x-keenable-title"], undefined);
  assert.deepEqual(JSON.parse(reqKeyed.body), { query: "quantization", max_results: 1, snippet_max_length: 800 });

  // 免 Key：走 /v1/search/public 并带 X-Keenable-Title
  const pubCfg = configWith({ services: [svc("k2", "keenable", "Keenable", base)] });
  const pubTool = tool(serverTools(pubCfg), "search_web");
  const outPub = await pubTool.run!({ query: "public query", count: 3 }, ctx(pubCfg));
  assert.equal(outPub.text, "[Keenable] 1. [Public Hit](https://example.com/public)\nKeyless snippet");
  const reqPub = lastTo("/v1/search/public");
  assert.equal(reqPub.method, "POST");
  assert.equal(reqPub.headers["x-api-key"], undefined);
  assert.equal(reqPub.headers["x-keenable-title"], "Ardelva");
  assert.deepEqual(JSON.parse(reqPub.body), { query: "public query", max_results: 3, snippet_max_length: 800 });

  // 错误消息提取
  const errCfg = configWith({ services: [svc("k3", "keenable", "Keenable", base + "/keenable-err")] });
  await assert.rejects(tool(serverTools(errCfg), "search_web").run!({ query: "x" }, ctx(errCfg)), /HTTP 400："query" is required/);

  // 服务器默认项（免 Key 与有 Key 均可）、组织策略与 API 日志分类
  const keylessPlan = serverDefaults({ SERVER_DEFAULTS: JSON.stringify({ search: { kind: "keenable" } }) });
  assert.equal(keylessPlan?.services[0]?.kind, "keenable");
  assert.equal(keylessPlan?.keys.search, undefined);
  const keyedPlan = serverDefaults({ SERVER_DEFAULTS: JSON.stringify({ search: { kind: "keenable" } }), SERVER_SEARCH_API_KEY: "keen_srv" });
  assert.equal(keyedPlan?.keys.search, "keen_srv");
  assert.equal(orgAllows({}, "services", svc("k1", "keenable", "Keenable")), true);
  assert.equal(inferKind("api.keenable.ai", "/v1/search"), "search");
  assert.equal(inferKind("api.keenable.ai", "/v1/search/public"), "search");
  assert.equal(inferKind("api.keenable.ai", "/v1/fetch"), "extract");
});

// MARK: 网页

test("htmlToText", () => {
  const html = `<html><head><style>.a{}</style><script>var x=1</script></head>
  <body><!-- 注释 --><h1>标题</h1><p>第一段&nbsp;文字 &lt;tag&gt; &amp;lt;</p><div>第二段</div><svg><text>图</text></svg>
  <ul><li>项一</li><li>项二</li></ul></body></html>`;
  assert.equal(htmlToText(html), "标题 \n第一段 文字 <tag> &lt; \n第二段 \n\n项一 \n项二");
});

test("htmlToMarkdown：标题、列表、代码块、表格、图片、公式都留着，地址补全（#168）", () => {
  const html = readFileSync(new URL("./fixtures/web/paper.html", import.meta.url), "utf8");
  const md = htmlToMarkdown(html, new URL("https://arxiv.org/html/2610.14224v1/"));
  // 不是正文的：脚本、样式、导航
  for (const gone of ["injected", "color:red", "Listing", "Sample Paper & Notes", "⬇", "t.gif"]) assert.ok(!md.includes(gone), gone);
  for (const part of [
    "# Sample Paper: Structure *Matters*\n\nAda Lovelace\n\n## 1 Introduction\n\n",
    "We study **structured** translation of [web pages](https://arxiv.org/abs/1234.5678) and cite [1]. Inline `fetch_webpage` matters; so does $E=mc^{2}$.",
    "\n\n![Architecture overview](https://arxiv.org/html/2610.14224v1/x1.png)\n\nFigure 1: The pipeline.\n\n### 1.1 Contributions\n\n",
    "- Keep headings\n- Keep code & lists\n\n  1. nested one\n  2. nested two\n\n## 2 Method\n\n",
    "```python\ndef f(x):\n    if x < 1:\n        return \"<b>\"\n\n    return x * 2\n```",
    "```\nSELECT *\nFROM t;\n```",
    "\n\n> Structure is meaning.\n\n$$a^{2}+b^{2}=c^{2}$$\n\n(1)\n\n",
    "| Model | BLEU |\n| --- | --- |\n| Base \\| plain | 31.2 |\n| Ours | **35.9** |",
    "![lazy pic](https://cdn.example.org/img/a%20b.png)",
    "\n\n---\n\nFirst line\nsecond line",
  ]) assert.ok(md.includes(part), `缺少：${part}\n\n${md}`);
  // <base href> 定基准地址；没闭合的标签、实体、危险地址
  assert.equal(baseURL(`<head><base href="/html/2610.14224v1/"></head>`, new URL("https://arxiv.org/html/2610.14224v1")).href, "https://arxiv.org/html/2610.14224v1/");
  assert.equal(htmlToMarkdown(`<p>a &amp;lt; b &#x4E2D;&#25991;<p>second <a href="javascript:alert(1)">x</a> <a href="https://a.b/c">https://a.b/c</a><ul><li>one<li>two</ul>`),
    "a &lt; b 中文\n\nsecond x <https://a.b/c>\n\n- one\n- two");
  // 用表格排版的页面：不画成表格
  assert.equal(htmlToMarkdown(`<table><tr><td><p>左栏第一段</p><p>左栏第二段</p></td><td>右栏</td></tr></table>`), "左栏第一段\n\n左栏第二段\n\n右栏");
});

test("fetch_webpage：本机提取（article 正文、标题、截断）", async () => {
  const para = "这是一段很长的正文内容。".repeat(100);
  routes.set("/page", (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<html><head><title>测试 &amp; 页面</title></head><body><nav>导航栏</nav>
      <article><h1>文章</h1><p>${para}</p></article><footer>页脚</footer></body></html>`);
  });
  routes.set("/plain", (_req, res) => { res.writeHead(200, { "Content-Type": "text/plain" }); res.end("<b>原样</b>"); });
  const cfg = configWith({ services: [svc("e1", "localExtract", "本机提取")] });
  const t = tool(serverTools(cfg), "fetch_webpage");
  const out = await t.run!({ url: base + "/page" }, ctx(cfg));
  assert.ok(out.text.startsWith(`来源：${base}/page（本机）\n标题：测试 & 页面\n\n# 文章\n\n这是一段`), out.text.slice(0, 200));
  assert.ok(!out.text.includes("导航栏") && !out.text.includes("页脚"));
  assert.ok(out.text.includes(para));
  const ua = lastTo("/page").headers["user-agent"] ?? "";
  assert.match(ua, /iPhone/);

  // 一段最少 1000 字；没读完时给出下一段的 offset
  const short = await t.run!({ url: base + "/page", max_chars: 10 }, ctx(cfg));
  assert.match(short.text, /这一段是第 0–1000 字[\s\S]*用 offset=1000 继续读/);

  const plain = await t.run!({ url: base + "/plain" }, ctx(cfg));
  assert.equal(plain.text, `来源：${base}/plain（本机）\n\n<b>原样</b>`);

  await assert.rejects(t.run!({ url: "ftp://x" }, ctx(cfg)), /需要有效的 http\(s\) url/);
  await assert.rejects(t.run!({ url: base + "/missing" }, ctx(cfg)), /网页返回 HTTP 404/);
});

test("fetch_webpage：X 的帖子和长文从配置的接口取（X_POST_API），没配置时不发请求", async () => {
  const { xStatusId, xPostMarkdown } = await import("../src/tools/xpost");
  const id = (u: string) => xStatusId(new URL(u));
  assert.equal(id("https://x.com/someone/status/2132159151375876178?s=20"), "2132159151375876178");
  assert.equal(id("https://twitter.com/i/web/status/20"), "20");
  assert.equal(id("https://mobile.twitter.com/a_b/status/20/photo/1"), "20");
  for (const u of ["https://x.com/someone", "https://x.com/i/article/2132157682358644736", "https://example.com/a/status/20", "https://notx.com/a/status/20"])
    assert.equal(id(u), null, u);

  // 和接口返回的结构一样（Draft.js 的 blocks，entityMap 是 [{key,value}]），内容是合成的
  const article = { title: "交付手册", preview_text: "预览", created_at: "2026-12-13T17:02:09.000Z",
    cover_media: { media_info: { original_img_url: "https://pbs.twimg.com/media/cover.png" } },
    media_entities: [{ media_id: "900", media_info: { original_img_url: "https://pbs.twimg.com/media/inline.png" } }],
    content: {
      blocks: [
        { type: "unstyled", text: "先看 重点 再看链接。", inlineStyleRanges: [{ offset: 3, length: 2, style: "Bold" }], entityRanges: [{ key: 1, offset: 8, length: 2 }] },
        { type: "header-two", text: "步骤", inlineStyleRanges: [], entityRanges: [] },
        { type: "unordered-list-item", text: "第一步", inlineStyleRanges: [], entityRanges: [] },
        { type: "unordered-list-item", text: "第二步", inlineStyleRanges: [{ offset: 0, length: 3, style: "Italic" }], entityRanges: [] },
        { type: "atomic", text: " ", inlineStyleRanges: [], entityRanges: [{ key: 2, offset: 0, length: 1 }] },
        { type: "atomic", text: " ", inlineStyleRanges: [], entityRanges: [{ key: 0, offset: 0, length: 1 }] },
        { type: "blockquote", text: "引用的话", inlineStyleRanges: [], entityRanges: [] },
        { type: "ordered-list-item", text: "甲", inlineStyleRanges: [], entityRanges: [] },
        { type: "ordered-list-item", text: "乙", inlineStyleRanges: [], entityRanges: [] },
        { type: "atomic", text: " ", inlineStyleRanges: [], entityRanges: [{ key: 3, offset: 0, length: 1 }] },
      ],
      entityMap: [
        { key: "0", value: { type: "DIVIDER", mutability: "Immutable", data: {} } },
        { key: "1", value: { type: "LINK", mutability: "Mutable", data: { url: "https://example.com/doc" } } },
        { key: "2", value: { type: "MEDIA", mutability: "Immutable", data: { mediaItems: [{ mediaId: "900" }] } } },
        { key: "3", value: { type: "MARKDOWN", mutability: "Mutable", data: { markdown: "```js\nlet a = 1\n```" } } },
      ],
    } };
  const status = { url: "https://x.com/someone/status/777", id: "777", text: "https://x.com/i/article/1",
    author: { name: "某人", screen_name: "someone" }, created_at: "Sun Dec 13 17:02:09 +0000 2026", article };
  assert.equal(xPostMarkdown(status).content, [
    "# 交付手册", "某人 @someone · Sun Dec 13 17:02:09 +0000 2026", "![](https://pbs.twimg.com/media/cover.png)",
    "先看 **重点** 再看[链接](https://example.com/doc)。", "## 步骤", "- 第一步\n- *第二步*",
    "![](https://pbs.twimg.com/media/inline.png)", "---", "> 引用的话", "1. 甲\n2. 乙", "```js\nlet a = 1\n```",
  ].join("\n\n"));
  const plain = xPostMarkdown({ text: "一条普通的帖子", author: { name: "某人", screen_name: "someone" },
    media: { all: [{ type: "photo", url: "https://pbs.twimg.com/media/a.jpg", altText: "图" }] },
    quote: { text: "被引用的", url: "https://x.com/b/status/5", author: { screen_name: "b" } } });
  assert.equal(plain.content, "某人 @someone\n\n一条普通的帖子\n\n![图](https://pbs.twimg.com/media/a.jpg)\n\n> @b\n> 被引用的\n> https://x.com/b/status/5");

  routes.set("/fx/2/status/777", (_req, res) => json(res, { code: 200, status }));
  routes.set("/fx/2/status/404", (_req, res) => json(res, { code: 404, message: "NOT_FOUND" }, 404));
  const cfg = configWith({ services: [svc("e1", "localExtract", "本机提取")] });
  const t = tool(serverTools(cfg), "fetch_webpage");
  const withAPI = { ...ctx(cfg), env: { X_POST_API: base + "/fx/" } } as unknown as ToolContext;
  const out = await t.run!({ url: "https://x.com/someone/status/777" }, withAPI);
  assert.ok(out.text.startsWith(`来源：https://x.com/someone/status/777（${base.replace("http://", "")}）\n标题：交付手册\n\n# 交付手册`), out.text.slice(0, 200));
  assert.match(out.text, /\*\*重点\*\*/);
  assert.equal(lastTo("/fx/2/status/777").headers.accept, "application/json");
  assert.match(String(lastTo("/fx/2/status/777").headers["user-agent"]), /^Ardelva\//);
  // 只把帖子编号发给接口；别的网页不经过它
  const before = log.length;
  routes.set("/other", (_req, res) => { res.writeHead(200, { "Content-Type": "text/plain" }); res.end("别的网页"); });
  await t.run!({ url: base + "/other" }, withAPI);
  assert.deepEqual(log.slice(before).map((l) => l.url), ["/other"]);
  // 没配置接口时不发请求；接口没有这条帖子时报错，由调用方改为照常抓网页
  const { fetchXPost } = await import("../src/tools/xpost");
  const seen = log.length;
  assert.equal(await fetchXPost(new URL("https://x.com/someone/status/777"), undefined), null);
  assert.equal(await fetchXPost(new URL("https://example.com/a"), base + "/fx"), null);
  assert.equal(log.length, seen);
  await assert.rejects(fetchXPost(new URL("https://x.com/someone/status/404"), base + "/fx"), /HTTP 404/);
});

test("fetch_webpage：Jina Reader", async () => {
  const jinaHandler: Handler = (req, res) => {
    json(res, { code: 200, data: { title: "Jina 标题", content: "# Markdown 正文", url: req.url.slice(1) } });
  };
  routes.set("/https://example.com/a", jinaHandler);
  const cfg = configWith({
    services: [svc("e1", "localExtract", "本机提取"), svc("e2", "jinaReader", "Jina Reader", base + "/")],
    activeServiceIDs: { extract: "e2" },
  });
  const t = tool(serverTools(cfg), "fetch_webpage");
  assert.deepEqual((t.schema as any).properties.engine.enum, ["本机提取", "Jina Reader"]);
  const out = await t.run!({ url: "https://example.com/a" }, ctx(cfg, { "service.e2": "jina-key" }));
  assert.equal(out.text, "来源：https://example.com/a（Jina Reader）\n标题：Jina 标题\n\n# Markdown 正文");
  const req = lastTo("/https://example.com/a");
  assert.equal(req.headers.authorization, "Bearer jina-key");
  assert.equal(req.headers["x-return-format"], "markdown");
  assert.equal(req.headers.accept, "application/json");
});

function makePDF(pages: string[]): Uint8Array {
  const objs: string[] = ["<< /Type /Catalog /Pages 2 0 R >>"];
  objs.push(`<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + i * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`);
  const fontId = 3 + pages.length * 2;
  pages.forEach((t, i) => {
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents ${4 + i * 2} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`);
    const s = t ? `BT /F1 12 Tf 20 100 Td (${t}) Tj ET` : "";
    objs.push(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
  });
  objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  let out = "%PDF-1.4\n";
  const offs: number[] = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map((o) => String(o).padStart(10, "0") + " 00000 n \n").join("");
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

test("fetch_webpage：网上的 PDF 在服务器上解析全文（即使选了 Jina），按页标页码", async () => {
  const pdf = makePDF(["First page of the policy document text", "Second page explains the job differences"]);
  routes.set("/policy.pdf", (_req, res) => { res.writeHead(200, { "Content-Type": "application/pdf" }); res.end(Buffer.from(pdf)); });
  // 地址不以 .pdf 结尾、类型也没写对：按文件头识别
  routes.set("/download", (_req, res) => { res.writeHead(200, { "Content-Type": "application/octet-stream" }); res.end(Buffer.from(pdf)); });
  const jina = configWith({ services: [svc("e2", "jinaReader", "Jina Reader", base + "/")], activeServiceIDs: { extract: "e2" } });
  const before = log.length;
  const out = await tool(serverTools(jina), "fetch_webpage").run!({ url: base + "/policy.pdf" }, ctx(jina));
  assert.match(out.text, /本机解析 PDF · 2 页/);
  assert.match(out.text, /--- 第 1 页 ---\nFirst page[\s\S]*--- 第 2 页 ---\nSecond page explains the job differences/);
  assert.ok(!log.slice(before).some((l) => l.url.startsWith("/http")), "PDF 不交给 Jina");
  const local = configWith({});
  const imported = await readWebPage(new URL(base + "/download"), local, ctx(local));
  assert.deepEqual(Object.keys(imported).sort(), ["content", "source", "title"]);
  const out2 = await tool(serverTools(local), "fetch_webpage").run!({ url: base + "/download" }, ctx(local));
  assert.match(out2.text, /Second page explains/);
  const read = tool(serverTools(local), "fetch_webpage");
  const page = await read.run!({ url: base + "/download", pages: "2" }, ctx(local));
  assert.match(page.text, /Second page explains/);
  assert.doesNotMatch(page.text, /First page/);
  const results = await read.run!({ url: base + "/download", query: "DIFFERENCES" }, ctx(local));
  assert.match(results.text, /pages=2 .*job differences/);
  assert.equal(log.slice(before).filter(l => l.url === "/download").length, 1);
});

test("fetch_webpage：长内容分段读，offset 接着读，翻页不重新下载", async () => {
  const para = (i: number) => `第 ${i} 段：` + "内容".repeat(200);
  const html = `<html><body><article>${Array.from({ length: 120 }, (_, i) => `<p>${para(i)}</p>`).join("")}</article></body></html>`;
  routes.set("/long", (_req, res) => { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(html); });
  const cfg = configWith({});
  const t = tool(serverTools(cfg), "fetch_webpage");
  const hits = () => log.filter((l) => l.url === "/long").length;
  const first = await t.run!({ url: base + "/long" }, ctx(cfg));
  assert.ok(first.text.length <= 20_000, "不超过运行器的上限");
  const next = /用 offset=(\d+) 继续读/.exec(first.text);
  assert.ok(next, first.text.slice(-200));
  assert.match(first.text, /全文 \d+ 字，这一段是第 0–\d+ 字/);
  assert.match(first.text, /第 0 段/);
  let offset = Number(next![1]);
  let last = "";
  for (let i = 0; i < 10 && offset >= 0; i++) {
    last = (await t.run!({ url: base + "/long", offset }, ctx(cfg))).text;
    const m = /用 offset=(\d+) 继续读/.exec(last);
    offset = m ? Number(m[1]) : -1;
  }
  assert.match(last, /第 119 段/);
  assert.match(last, /已读到结尾/);
  assert.equal(hits(), 1, "翻页用缓存");
  // max_chars 不能超过一段的上限
  assert.ok((await t.run!({ url: base + "/long", max_chars: 100000 }, ctx(cfg))).text.length <= 20_000);
});

// MARK: HTTP

test("http_request：GET JSON 美化、POST 默认 Content-Type、HTML 转文字", async () => {
  routes.set("/api", (req, res) => {
    if (req.method === "GET") json(res, { b: 2, a: [1, { d: 1, c: 2 }] });
    else json(res, { got: req.body, ctype: req.headers["content-type"], x: req.headers["x-test"] }, 201);
  });
  routes.set("/html", (_req, res) => { res.writeHead(200, { "Content-Type": "text/html" }); res.end("<p>你好</p><p>世界</p>"); });
  routes.set("/bin", (_req, res) => { res.writeHead(200, { "Content-Type": "application/octet-stream" }); res.end(Buffer.from([0xff, 0xfe, 0x00, 0x81])); });
  const t = tool(serverTools(configWith({})), "http_request");
  const c = ctx(configWith({}));
  const get = await t.run!({ method: "GET", url: base + "/api" }, c);
  assert.equal(get.text, `HTTP 200\nContent-Type: application/json; charset=utf-8\n\n{\n  "a": [\n    1,\n    {\n      "c": 2,\n      "d": 1\n    }\n  ],\n  "b": 2\n}`);
  const post = await t.run!({ method: "post", url: base + "/api", body: "{\"k\":1}", headers: { "X-Test": 5 } }, c);
  assert.match(post.text, /^HTTP 201\n/);
  assert.match(post.text, /"ctype": "application\/json"/);
  assert.match(post.text, /"got": "\{\\"k\\":1\}"/);
  assert.match(post.text, /"x": "5"/);
  const html = await t.run!({ method: "GET", url: base + "/html" }, c);
  assert.equal(html.text, "HTTP 200\nContent-Type: text/html\n\n你好 \n世界");
  const bin = await t.run!({ method: "GET", url: base + "/bin" }, c);
  assert.match(bin.text, /<二进制内容 4 字节，类型 application\/octet-stream>/);
  // GET 不带请求体
  await t.run!({ method: "GET", url: base + "/api", body: "忽略" }, c);
  assert.equal(lastTo("/api").body, "");
  await assert.rejects(t.run!({ method: "GET", url: "not a url" }, c), /url 无效/);
});

// MARK: 自定义工具

test("自定义工具：占位符填充（URL 编码、JSON 转义、SECRET）", async () => {
  routes.set("/custom/x", (req, res) => json(res, { ok: true, method: req.method }));
  const def: CustomToolDef = {
    id: "ct1", name: "my_api", description: "", method: "post",
    urlTemplate: base + "/custom/x?q={{q}}&key={{SECRET}}&n={{n}}",
    headers: "Authorization: Token {{SECRET}}\nX-Raw: {{q}}",
    bodyTemplate: `{"text": "{{q}}", "n": {{n}}, "obj": "{{obj}}"}`,
    params: [
      { id: "1", name: "q", type: "string", description: "查询", required: true },
      { id: "2", name: "n", type: "number", description: "数量", required: false },
      { id: "3", name: "obj", type: "object", description: "对象", required: false },
      { id: "4", name: "", type: "string", description: "空名字忽略", required: false },
    ],
    requiresApproval: true, enabled: true,
  };
  const cfg = configWith({ customTools: [def] });
  const t = tool(serverTools(cfg), "my_api");
  assert.equal(t.description, `调用 ${def.urlTemplate}`);
  assert.deepEqual(t.schema, {
    type: "object",
    properties: { q: { type: "string", description: "查询" }, n: { type: "number", description: "数量" }, obj: { type: "object", description: "对象" } },
    required: ["q"],
  });
  assert.equal(t.untrusted, true);
  assert.equal(t.sideEffect, true);
  assert.equal(t.needsApproval!({}), true);

  const q = `他说 "你好" & a/b?c=d\n'x'(y)*`;
  const out = await t.run!({ q, n: 3, obj: { a: 1 } }, ctx(cfg, { "tool.ct1": "s3cr+t" }));
  assert.match(out.text, /^HTTP 200\n/);
  const req = lastTo("/custom/x");
  assert.equal(req.method, "POST");
  const rawQuery = req.url.split("?")[1];
  assert.equal(rawQuery, `q=${encodeStrict(q)}&key=s3cr+t&n=3`);
  assert.ok(!/[!'()*&=?/ ]/.test(encodeStrict(q).replace(/%[0-9A-F]{2}/g, "")));
  assert.equal(new URL(req.url, base).searchParams.get("q"), q);
  assert.equal(req.headers.authorization, "Token s3cr+t");
  assert.equal(req.headers["content-type"], "application/json");
  const body = JSON.parse(req.body);
  assert.deepEqual(body, { text: q, n: 3, obj: `{"a":1}` });

  // GET：不发请求体，没有副作用标记
  const getDef: CustomToolDef = { ...def, id: "ct2", name: "get_api", method: "GET", requiresApproval: false };
  const g = tool(serverTools(configWith({ customTools: [getDef] })), "get_api");
  assert.equal(g.sideEffect, false);
  assert.equal(g.needsApproval!({}), false);
  await g.run!({ q: "z" }, ctx(cfg));
  assert.equal(lastTo("/custom/x").body, "");
  assert.equal(lastTo("/custom/x").headers.authorization, "Token");
});

// MARK: 地图

test("高德 search_places / geocode：解析、GCJ-02 说明、坐标转换、near 规则", async () => {
  routes.set("/v5/place/around", (_req, res) => json(res, {
    status: "1", info: "OK",
    pois: [
      { name: "星巴克", location: "121.480000,31.236000", pname: "上海市", cityname: "上海市", adname: "黄浦区",
        address: "南京东路1号", distance: "350", type: "餐饮服务;咖啡厅;星巴克咖啡", business: { tel: "021-123", rating: "4.6" } },
      { name: "Manner", location: "121.49,31.24", pname: "上海市", cityname: "上海市", adname: "黄浦区",
        address: [], distance: "1234", type: "餐饮服务;咖啡厅", business: {} },
      { name: "坏数据", location: "" },
    ],
  }));
  routes.set("/v5/place/text", (_req, res) => json(res, { status: "1", pois: [] }));
  routes.set("/v3/geocode/geo", (req, res) => {
    const a = new URL(req.url, base).searchParams.get("address");
    if (a === "不存在") return json(res, { status: "1", geocodes: [] });
    if (a === "坏Key") return json(res, { status: "0", info: "INVALID_USER_KEY" });
    json(res, { status: "1", geocodes: [{ formatted_address: "上海市黄浦区人民广场", location: "121.475,31.232" }] });
  });
  const cfg = configWith({ services: [svc("m1", "amap", "高德地图", base)] });
  const tools = mapsTools(cfg);
  const sp = tool(tools, "search_places"), gc = tool(tools, "geocode");
  const c = ctx(cfg, { "service.m1": "amap-key" });

  // 坐标（WGS84）→ 转成 GCJ-02 再查
  const out = await sp.run!({ query: "咖啡", near: "31.230416, 121.473701", radius_m: 50, count: 30 }, c);
  const req = new URL(lastTo("/v5/place/around").url, base).searchParams;
  const g = CoordConvert.wgs84ToGcj02({ latitude: 31.230416, longitude: 121.473701 });
  assert.equal(req.get("location"), `${g.longitude.toFixed(6)},${g.latitude.toFixed(6)}`);
  assert.notEqual(req.get("location"), "121.473701,31.230416");
  assert.equal(req.get("radius"), "100");
  assert.equal(req.get("page_size"), "20");
  assert.equal(req.get("key"), "amap-key");
  assert.equal(req.get("output"), "JSON");
  assert.equal(req.get("sortrule"), "distance");
  assert.equal(out.text, [
    "[高德地图] 在坐标 31.230416,121.473701 附近找到 2 个结果（坐标为 GCJ-02（国内地图通用））：",
    "",
    "1. 星巴克（星巴克咖啡）\n   地址：上海市 上海市 黄浦区 南京东路1号\n   距离：约 350 米\n   评分：4.6\n   电话：021-123\n   坐标：31.236000, 121.480000",
    "2. Manner（咖啡厅）\n   地址：上海市 上海市 黄浦区\n   距离：约 1.2 公里\n   坐标：31.240000, 121.490000",
  ].join("\n"));

  // 地址：用高德地理编码，结果已是 GCJ-02，不再转换
  await sp.run!({ query: "咖啡", near: "人民广场" }, c);
  assert.equal(new URL(lastTo("/v5/place/around").url, base).searchParams.get("location"), "121.475000,31.232000");

  // 不限范围
  const none = await sp.run!({ query: "咖啡", near: "不限" }, c);
  assert.equal(none.text, "在不限范围附近没有找到「咖啡」。");

  // 当前位置无法在服务端获取
  for (const near of [undefined, "", "我的位置", "here"]) {
    await assert.rejects(sp.run!({ query: "咖啡", near }, c), (e: Error) => e instanceof ToolError && /get_current_location/.test(e.message) && /纬度,经度/.test(e.message));
  }
  await assert.rejects(sp.run!({ query: "咖啡", near: "不存在" }, c), /找不到地点：不存在/);
  await assert.rejects(sp.run!({ query: "咖啡", near: "1,2" }, ctx(cfg)), /高德地图需要 Key/);

  const geo = await gc.run!({ address: "人民广场" }, c);
  assert.equal(geo.text, "（坐标为 GCJ-02（国内地图通用））\n1. 上海市黄浦区人民广场\n   地址：上海市黄浦区人民广场\n   坐标：31.232000, 121.475000");
  assert.equal((await gc.run!({ address: "不存在" }, c)).text, "找不到「不存在」。");
  await assert.rejects(gc.run!({ address: "坏Key" }, c), /高德接口错误：INVALID_USER_KEY/);

  // 境外坐标不转换
  assert.deepEqual(CoordConvert.wgs84ToGcj02({ latitude: 40.7, longitude: -74 }), { latitude: 40.7, longitude: -74 });
});

test("Google search_places：距离按 WGS84 计算", async () => {
  routes.set("/v1/places:searchText", (_req, res) => json(res, {
    places: [{ displayName: { text: "Cafe" }, formattedAddress: "1 Main St", location: { latitude: 40.001, longitude: -74 },
      rating: 4.5, websiteUri: "https://cafe", primaryTypeDisplayName: { text: "咖啡店" } }],
  }));
  const cfg = configWith({ services: [svc("g", "googleMaps", "Google Maps", base)] });
  const out = await tool(mapsTools(cfg), "search_places").run!({ query: "cafe", near: "40,-74", radius_m: 1000 }, ctx(cfg, { "service.g": "gk" }));
  assert.match(out.text, /^\[Google Maps\] 在坐标 40,-74 附近找到 1 个结果（坐标为 WGS84）/);
  assert.match(out.text, /距离：约 111 米/);
  const req = lastTo("/v1/places:searchText");
  assert.equal(req.headers["x-goog-api-key"], "gk");
  assert.deepEqual(JSON.parse(req.body).locationBias.circle.center, { latitude: 40, longitude: -74 });
});

// MARK: MCP

interface MockMCP { mode: "json" | "sse"; sessions: Set<string>; calls: string[]; expireNext?: boolean }
function mountMCP(path: string, m: MockMCP) {
  let n = 0;
  routes.set(path, (req, res) => {
    const msg = JSON.parse(req.body);
    m.calls.push(msg.method);
    const sid = req.headers["mcp-session-id"] as string | undefined;
    if (req.headers.authorization !== "Bearer mcp-token") return json(res, { error: "no" }, 401);
    if (msg.method === "initialize") {
      const s = `sess-${++n}`;
      m.sessions.add(s);
      return json(res, { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "mock" } } }, 200, { "Mcp-Session-Id": s });
    }
    if (!sid || !m.sessions.has(sid)) { res.writeHead(404); return res.end("session not found"); }
    if (m.expireNext) { m.expireNext = false; m.sessions.delete(sid); res.writeHead(404); return res.end("expired"); }
    if (req.headers["mcp-protocol-version"] !== "2025-03-26") return json(res, { error: "bad version" }, 400);
    if (msg.method === "notifications/initialized") { res.writeHead(202); return res.end(); }
    let result: unknown;
    if (msg.method === "tools/list") {
      result = msg.params?.cursor === "p2"
        ? { tools: [{ name: "read.file", description: "读文件", annotations: { readOnlyHint: true } }] }
        : { tools: [{ name: "echo", description: "回声", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
            { name: "fail", title: "会失败" }], nextCursor: "p2" };
    } else if (msg.method === "tools/call") {
      const { name, arguments: args } = msg.params;
      if (name === "fail") result = { content: [{ type: "text", text: "出错了" }], isError: true };
      else if (name === "echo") result = { content: [{ type: "text", text: `echo:${args.text}` }, { type: "image", mimeType: "image/png", data: "QUJD" }, { type: "resource_link", name: "doc", uri: "file:///a" }] };
      else return json(res, { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "未知工具" } });
    }
    const reply = { jsonrpc: "2.0", id: msg.id, result };
    if (m.mode === "sse") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      // 先发一条无关通知，再分两段发响应，测试按行缓冲
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}\n\n`);
      const s = `event: message\ndata: ${JSON.stringify(reply)}\n\n`;
      res.write(s.slice(0, 20));
      setTimeout(() => { res.end(s.slice(20)); }, 10);
    } else {
      json(res, reply);
    }
  });
}

for (const mode of ["json", "sse"] as const) {
  test(`MCP（${mode} 响应）：会话、分页、调用、过期重连`, async () => {
    const m: MockMCP = { mode, sessions: new Set(), calls: [] };
    mountMCP(`/mcp-${mode}`, m);
    const servers: MCPServer[] = [
      { id: "srv1", name: "My Tools!", url: `${base}/mcp-${mode}`, headers: "X-Extra: 1", enabled: true, requiresApproval: false },
      { id: "srv2", name: "坏的", url: `${base}/nothing`, headers: "", enabled: true, requiresApproval: false },
      { id: "srv3", name: "关闭", url: `${base}/x`, headers: "", enabled: false, requiresApproval: false },
    ];
    const secret = async (k: string) => (k === "mcp.srv1" || k === "mcp.srv2" ? "mcp-token" : "");
    const { tools, errors } = await loadMCPTools(servers, secret);
    assert.deepEqual(tools.map((t) => t.name), ["My_Tools___echo", "My_Tools___fail", "My_Tools___read_file"]);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^MCP 服务器「坏的」连接失败：MCP HTTP 404/);
    assert.deepEqual(m.calls, ["initialize", "notifications/initialized", "tools/list", "tools/list"]);
    assert.equal(lastTo(`/mcp-${mode}`).headers["x-extra"], "1");

    const echo = tool(tools, "My_Tools___echo");
    assert.equal(echo.description, "[MCP: My Tools!] 回声");
    assert.equal(echo.untrusted, true);
    assert.equal(echo.sideEffect, true);
    assert.equal(echo.needsApproval!({}), false);
    assert.equal(tool(tools, "My_Tools___read_file").sideEffect, false);
    assert.deepEqual(tool(tools, "My_Tools___fail").schema, { type: "object", properties: {} });
    assert.equal(tool(tools, "My_Tools___fail").description, "[MCP: My Tools!] 会失败");

    const saved: { filename: string; mime: string; size: number }[] = [];
    const c = {
      ...ctx(configWith({}), { "mcp.srv1": "mcp-token" }),
      saveFile: async (bytes: Uint8Array, filename: string, mime: string) => {
        saved.push({ filename, mime, size: bytes.byteLength });
        return { id: "f1", filename, size: bytes.byteLength, remoteKey: "r2/f1" };
      },
    };
    const out = await echo.run!({ text: "你好" }, c);
    assert.equal(out.text, "echo:你好\n[图片 image/png，已附加供查看]\n[链接 doc file:///a]");
    assert.equal(out.attachments?.length, 1);
    assert.equal(out.attachments?.[0].kind, "image");
    assert.equal(out.attachments?.[0].fileKey, "r2/f1");
    assert.equal(out.files?.length, 1);
    assert.equal(saved.length, 1);
    // 复用缓存的会话，不重新初始化
    assert.deepEqual(m.calls.slice(4), ["tools/call"]);
    assert.equal(lastTo(`/mcp-${mode}`).headers["mcp-session-id"], "sess-1");

    await assert.rejects(tool(tools, "My_Tools___fail").run!({}, c), /出错了/);

    // 会话过期 → 重新初始化后重试
    m.expireNext = true;
    const again = await echo.run!({ text: "再来" }, c);
    assert.match(again.text, /^echo:再来/);
    assert.deepEqual(m.calls.slice(-4), ["tools/call", "initialize", "notifications/initialized", "tools/call"]);
    assert.equal(lastTo(`/mcp-${mode}`).headers["mcp-session-id"], "sess-2");

    // 令牌错误
    const bad = await loadMCPTools([servers[0]], async () => "wrong");
    assert.equal(bad.tools.length, 0);
    assert.match(bad.errors[0], /认证失败/);
  });
}

test("MCP：JSON-RPC 错误与工具名规则", async () => {
  const m: MockMCP = { mode: "json", sessions: new Set(), calls: [] };
  mountMCP("/mcp-err", m);
  const s: MCPServer = { id: "e", name: "中文", url: `${base}/mcp-err`, headers: "", enabled: true, requiresApproval: true };
  const { tools } = await loadMCPTools([s], async () => "mcp-token");
  assert.equal(tools[0].name, "s1__echo");
  assert.equal(tools[0].needsApproval!({}), true);
  // 直接调用一个服务器上不存在的工具
  await assert.rejects(mcpClient(s, "mcp-token").callTool("nope", {}), /MCP 错误：未知工具/);
  assert.equal(exposedName(0, { ...s, name: "a".repeat(40) }, "t".repeat(80)).length, 64);
});

test("mdLink：转义标题方括号和 URL 括号", () => {
  assert.equal(mdLink("A [b] c", "https://x.org/wiki/Foo_(bar) q"), "[A \\[b\\] c](https://x.org/wiki/Foo_%28bar%29%20q)");
  assert.equal(mdLink("  ", "https://x.org"), "[https://x.org](https://x.org)");
});

test("MCP：相同的组织配置在两个用户间隔离，在同一用户内复用，令牌变更后重建", async () => {
  const m: MockMCP = { mode: "json", sessions: new Set(), calls: [] };
  mountMCP("/mcp-shared", m);
  const s: MCPServer = { id: "shared", name: "shared", url: base + "/mcp-shared", headers: "", enabled: true, requiresApproval: false };
  const a = new Map(), b = new Map();
  for (const sessions of [a, a, b]) {
    const result = await loadMCPTools([s], async () => "mcp-token", undefined, sessions);
    assert.deepEqual(result.errors, []);
  }
  assert.equal(m.calls.filter(c => c === "initialize").length, 2);
  const first = mcpClient(s, "mcp-token", a);
  assert.notEqual(first, mcpClient(s, "mcp-token", b));
  assert.notEqual(first, mcpClient(s, "rotated", a));
});

test("默认 Parallel 读全文，摘要不冒充全文，失败不自动转发到 Jina", async (t) => {
  const cfg = configWith({ services: [
    svc("p", "parallelExtract", "Parallel.ai Extract"), svc("j", "jinaReader", "Jina Reader", base),
  ] });
  const calls: string[] = [];
  t.mock.method(MCPClient.prototype, "callTool", async function(this: MCPClient, name: string, args: Record<string, unknown>) {
    calls.push(this.token + ":" + name + ":" + args.full_content);
    const url = String(args.urls);
    const page = url.endsWith("ok") ? { full_content:"全文" } : { excerpts:["摘要"] };
    return { text: JSON.stringify({results:[page]}), isError: false };
  });
  const web = tool(serverTools(cfg), "fetch_webpage");
  const context = ctx(cfg, { "service.p":"parallel-key", "service.j":"jina-key" });
  const url = "https://example.com/parallel";
  routes.set("/" + url, (req, res) => json(res, { data:{content:"备用正文"} }));
  assert.match((await web.run!({url:url+"ok"}, context)).text, /全文/);
  await assert.rejects(web.run!({url},context),/未返回网页全文/);
  assert.match((await web.run!({url,engine:"Jina Reader"}, context)).text, /备用正文/);
  assert.equal(lastTo("/" + url).headers.authorization, "Bearer jina-key");
  await assert.rejects(web.run!({url, engine:"Parallel.ai Extract"}, context), /未返回网页全文/);
  assert.deepEqual(calls, Array(3).fill("parallel-key:web_fetch:true"));
});

test("htmlToMarkdown：隐藏的空元素不截断后面的正文，链接包着的图片地址不错位（#173 评审 R1、R3）", async () => {
  for (const html of [
    `<p>First</p><hr aria-hidden="true"><h2>Second</h2><p>Last</p>`,
    `<p>First</p><br aria-hidden="true"><h2>Second</h2><p>Last</p>`,
    `<p>First</p><img aria-hidden="true" src="x.png"><wbr aria-hidden="true"><h2>Second</h2><p>Last</p>`,
  ]) {
    const md = htmlToMarkdown(html);
    assert.ok(md.includes("First") && md.includes("## Second") && md.includes("Last"), md);
  }
  // 隐藏的容器照样整段跳过，跳过之后的正文还在
  const nested = htmlToMarkdown(`<p>A</p><div aria-hidden="true"><div><p>hidden</p></div><br><hr></div><p>B</p>`);
  assert.ok(!nested.includes("hidden") && nested.includes("A") && nested.includes("B"), nested);

  const md = htmlToMarkdown(`<p>See <a href="https://e.org/big"><img alt="Fig [1]" src="https://e.org/small.png"></a> here</p>`);
  const { fromMarkdown } = await import("mdast-util-from-markdown");
  const nodes: { type: string; url?: string; alt?: string }[] = [];
  const walk = (n: { type: string; url?: string; alt?: string; children?: unknown[] }) => { nodes.push(n); for (const c of n.children ?? []) walk(c as never); };
  walk(fromMarkdown(md) as never);
  assert.deepEqual(nodes.filter((n) => n.type === "link").map((n) => n.url), ["https://e.org/big"], md);
  assert.deepEqual(nodes.filter((n) => n.type === "image").map((n) => [n.url, n.alt]), [["https://e.org/small.png", "Fig 1"]], md);
  // 页面自带的占位控制字符不会被当成图片、代码块
  assert.equal(htmlToMarkdown("<p>a\u00010\u0001b\u00000\u0000c</p>"), "a0b0c");
});

test("direct search prioritizes Parallel regardless of list order, respects selection and never retries with Exa",async t=>{
  const config=configWith({services:[svc("ex","exa","Exa",base),svc("pa","parallelSearch","Parallel")]});
  const calls:string[]=[];
  t.mock.method(MCPClient.prototype,"callTool",async()=>{
    calls.push("parallel");
    if(calls.length>1) throw new ToolError("429");
    return {text:JSON.stringify({results:[{url:"https://example.com",title:"ok"}]}),isError:false};
  });
  routes.set("/search",(_,res)=>{calls.push("exa");json(res,{results:[]})});
  const run=()=>tool(serverTools(config),"search_web").run!({query:"x"},ctx(config));
  await run();
  await assert.rejects(run(),/429/);
  config.activeServiceIDs.search="ex";
  await run();
  assert.deepEqual(calls,["parallel","parallel","exa"]);
});

test("automatic search preserves unrelated defaults and explicitly selectable Exa",async t=>{
  const config = configWith({services:[svc("t","tavily","Tavily",base),
    svc("p","parallelSearch","Parallel"),{...svc("e","exa","Exa",base),managedBy:{id:"org",name:"team"}}]});
  t.mock.method(MCPClient.prototype,"callTool",async()=>{ throw new ToolError("429"); });
  routes.set("/search",(_,res)=>json(res,{results:[]}));
  const run=(engine?:string)=>tool(serverTools(config),"search_web").run!({query:"x",engine},ctx(config));
  assert.match((await run()).text,/Tavily/);
  config.services.shift();
  assert.match((await run("Exa")).text,/Exa/);
  await assert.rejects(run(),/429/);
});

test("Parallel first keeps both explicit Exa variants and their approval checks", async () => {
  for (const name of ["Exa__web_search_exa", "search_web"]) {
    const calls:string[]=[];
    const parallel:AgentToolDef={name:"Parallel__web_search",schema:{},description:"",where:"server",
      run:async()=>{calls.push("Parallel");throw new ToolError("429")}};
    const exa:AgentToolDef={...parallel,name,needsApproval:()=>true,
      run:async()=>{calls.push("Exa");return {text:"result"}}};
    const list=[exa,parallel];
    prioritizeParallel(list,parallel,exa);
    assert.deepEqual(list.map(t=>t.name),[parallel.name,name]);
    const context=ctx(configWith({}));
    await assert.rejects(list[0].run!({},context),/429/);
    assert.deepEqual(calls,["Parallel"]);
    assert.equal(list[1].needsApproval?.({}),true);
    assert.match(list[1].description,/明确选择 Exa/);
    await list[1].run!({},context);
    assert.deepEqual(calls,["Parallel","Exa"]);
  }
});

test("整组图片限定用户指定的原帖和固定媒体源", async () => {
  const { requestedGallery, photoSource } = await import("../src/tools/web");
  const url = new URL("https://x.com/a/status/123");
  assert.ok(requestedGallery(url, url + "?s=46 把这个帖子里面的所有页面抽出来 翻译成中文 再生成svg/png"));
  assert.ok(!requestedGallery(url, "https://x.com/a/status/124 读取全部图片"));
  assert.ok(!requestedGallery(url, url + " 总结这条帖子"));
  assert.equal(photoSource("https://pbs.twimg.com/media/A-b_1.jpg?q=private")?.href, "https://pbs.twimg.com/media/A-b_1.jpg?name=orig");
  for (const u of ["https://pbs.twimg.com.evil.test/media/x.jpg", "https://pbs.twig.com/media/x.jpg", "https://pbs.twimg.com/media/../x.jpg", "http://pbs.twimg.com/media/x.jpg"])
    assert.equal(photoSource(u), null);
});

test("读取图集时按顺序返回附件，跳过外域和重定向并注明缺页", async t => {
  const calls: string[] = [], progress: string[] = [];
  const url = "https://x.com/gallery/status/893";
  const cdn = "https://pbs.twimg.com/media/";
  t.mock.method(globalThis, "fetch", async (raw: string) => {
    calls.push(raw);
    if (raw.endsWith("/2/status/893")) return Response.json({ tweet: { id: "893", text: "gallery",
      media: { photos: [cdn+"a.jpg?s=1", "https://invalid.example/b.jpg", cdn+"c.jpg", cdn+"d.jpg"].map(url => ({ url })) } } });
    if (raw.includes("c.jpg")) return Response.redirect("https://invalid.example/");
    return new Response(new Uint8Array([255,216,255]), { headers: { "Content-Type": "image/jpeg" } });
  });
  const cfg = emptyConfig();
  const out = await tool(serverTools(cfg), "fetch_webpage").run!({ url }, {
    ...ctx(cfg), userText: url + " 所有页面", env: { X_POST_API: "https://api.fxtwitter.com" },
    reportStatus: (s: string) => progress.push(s),
    docDeps: () => ({ newId: () => "image", sandbox: () => null, put: async (name: string) => name }),
  } as unknown as ToolContext);
  assert.deepEqual(calls.slice(1), ["a", "c", "d"].map(id => cdn+id+".jpg?name=orig"));
  assert.deepEqual(out.attachments?.map(a => a.filename), ["a.jpg", "d.jpg"]);
  assert.match(out.text, /未能获取第 2、3 张/);
  assert.match(progress.at(-1)!, /4\/4/);
});
