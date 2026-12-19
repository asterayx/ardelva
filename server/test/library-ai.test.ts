import { test } from "node:test";
import assert from "node:assert/strict";
import { resumeModel } from "../src/runner";
import { internalBases, legacyBases, orgAllows, orgRuntimeConfig } from "../src/org/libraryPolicy";
import { defaultConfig } from "../src/defaults";

const gateway = "https://internal.example/v1";
const policy = {ORG_INTERNAL_AI_URLS:gateway};
test("organization rejects external, lookalike and untrusted AI bases, including old settings", () => {
  const personal = defaultConfig(false,{baseURL:gateway});
  const p=personal.providers[0];
  for (const baseURL of [gateway+"2",gateway+"/../v2","https://internal.example:8080/v1","https://api.mistral.ai/v1"]) {
    assert.equal(orgAllows(policy,"providers",{...p,baseURL}),false);
  }
  assert.equal(orgRuntimeConfig({},personal).providers.length,0);
  assert.equal(orgRuntimeConfig(policy,personal).providers.length,1);
  for(const kind of ["appleTTS","openaiTTS","deepgram"] as const)
    assert.equal(orgAllows(policy,"services",{...personal.services[0],kind}),false);
  for(const kind of ["openaiEmbedding","rerankAPI","openaiTranscription"] as const) {
    const s={...personal.services[0],kind,baseURL:gateway};
    assert.equal(orgAllows(policy,"services",s),true);
    assert.equal(orgAllows(policy,"services",{...s,baseURL:"https://api.voyageai.com/v1"}),false);
  }
  assert.ok(personal.services.some(s=>s.kind==="appleTTS"));
  assert.ok(!orgRuntimeConfig(policy,personal).services.some(s=>s.kind==="appleTTS"));
});

import { linkedCredential } from "../src/personalConnections";
import { EmbeddingClient, RerankClient, RetrievalHTTP } from "../src/memory/retrieval";
import { speak, speechStreamTarget, transcribe } from "../src/assist";
import { OpenAIClient } from "../src/llm/openai";

test("Mistral connection sharing requires the exact private connection and base",async t=>{
  const c=defaultConfig(false,{baseURL:"https://api.mistral.ai/v1",model:"mistral-5-flash"});
  const flash=c.providers[0];
  const nano={...flash,id:"N",credentialOwner:flash.id,model:"mistral-5-nano"};
  c.providers.push(nano);
  assert.equal(linkedCredential(c,"provider.N"),"provider."+flash.id);
  nano.baseURL+=".invalid";
  assert.equal(linkedCredential(c,"provider.N"),undefined);
  t.mock.method(globalThis,"fetch",async (_url:string,opts:RequestInit)=>{
    const data=JSON.parse(String(opts.body));
    assert.equal(data.prompt_cache_key,"conversation");
    assert.equal(data.reasoning_effort,"high");
    return Response.json({choices:[{message:{content:[{type:"thinking",text:"skip"},{type:"text",text:"ok"}]}}]});
  });
  const answer=await new OpenAIClient(flash,"key").complete({system:"",messages:[],tools:[],cacheKey:"conversation",noStream:true,effort:"medium"});
  assert.equal(answer.text,"ok");
});

test("Voyage distinguishes document and query and returns ordered rerank scores",async t=>{
  const c=defaultConfig(false,{baseURL:"https://api.voyageai.com/v1"});
  await assert.rejects(RetrievalHTTP.key({...c.services[0],credentialOwner:"missing"},c,async()=>""),
    /关联服务密钥不可用/);
  const inputs:string[]=[];
  t.mock.method(globalThis,"fetch",async (url:string,opts:RequestInit)=>{
    const data=JSON.parse(String(opts.body));
    if(url.endsWith("/rerank")) {
      assert.equal(data.top_k,1);
      return Response.json({data:[{index:1,relevance_score:0.8}]});
    }
    inputs.push(data.input_type);
    assert.equal(data.output_dimension,2);
    return Response.json({data:[{index:0,embedding:[3,4]}]});
  });
  const client=new EmbeddingClient({...c.services.find(s=>s.kind==="openaiEmbedding")!,model:"voyage-4-large",dimensions:2,qwenTemplate:false},"key");
  await client.embed(["doc"]);
  await client.embedOne("query",true);
  assert.deepEqual(inputs,["document","query"]);
  assert.deepEqual(await new RerankClient({...c.services[0],model:"rerank-3-lite"},"key").rerank("q",["a","b"],1),[{index:1,score:0.8}]);
});

