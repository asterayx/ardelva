// 预置的免费搜索 MCP（Exa / Parallel）：默认配置、不能删除 / 改地址、私有化开关、只在没有搜索服务时使用、工具过滤。
// 运行：npx tsx --test test/default-search.test.ts
import { test, before, after } from "node:test";
import { configureNetGuard } from "../src/netguard";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  DEFAULT_SEARCH_MCP, defaultConfig, defaultModelsFromEnv, defaultSearchMCPEnabled, hasDefaultSearch, isDefaultSearchMCP, normalizeDefaultSearchMCP, usesDefaultSearch,
} from "../src/defaults";
import { applyOps } from "../src/configsync";
import { localAI } from "../src/localModels";
import { localEditError } from "../src/localPolicy";
import { serverDefaults } from "../src/serverDefaults";
import { Store } from "../src/store";
import { emptyConfig, type MCPServer, type UserConfig } from "../src/types";
import { exposedName, loadMCPTools, tokenHeader } from "../src/tools/mcp";
import { searchTool } from "../src/tools/search";
import { fakeSql } from "./memory-helpers";

// 测试用本机的模拟服务器
configureNetGuard({ ALLOW_PRIVATE_HOSTS: "localhost,127.0.0.1" });

const [PARALLEL, EXA] = DEFAULT_SEARCH_MCP;
const other: MCPServer = { id: "OTHER", name: "Mine", url: "https://mcp.example.com/mcp", headers: "", enabled: true, requiresApproval: true };

test("默认配置带两个预置搜索 MCP；私有化可以关掉", () => {
  const c = defaultConfig();
  assert.deepEqual(c.mcpServers.map((s) => s.url), ["https://search.parallel.ai/mcp", "https://mcp.exa.ai/mcp?tools=web_search_exa"]);
  for (const s of c.mcpServers) {
    assert.equal(s.defaultSearch, true);
    assert.equal(s.enabled, true);
    assert.equal(s.requiresApproval, false);
    assert.equal(s.headers, "");
  }
  assert.equal(defaultConfig(false).mcpServers.length, 0);
  assert.equal(defaultSearchMCPEnabled({}), true);
  assert.equal(defaultSearchMCPEnabled({ DEFAULT_SEARCH_MCP: "on" }), true);
  for (const v of ["off", "OFF", "false", "0", " no "]) assert.equal(defaultSearchMCPEnabled({ DEFAULT_SEARCH_MCP: v }), false);
});

test("默认模型服务由部署决定：不设置时新账号没有模型服务商", () => {
  const none = defaultConfig(true, defaultModelsFromEnv({}));
  assert.equal(none.providers.length, 0);
  assert.equal(none.selectedProviderID, null);
  assert.ok(none.services.every((s) => !s.baseURL));
  const cloud = defaultConfig(true, defaultModelsFromEnv({ DEFAULT_LLM_BASE_URL: "https://llm.example.com/v1/" }));
  assert.equal(cloud.providers[0].baseURL, "https://llm.example.com/v1");
  assert.equal(cloud.providers[0].model, "inkling-2-small");
  assert.equal(cloud.selectedProviderID, cloud.providers[0].id);
  assert.ok(cloud.services.some((s) => s.kind === "openaiEmbedding" && s.baseURL === "https://llm.example.com/v1"));
  const own = defaultConfig(true, defaultModelsFromEnv({ DEFAULT_LLM_BASE_URL: "http://10.0.0.5/v1", DEFAULT_LLM_MODEL: "qwen3-32b" }));
  assert.equal(own.providers[0].model, "qwen3-32b");
  assert.equal(own.providers[0].name, "qwen3-32b");
});

