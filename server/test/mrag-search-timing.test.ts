import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { isDemoProbeUser } from "../src/demoProbe";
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

async function run(mode: string, guard?: () => boolean) {
  const svc = {
    async search() {
      // Allow requests with independent profilers to interleave.
      await span("加载记忆和向量", () => api("embedding"));
      await span("查询向量", async () => {
        await Promise.resolve();
        if (mode !== "missing") api("embedding",mode !== "error");
      });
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
    assert.deepEqual(await run("ok",guard),{hits:[],degraded:null});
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