test("ElevenLabs authenticated file transcription, live target and voice synthesis",async t=>{
  const c=defaultConfig(false,{baseURL:"https://api.elevenlabs.io/v1"});
  const voice={...c.services[0],kind:"openaiTTS" as const,id:"voice",voice:"v",model:"eleven_v4_turbo"};
  c.services=[{...c.services[0],model:"scribe_v3"},voice];
  const deps={config:()=>c,secret:async()=>"private",speechHints:()=>[],speechFixes:()=>[],timeZone:()=>"UTC",readBlob:async()=>null};
  const signal=new AbortController().signal;
  t.mock.method(globalThis,"fetch",async(url:string,opts:RequestInit)=>{
    const headers=new Headers(opts.headers);
    assert.equal(headers.get("xi-api-key"),"private");
    assert.ok(!headers.has("Authorization"));
    if(url.endsWith("/speech-to-text")){
      assert.equal((opts.body as FormData).get("model_id"),"scribe_v3");
      return Response.json({text:"你好"});
    }
    assert.equal(url,voice.baseURL+"/text-to-speech/v");
    assert.deepEqual(JSON.parse(String(opts.body)),{text:"Hello",model_id:voice.model});
    return new Response("audio");
  });
  assert.equal(await transcribe(deps,new Uint8Array([1]),"audio/wav",null,signal),"你好");
  assert.equal((await speechStreamTarget(deps,null)).model,"scribe_v3_live");
  assert.equal(await (await speak(deps,{text:"Hello"},signal)).text(),"audio");
});

test("self-host upgrades pin existing trusted AI paths only, explicit policy wins", () => {
  const baseURL = "https://models.internal/v1";
  const c = defaultConfig(false, {baseURL});
  const env = { SELFHOSTED:"1", ALLOW_PRIVATE_HOSTS:"models.internal", DEFAULT_LLM_BASE_URL:"https://api.mistral.ai/v1" };
  const pins = legacyBases(env, c);
  assert.deepEqual(pins,[baseURL]);
  assert.deepEqual(legacyBases({...env,ALLOW_PRIVATE_HOSTS:"*"},c),[]);
  assert.deepEqual(internalBases(env,pins),[baseURL]);
  assert.deepEqual(internalBases({...env,ORG_INTERNAL_AI_URLS:""},pins),[]);
  assert.deepEqual(internalBases({...env,DEFAULT_LLM_BASE_URL:baseURL}),[baseURL]);
  assert.ok(orgAllows({ORG_INTERNAL_AI_URLS:baseURL},"providers",{baseURL,format:"anthropic"}));
});

test("turn keeps original model after selection or effort changes, never follows replaced destinations",()=>{
  const c = defaultConfig(false,{baseURL:gateway});
  const p = c.providers[0];
  const snapshot = JSON.stringify([null,p.id,p.format,gateway,"old","low"]);
  c.providers.unshift({...p,id:"new"});
  c.selectedProviderID="new";
  p.model="changed"; p.effort="high";
  assert.deepEqual(resumeModel(c,snapshot),{...p,model:"old",effort:"low"});
  p.baseURL+=".other";
  assert.equal(resumeModel(c,snapshot),undefined);
  p.baseURL=gateway;
  p.managedBy={id:"org",name:"team"};
  assert.equal(resumeModel(c,snapshot),undefined);
  c.providers=[];
  assert.equal(resumeModel(c,snapshot),undefined);
});