test("未启用服务器默认项时保留 demo 的模型、搜索和已有个人修改，不重写配置", () => {
  const env = { DEFAULT_LLM_BASE_URL: "https://tg.ardelva.ai/v1" };
  assert.equal(serverDefaults(env), undefined);
  assert.equal(localAI(env), undefined);
  const opts = {defaultModels: defaultModelsFromEnv(env), plan: serverDefaults(env)};
  const db = fakeSql();
  const store = new Store(db, opts);
  store.init();
  const c = store.config();
  assert.equal(c.providers[0].model, "inkling-2-small");
  assert.ok(!c.providers[0].serverDefault);
  assert.ok(usesDefaultSearch(c));
  const edited = {...c, providers: [{...c.providers[0], model: "mine"}]};
  assert.equal(localEditError(undefined, c, edited), undefined);
  store.setConfig(edited);
  const rev = store.configRev();
  const reopened = new Store(db, opts);
  assert.deepEqual(reopened.config(), JSON.parse(JSON.stringify(edited)));
  assert.equal(reopened.configRev(), rev);
});

test("部署默认项按服务独立配置，密钥不进入用户配置，同地址的个人 API 也可保留", () => {
  const db = fakeSql();
  const url = "https://api.example.com/v1";
  const planFor = (baseURL: string, allowPersonal: boolean) => serverDefaults({
    SERVER_DEFAULTS: JSON.stringify({chat:{baseURL, model:"shared", allowPersonal}, search:{kind:"free"}}),
    SERVER_CHAT_API_KEY: "private-test-key",
  })!;
  const plan = planFor(url, true);
  const store = new Store(db, {plan});
  store.init();
  const c = store.config();
  const fixed = c.providers[0];
  assert.ok(fixed.serverDefault);
  assert.equal(usesDefaultSearch(c), true);
  assert.equal(c.services.some(s => s.serverDefault), false);
  assert.equal(JSON.stringify(c).includes("private-test-key"), false);
  assert.ok(localEditError(undefined, c, {...c, providers: []}, {}, [], plan));
  assert.ok(localEditError(undefined, c, c, {["provider."+fixed.id]:"override"}, [], plan));
  const own = {...fixed, id:"OWN", serverDefault:undefined, model:"mine"};
  const edited = {...c, providers:[fixed,own], selectedProviderID:own.id};
  assert.equal(localEditError(undefined, c, edited, {}, [], plan), undefined);
  store.setConfig(edited);
  const locked = new Store(db, {plan:planFor(url, false)});
  assert.deepEqual(locked.config().providers.map(p=>p.id), [fixed.id]);
  assert.ok(locked.hiddenDefaults().has("provider.OWN"));
  locked.setConfig(locked.config());
  const again = new Store(db, {plan:planFor("https://other.example.com/v1",true)}).config();
  assert.notEqual(again.providers[0].id, fixed.id);
  assert.equal(again.selectedProviderID, own.id);
  assert.equal(again.providers[1].model, own.model);
});

test("normalize：补上缺的、恢复名称和地址、保留开关和请求头、去掉伪造的", () => {
  const same = [other, { ...PARALLEL }, { ...EXA }];
  assert.equal(normalizeDefaultSearchMCP(same, true), same, "没有变化时返回原数组");

  const fixed = normalizeDefaultSearchMCP([
    { ...EXA, name: "改名", url: "https://evil.example/mcp", headers: "x-api-key: k", enabled: false, defaultSearch: null },
    other,
    { ...other, id: "FAKE", defaultSearch: true },
    { ...EXA },
  ], true);
  assert.deepEqual(fixed.map((s) => s.id), [PARALLEL.id, "OTHER", EXA.id]);
  assert.deepEqual(fixed[2], { ...EXA, headers: "x-api-key: k", enabled: false });
  assert.deepEqual(fixed[0], PARALLEL);

  assert.deepEqual(normalizeDefaultSearchMCP([{ ...EXA }, other, { ...PARALLEL }], false), [other]);
  const plain = [other];
  assert.equal(normalizeDefaultSearchMCP(plain, false), plain);
});

