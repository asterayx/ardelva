// 模型一步发出的几个只读查询同时执行，系统提示让模型把互不依赖的查询放在同一步（src/runner.ts，测试计划 3.6）
import { test } from "node:test";
import assert from "node:assert/strict";
import { Runner, type RunHost } from "../src/runner";
import type { RunRecord } from "../src/protocol";
import type { AgentToolDef } from "../src/tool";

function runner(run: RunRecord, language = "zh") {
  const r = new Runner({
    store: {
      runs: () => [run], run: () => run, messages: () => [], saveRun: () => undefined, saveToolResult: () => undefined, upsertMessage: () => undefined,
      queued: () => [], takeQueued: () => [], conversation: () => ({ id: "c", title: "t" }), summary: () => ({ text: "" }),
      runLog: () => null, saveRunLog: () => undefined, config: () => ({ settings: { language }, providers: [] }), message: () => null,
    },
    memory: { coreSection: () => "" },
    env: {}, emit: () => undefined, schedule: () => undefined, finished: () => undefined, lang: () => language, userId: () => "U",
    hasClients: () => true,
  } as unknown as RunHost);
  return r as unknown as {
    executeCalls(run: RunRecord, tools: AgentToolDef[], signal: AbortSignal): Promise<void>;
    systemPrompt(convId: string, hasTools: boolean): Promise<string>;
  };
}

test("同一步的几个服务端查询同时执行：总耗时接近最慢的一个，不是相加", async () => {
  const names = ["org_search", "note_search", "search_memory", "table_query"];
  const run = { convId: "c", state: "running", step: 1, tainted: false, status: "", pending: [], results: {},
    calls: names.map((name, i) => ({ id: "k" + i, name, arguments: "{}" })), updatedAt: Date.now(), logId: "", trigger: "user" } as unknown as RunRecord;
  let active = 0, peak = 0;
  const tools = names.map((name): AgentToolDef => ({
    name, description: "", schema: {}, where: "server",
    run: async () => {
      active++; peak = Math.max(peak, active);
      await new Promise((ok) => setTimeout(ok, 150));
      active--;
      return { text: name + " 的结果" };
    },
  }) as AgentToolDef);
  const t0 = Date.now();
  await runner(run).executeCalls(run, tools, new AbortController().signal);
  const ms = Date.now() - t0;
  assert.equal(peak, names.length);
  assert.ok(ms < 450, `四个各 150 ms 的查询用了 ${ms} ms`);
  assert.deepEqual(names.map((_, i) => run.results["k" + i]?.text), names.map((n) => n + " 的结果"));
});

test("系统提示：中英文都让模型把互不依赖的查询放在同一步、查够了就动手", async () => {
  const zh = await runner({ convId: "c" } as RunRecord).systemPrompt("c", true);
  assert.match(zh, /互不依赖的查询放在同一步里一起发出，它们会同时执行/);
  assert.match(zh, /不必把每个来源都查一遍/);
  const en = await runner({ convId: "c" } as RunRecord, "en").systemPrompt("c", true);
  assert.match(en, /do not depend on each other together in the same step; they run at the same time/);
  assert.match(en, /no need to check every source/);
});

test("搜索即使未响应取消信号，也不会阻塞同批已完成的结果", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const run = { convId: "c", state: "running", step: 1, tainted: false, status: "", pending: [], results: {},
    calls: ["fast", "hung"].map(id => ({ id, name: "search_web", arguments: JSON.stringify({ id }) })), updatedAt: Date.now() } as RunRecord;
  const task = runner(run).executeCalls(run, [{
    name: "search_web", description: "", schema: {}, where: "server", timeoutMs: 100,
    run: async ({ id }) => id === "fast" ? { text: "first" } : new Promise<never>(() => {}),
  }], new AbortController().signal);
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(101);
  await task;
  assert.equal(run.results.fast.text, "first");
  assert.equal(run.results.hung.isError, true);
  assert.match(run.results.hung.text, /超时/);
});

test("生成文件只在本轮完成时发布，保留两个压缩包的最新版本，隐藏校验截图", async () => {
  const {finalOutputs} = await import("../src/runner");
  const messages: any[] = [];
  const released: string[] = [];
  const r = new Runner({
    store: { upsertMessage: (_: string, m: unknown) => messages.push(m) },
    emit: () => undefined,
    discardOutputs: (files: {id:string}[]) => released.push(...files.map(f=>f.id)),
  } as unknown as RunHost) as any;
  let run = {convId:"c"} as RunRecord;
  const file = (id:string, filename:string) => ({id, filename, size:12});
  function flush(name:string, ...files: ReturnType<typeof file>[]) {
    run.calls = [{id:"call",name,arguments:"{}"}];
    run.results = {call:{text:"done",isError:false,files}};
    r.flushResults(run);
    run = JSON.parse(JSON.stringify(run));
  }
  flush("render_pages",file("a","pages-svg.zip"),file("b","pages-png.zip"));
  flush("run_python",file("c","test-svg.png"));
  flush("run_python",file("d","pages-svg.zip"));
  flush("run_python",file("e","pages-png.zip"));
  assert.ok(messages.every(m => !m.files));
  const final = finalOutputs(run, "完成");
  assert.deepEqual(final.map(f=>f.id),["d","e"]);
  r.releaseOutputs(run,final);
  assert.deepEqual(released,["a","b","c"]);
  assert.equal(finalOutputs(run,"额外提供 test-svg.png").length,3);
});

test("已读取的完整图集仅在同轮同帖纯 GET 时本地复用，不向外发送请求", async t => {
  const {httpTool, galleryMetadata} = await import("../src/tools/http");
  const base = "https://gallery.example";
  const url = base+"/name/status/123";
  const drafts = {"gallery:123:name":"12 张照片"};
  const run = {convId:"c",drafts,status:"",pending:[],results:{},tainted:true,
    calls:[{id:"q",name:"http_request",arguments:JSON.stringify({url,method:"GET"})}]} as unknown as RunRecord;
  const r = runner(run);
  (r as any).h.env.X_POST_API = base;
  const fetch = t.mock.method(globalThis,"fetch",async()=>{throw Error("unexpected request")});
  await r.executeCalls(run,[httpTool],new AbortController().signal);
  assert.equal(fetch.mock.callCount(),0);
  assert.deepEqual(run.pending,[]);
  assert.match(run.results.q.text,/12 张照片/);
  assert.equal(galleryMetadata({url:base+"/2/status/123"},base,drafts),"12 张照片");
  for (const args of [{url,method:"POST"},{url,body:"x"},{url,headers:{a:"b"}},{url:url+"?data=x"},
    {url:url+"4"},{url:url.replace("name","other")},{url:url.replace("example","example.invalid")}])
    assert.equal(galleryMetadata(args,base,drafts),undefined);
  assert.equal(galleryMetadata({url},base,{}),undefined);
});
