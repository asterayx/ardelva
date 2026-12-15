import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { isDemoProbeUser } from "../src/demoProbe";
import { ndjsonStream } from "../src/assist";
import { probeGatewayFetch, withProbeGateway, type GatewayTiming } from "../src/probeGateway";
import { handleMemoryHTTP } from "../src/memory/routes";
import type { MemoryService } from "../src/memory/service";
import { currentFrame, recordApiPhase, span } from "../src/profile";
import type { ApiCall } from "../src/protocol";

const digest = createHash("sha256").update(randomBytes(32)).digest();
const revision = "b".repeat(40), now = Date.now();
const env = { DEMO_SSO:"on", DEMO_REVISION:revision, DEMO_PROBE:[revision,now,digest.toString("base64url")].join(".") };
const user = "mrag-smoke-" + digest.toString("hex").slice(0,20);
const active = () => isDemoProbeUser(env,user,now);
const api = (kind: "embedding"|"rerank", ok=true) =>
  recordApiPhase(currentFrame(), { kind, ts: Date.now(), service: "PRIVATE", status:ok ? 200 : 429,
    durationMs:0,ttfbMs:0,ok } as ApiCall);

// Exercise the same request-local timing observer without outbound traffic.
async function sample(path: string, colo: string) {
  const request = probeGatewayFetch(async () => new Response(null, {
    headers:{ "x-gw-cf-colo":colo, "x-gw-origin-ttfb-ms":"5", "x-gw-origin-status":"200" },
  }));
  await request("https://tg.ardelva.ai/v1/" + path, {method:"POST"});
}

async function run(mode: string, guard?: () => boolean, colo?: string) {
  const svc = {
    async search() {
      // Allow requests with independent profilers to interleave.
      await span("加载记忆和向量", () => api("embedding"));
      await span("查询向量", async () => {
        if (colo) await sample("embeddings",colo);
        await Promise.resolve();
        if (mode !== "missing") api("embedding",mode !== "error");
      });
      if (colo) await sample("rerank",colo);
      if (mode !== "skipped") await span("重排", () => api(mode === "wrong" ? "embedding" : "rerank"));
      return { hits:[], degraded:mode === "degraded" ? "fallback" : null };
    },
  } as unknown as MemoryService;
  const req = new Request("https://demo.ardelva.com/api/memory/search", {
    method:"POST", headers:{ "x-demo-timing":"true", "x-user-id":user },
    body:JSON.stringify({query:"合成测试",probe:true,timing:true}),
  });
  const response = await handleMemoryHTTP(svc,req,"/search",guard);
  assert.equal(response.status,200);
  return response.json();
}

test("Demo search timing requires a verified user both before and after the search",async () => {
  let n = 0;
  for (const guard of [undefined, () => isDemoProbeUser(env,"other",now),
    () => isDemoProbeUser({...env,DEMO_SSO:"off"},user,now),
    () => isDemoProbeUser(env,user,now + 360000*n++)]) {
    assert.deepEqual(await run("ok",guard,"SEA"),{hits:[],degraded:null});
  }
  assert.equal(n,2);
});

test("concurrent Demo timings require successful query embedding and reranking under their own spans",async () => {
  const [good,...invalid] = await Promise.all(
    ["ok","missing","error","skipped","wrong","degraded"].map(mode=>run(mode,active)));
  assert.deepEqual(Object.keys(good.timing).sort(),["embedMs","rerankMs","searchMs"]);
  const {embedMs,rerankMs,searchMs} = good.timing;
  assert.ok([embedMs,rerankMs,searchMs].every(v=>Number.isFinite(v) && v>=0));
  assert.ok(searchMs>=embedMs+rerankMs);
  assert.ok(!JSON.stringify(good).includes("PRIVATE"));
  for (const result of invalid) assert.equal("timing" in result,false);
  assert.equal(currentFrame(),undefined);
});


test("only the active search returns its own gateway samples alongside the original timing",async () => {
  const regions = ["SEA","CMH"];
  const results = await Promise.all(regions.map(colo => run("ok",active,colo)));
  for (const [i,result] of results.entries()) {
    assert.ok(result.timing);
    assert.deepEqual(result.gateway.map((s:{kind:string,colo:string}) => [s.kind,s.colo]),
      [["embedding",regions[i]],["rerank",regions[i]]]);
  }
});

test("streaming ask snapshots at successful completion only, without modifying visible deltas",async () => {
  async function askSample(colo: string, mode: "normal"|"active"|"expired"|"error") {
    const stream = (snapshot?: () => GatewayTiming[] | undefined) =>
      ndjsonStream(new AbortController().signal, async emit => {
        emit({delta:"OK"});
        await sample("chat/completions",colo);
        if (mode === "error") throw Error("failed");
        return "OK";
      },undefined,snapshot);
    const res = mode === "normal" ? stream() : withProbeGateway(snapshot =>
      stream(() => mode === "expired" ? undefined : snapshot()));
    return (await res.text()).trim().split("\n").map(line => JSON.parse(line));
  }
  const [a,b,normal,expired,error] = await Promise.all([
    askSample("SEA","active"),askSample("CMH","active"),askSample("SEA","normal"),
    askSample("CMH","expired"),askSample("CMH","error"),
  ]);
  assert.deepEqual(normal,[{delta:"OK"},{done:true,text:"OK"}]);
  assert.deepEqual(expired,normal);
  assert.deepEqual(error,[{delta:"OK"},{error:"failed"}]);
  for (const [frames,region] of [[a,"SEA"],[b,"CMH"]] as const) {
    const [sample] = frames[1].gateway;
    assert.deepEqual(sample,{kind:"llm",colo:region,originMs:5,ttfbMs:sample.ttfbMs,ok:true});
    assert.deepEqual(frames,[{delta:"OK"},{done:true,text:"OK",gateway:[sample]}]);
  }
});