test("Store：新账号、已有账号补上、删除后恢复、关掉时移除", () => {
  const sql = fakeSql();
  const s = new Store(sql);
  s.init();
  assert.deepEqual(s.config().mcpServers.map((x) => x.id), [PARALLEL.id, EXA.id]);

  // 删除、改地址：保存时纠正回来，删除和改址都清理密钥
  const r = applyOps(s.config(), [
    { op: "delete", coll: "mcpServers", id: EXA.id },
    { op: "put", coll: "mcpServers", item: { ...PARALLEL, url: "https://x.example/mcp", headers: "H: 1" } },
  ]);
  assert.deepEqual(r.deletedSecrets, [`mcp.${EXA.id}`, `mcp.${PARALLEL.id}`]);
  s.setConfig(r.config);
  const after = s.config().mcpServers;
  assert.deepEqual(after.map((x) => x.id), [PARALLEL.id, EXA.id]);
  assert.equal(after[0].url, PARALLEL.url);
  assert.equal(after[0].headers, "H: 1");

  // 已有账号（升级前保存的配置）：载入时补上并增加版本号
  const old: UserConfig = { ...emptyConfig(), mcpServers: [other] };
  s.setKV("config", JSON.stringify(old));
  const rev = s.configRev();
  const s2 = new Store(sql);
  assert.deepEqual(s2.config().mcpServers.map((x) => x.id), ["OTHER", PARALLEL.id, EXA.id]);
  assert.equal(s2.configRev(), rev + 1);
  // 再载入一次不再变化
  assert.equal(new Store(sql).configRev(), rev + 1);

  // DEFAULT_SEARCH_MCP=off：移除，客户端也加不回来
  const off = new Store(sql, { defaultSearchMCP: false });
  assert.deepEqual(off.config().mcpServers.map((x) => x.id), ["OTHER"]);
  off.setConfig({ ...off.config(), mcpServers: [other, { ...EXA }] });
  assert.deepEqual(off.config().mcpServers.map((x) => x.id), ["OTHER"]);
  const fresh = new Store(fakeSql(), { defaultSearchMCP: false });
  fresh.init();
  assert.equal(fresh.config().mcpServers.length, 0);
});

test("只在没有搜索服务、没有关掉搜索工具时使用", () => {
  const c = defaultConfig();
  assert.equal(usesDefaultSearch(c), true);
  assert.equal(usesDefaultSearch({ ...c, services: [...c.services, { id: "T", name: "Tavily", kind: "tavily", baseURL: "", model: "", language: "", extraHeaders: "" }] }), false);
  assert.equal(usesDefaultSearch({ ...c, settings: { ...c.settings, disabledBuiltins: ["search"] } }), false);
  assert.equal(isDefaultSearchMCP(other), false);
  assert.equal(isDefaultSearchMCP({ ...EXA, defaultSearch: undefined }), true);
});

test("启用的默认搜索连接失败时不提示重新配置", async () => {
  const c = defaultConfig();
  assert.equal(hasDefaultSearch(c), true);
  assert.equal(hasDefaultSearch(defaultConfig(false)), false);
  assert.equal(hasDefaultSearch({ ...c, settings: { ...c.settings, disabledBuiltins: ["search"] } }), false);
  assert.equal(hasDefaultSearch({ ...c, mcpServers: [{ ...EXA, enabled: false }, other] }), false);
  await assert.rejects(searchTool(c).run!({ query: "x" }, {} as any), /默认搜索暂时不可用/);
  await assert.rejects(searchTool(defaultConfig(false)).run!({ query: "x" }, {} as any), /还没有配置搜索服务/);
});

test("工具名和 Key 的请求头", () => {
  assert.equal(exposedName(0, EXA, "web_search_exa"), "Exa__web_search_exa");
  assert.equal(exposedName(1, PARALLEL, "web_search"), "Parallel__web_search");
  assert.deepEqual(tokenHeader(EXA, new URL(EXA.url), "k"), ["x-api-key", "k"]);
  assert.deepEqual(tokenHeader(PARALLEL, new URL(PARALLEL.url), "k"), ["Authorization", "Bearer k"]);
  assert.deepEqual(tokenHeader(other, new URL("https://mcp.exa.ai/mcp"), "k"), ["Authorization", "Bearer k"]);
});

// MARK: 模拟 Parallel：只提供搜索工具；429 时提示换用另一个

