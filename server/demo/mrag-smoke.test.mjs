// node --test demo/mrag-smoke.test.mjs
// All requests use in-process handlers, including the synthetic upstreams.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { register } from "tsx/esm/api";
import { smoke } from "./mrag-smoke.mjs";

register();
const { MemoryService } = await import("../src/memory/service.ts");
const { defaultConfig } = await import("../src/defaults.ts");
const { ask, ndjsonStream } = await import("../src/assist.ts");
const { fakeSql } = await import("../test/memory-helpers.ts");

const revision = "a".repeat(40);
const modelBase = "https://tg.ardelva.ai/v1";
const success = ["GET /api/health", "GET /api/me", "GET /api/config", "GET /api/memory",
  "POST /api/memory", "POST /api/memory/search", "POST /api/ask",
  "DELETE /api/memory/:id", "GET /api/memory/:id"];

async function run(t, fault) {
  const token = randomBytes(32).toString("base64url");
  const userId = "mrag-smoke-" + createHash("sha256").update(token).digest("hex").slice(0,20);
  const config = defaultConfig(true, {baseURL:modelBase});
  if (fault === "web-search") config.providers[0].serverWebSearch = true;
  if (fault === "managed") config.services.find(s=>s.kind==="rerankAPI").managedBy = {id:"other"};
  if (fault === "external") config.services.find(s=>s.kind==="openaiEmbedding").baseURL = modelBase + ".invalid";
  const deps = {config:()=>config, timeZone:()=>"UTC", sql:fakeSql(), secret:async()=>"",
    changed(){}, note(){}, readText:async()=>null, complete:async()=>{throw Error();}};
  const service = new MemoryService(deps);
  service.init();
  const routes = [], upstreams = [];
  let code, content;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    upstreams.push(url);
    const data = JSON.parse(init.body);
    if (url === modelBase + "/embeddings")
      return Response.json({data:[{index:0,embedding:[1,0]}]});
    if (url === modelBase + "/rerank")
      return Response.json({results:[{index:0,relevance_score:0.97}]});
    if (url !== modelBase + "/chat/completions" || data.tools?.length ||
      !init.body.includes(content)) throw Error();
    const completion = { choices:[{ delta:{content:fault==="wrong" ? "WRONG" : code}, finish_reason:"stop" }] };
    return new Response("data: " + JSON.stringify(completion) + "\n\ndata: [DONE]\n\n",
      {headers:{"content-type":"text/event-stream"}});
  });
  const mock = async (url, init) => {
    const path = new URL(url).pathname;
    const route = init.method + " " + path.replace(/\/[a-f0-9]{8}$/, "/:id");
    routes.push(route);
    const version = init.method === "DELETE" ? "?updated=" + service.getMemory(path.split("/").at(-1))?.updated : "";
    if (url !== "https://demo.ardelva.com" + path + version || init.redirect !== "error" ||
      !(init.signal instanceof AbortSignal) || !success.includes(route) ||
      init.headers.authorization !== (path === "/api/health" ? undefined : "Bearer " + token)) throw Error();
    if (path === "/api/health") return Response.json({
      revision:fault==="revision"?"other":revision, demoSSO:fault!=="sso", login:"oidc",
    });
    if (path === "/api/me") return Response.json({userId:fault==="identity"?"other":userId});
    if (path === "/api/config") return Response.json({config});
    if (fault==="nonempty" && path==="/api/memory")
      return Response.json({memories:[{}],documents:[],conversationChunks:0});
    const body = init.body && JSON.parse(init.body);
    if (route === "POST /api/memory") {
      content = body.content;
      code = content.match(/MR[A-F0-9]{20}/)[0];
    }
    if (path === "/api/memory/search") {
      if (body.query.includes(code) || body.scope !== "memories") throw Error();
      if (fault === "redirect") return Response.redirect("https://example.invalid",307);
      if (fault === "foreign") return Response.json({hits:[{text:"other"}]});
    }
    if (path === "/api/ask") {
      if (fault === "stream") return Response.json({error:token+content});
      return ndjsonStream(init.signal, (emit, signal) => ask(deps,body,emit,signal));
    }
    if (fault==="delete" && init.method==="DELETE") return Response.json({ok:true});
    const response = await service.handleHTTP(new Request(url,init),path.slice("/api/memory".length));
    if (route==="POST /api/memory" && fault==="lost") throw Error(token + content);
    if (route==="POST /api/memory" && fault==="unsafe-id") return Response.json({id:"../orgs",kind:"personal",content});
    return response;
  };
  const report = await smoke(token,revision,mock);
  const serialized = JSON.stringify(report);
  for (const secret of [token,userId,code,content].filter(Boolean)) assert.ok(!serialized.includes(secret));
  if (report.cleanup === "verified") assert.equal(service.snapshot().memories.length,0);
  return {report,routes,upstreams};
}

test("个人记忆、检索和显式证据问答经实际处理器运行，不调用 MCP 或组织", async t => {
  const {report,routes,upstreams} = await run(t);
  assert.deepEqual(report,{ok:true,stage:"done",askMode:"explicit-search-evidence",
    retrieved:true,answered:true,cleanup:"verified"});
  assert.deepEqual(routes,success);
  assert.deepEqual(upstreams,["/embeddings","/embeddings","/rerank","/chat/completions"].map(p=>modelBase+p));
});

for (const [fault,n] of [["revision",1],["sso",1],["identity",2],["external",3],["managed",3],["web-search",3],["nonempty",4]]) {
  test("拒绝写入 " + fault, async t => {
    const {report,routes,upstreams} = await run(t,fault);
    assert.equal(report.ok,false);
    assert.equal(report.cleanup,"not-required");
    assert.deepEqual(routes,success.slice(0,n));
    assert.deepEqual(upstreams,[]);
  });
}

for (const [fault,stage] of [["lost","write"],["unsafe-id","write"],["redirect","search"],
  ["foreign","search"],["stream","ask"],["wrong","ask"],["delete","cleanup"]]) {
  test("写入后异常仍清理，仅删除当次合成记忆 " + fault, async t => {
    const {report,routes} = await run(t,fault);
    assert.equal(report.ok,false);
    assert.equal(report.stage,stage);
    assert.equal(report.cleanup,fault==="delete"?"failed":"verified");
    assert.deepEqual(routes.slice(-2),success.slice(-2));
    if (stage==="search") assert.ok(!routes.includes("POST /api/ask"));
  });
}

test("拒绝过期任务和格式错误的 stdin，CLI 只输出脱敏结果", async () => {
  const token = randomBytes(32).toString("base64url");
  let called = false;
  const report = await smoke(token,revision,()=>{called=true;},performance.now()-180000);
  assert.equal(report.ok,false);
  assert.equal(called,false);
  const result = spawnSync(process.execPath,[fileURLToPath(new URL("./mrag-smoke.mjs",import.meta.url))],
    {input:token+"\nextra",encoding:"utf8",env:{GITHUB_SHA:revision}});
  assert.equal(result.status,1);
  assert.equal(result.stderr,"");
  assert.match(result.stdout,/^MRAG_DEMO_RESULT [^\n]+\n$/);
  assert.equal(JSON.parse(result.stdout.slice("MRAG_DEMO_RESULT ".length)).stage,"input");
  assert.ok(!result.stdout.includes(token));
});