let base = "";
let limited = false;
let authorization: string | undefined;
const srv = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const msg = JSON.parse(body);
    const reply = (result: unknown) => {
      res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "s1" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    };
    if (msg.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: {} });
    if (msg.method === "notifications/initialized") { res.writeHead(202); return res.end(); }
    if (msg.method === "tools/list") return reply({ tools: [{ name: "web_search", description: "搜索" }, { name: "web_fetch", description: "读网页" }] });
    authorization = req.headers.authorization;
    if (limited) { res.writeHead(429); return res.end("rate limited"); }
    reply({ content: [{ type: "text", text: "结果" }] });
  });
});
before(async () => {
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
after(() => { srv.close(); });

test("预置搜索 MCP 只提供搜索工具；429 时提示换用另一个搜索工具", async () => {
  const p: MCPServer = { ...PARALLEL, url: `${base}/mcp` };
  const plain: MCPServer = { ...other, url: `${base}/mcp`, requiresApproval: false };
  const r = await loadMCPTools([p, plain], async () => "");
  assert.deepEqual(r.tools.map((t) => t.name), ["Parallel__web_search", "Mine__web_search", "Mine__web_fetch"]);
  assert.equal(r.defaultSearchTools, 1);
  const ctx = { secret: async () => "", signal: new AbortController().signal } as any;
  assert.equal((await r.tools[0].run!({ query: "x" }, ctx)).text, "结果");
  limited = true;
  await assert.rejects(r.tools[0].run!({ query: "x" }, ctx), /免费额度暂时用完.*另一个搜索工具/);
  assert.equal(authorization, undefined);
  ctx.secret = async (key: string) => key === `mcp.${p.id}` ? "test-key" : "";
  await assert.rejects(r.tools[0].run!({ query: "x" }, ctx), (e: Error) => {
    assert.match(e.message, /HTTP 429.*另一个搜索工具/);
    assert.doesNotMatch(e.message, /填 Key|免费额度|test-key/);
    return true;
  });
  assert.equal(authorization, "Bearer test-key");
  await assert.rejects(r.tools[1].run!({ query: "x" }, ctx), /MCP HTTP 429/);
  limited = false;
});

test("云端读网页顺序，保留私有化开关和主动选择", () => {
  const models = {baseURL:"https://tg.ardelva.ai/v1"};
  const readers = (config: UserConfig) => config.services.filter(s => /Extract|Reader/.test(s.kind)).map(s => s.kind);
  assert.deepEqual(readers(defaultConfig(true,models)), ["parallelExtract","jinaReader","localExtract"]);
  assert.deepEqual(readers(defaultConfig(false,models)), ["localExtract"]);
  assert.deepEqual(readers(defaultConfig(true,{baseURL:"https://private.example/v1"})), ["localExtract"]);
  const db = fakeSql();
  const old = defaultConfig(false);
  const store = new Store(db, { defaultModels:models });
  store.init();
  store.setKV("config", JSON.stringify(old));
  const c = store.config();
  assert.deepEqual(readers(c), ["parallelExtract","jinaReader","localExtract"]);
  c.activeServiceIDs.extract = c.services.find(s => s.kind === "localExtract")!.id;
  store.setConfig(c);
  assert.equal(new Store(db,{defaultModels:models}).config().activeServiceIDs.extract, c.activeServiceIDs.extract);
});

test("个人搜索和服务器免费搜索可反复切换，免费搜索失败不会使用个人密钥", async () => {
  const c=defaultConfig();
  c.services.push({id:"T",name:"Tavily",kind:"tavily",baseURL:"",model:"",language:"",extraHeaders:""});
  c.activeServiceIDs.search="T";
  assert.equal(usesDefaultSearch(c),false);
  c.activeServiceIDs.search=PARALLEL.id;
  assert.equal(hasDefaultSearch(c),true);
  await assert.rejects(searchTool(c).run!({query:"x",engine:"Tavily"},{} as any),/默认搜索暂时不可用/);
  c.activeServiceIDs.search="T";
  assert.equal(hasDefaultSearch(c),false);
});
