import { test } from "node:test";
import assert from "node:assert/strict";
import { resumeModel } from "../src/runner";
import { internalBases, orgAllows, orgRuntimeConfig } from "../src/org/libraryPolicy";
import { defaultConfig } from "../src/defaults";

const gateway = "https://internal.example/v1";
const policy = {ORG_INTERNAL_AI_URLS:gateway};
test("organization rejects external, lookalike and untrusted AI bases, including old settings", () => {
  const personal = defaultConfig(false,{baseURL:gateway});
  const p=personal.providers[0];
  for (const baseURL of [gateway+"2",gateway+"/../v2","https://internal.example:8080/v1","https://api.mistral.ai/v1"]) {
    assert.equal(orgAllows(policy,"providers",{...p,baseURL}),false);
  }
  assert.equal(orgRuntimeConfig({},personal).providers.length,1);
  assert.equal(orgRuntimeConfig(policy,personal).providers.length,1);
  for(const kind of ["appleTTS","openaiTTS","deepgram"] as const)
    assert.equal(orgAllows(policy,"services",{...personal.services[0],kind}),false);
  for(const kind of ["openaiEmbedding","rerankAPI","openaiTranscription"] as const) {
    const s={...personal.services[0],kind,baseURL:gateway};
    assert.equal(orgAllows(policy,"services",s),true);
    assert.equal(orgAllows(policy,"services",{...s,baseURL:"https://api.voyageai.com/v1"}),false);
  }
  assert.ok(personal.services.some(s=>s.kind==="appleTTS"));
  for (const kind of ["appleTTS","openaiTTS"] as const) {
    const voice={...personal.services[0],kind};
    const managed=orgRuntimeConfig(policy,{...personal,services:[voice]},true);
    assert.deepEqual(managed.services,[voice]);
    assert.equal(teamServices({config:managed}).service("tts"),undefined);
  }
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

import { teamServices } from "../src/org/teamServices";
test("team capabilities resolve independently, preserving owner even on ID collisions",()=>{
  const org=defaultConfig(false,{baseURL:gateway});
  const personal=structuredClone(org);
  const entry={config:org,teamPersonalApi:"on" as const};
  assert.equal(internalBases({}),undefined);
  assert.deepEqual(internalBases({ORG_INTERNAL_AI_URLS:""}),[]);
  assert.ok(orgAllows({},"services",{kind:"deepgram"}));
  assert.ok(orgAllows({},"providers",{format:"anthropic",baseURL:"https://api.anthropic.com"}));
  personal.providers[0].model="personal";
  personal.services=personal.services.filter(s=>s.kind!=="openaiTranscription");
  const routes=teamServices(entry,personal);
  assert.equal(routes.llm?.item.model,"personal");
  assert.equal(routes.speech?.personal,false);
  assert.equal(routes.rerank?.personal,false);
  assert.equal(routes.service("embedding")?.personal,false);
  assert.equal(routes.service("tts"),undefined);
  org.providers.push({...org.providers[0],id:"OTHER",model:"org-selected"});
  const selected=teamServices(entry,personal,"OTHER");
  assert.equal(selected.llm?.personal,false);
  assert.equal(selected.llm?.item.model,"org-selected");
  assert.equal(selected.rerank?.personal,false);
  assert.equal(teamServices(entry,personal,"MISSING").llm,undefined);
  org.providers=[];
  assert.equal(teamServices(entry,personal).llm?.personal,true);
  assert.equal(teamServices({...entry,teamPersonalApi:"off"},personal).llm,undefined);
  org.services=[];
  assert.equal(teamServices(entry,personal).rerank,undefined);
  assert.equal(teamServices(entry,personal).service("embedding"),undefined);
  assert.equal(teamServices(entry).llm,undefined);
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

test("a personal rerank retry rechecks organization access before sending", async t=>{
  const c=defaultConfig(false,{baseURL:gateway});
  const service=c.services.find(s=>s.kind==="rerankAPI")!;
  let sent=0,checks=0;
  t.mock.method(globalThis,"fetch",async ()=>{
    sent++;
    return new Response("busy",{status:429,headers:{"retry-after":"0.001"}});
  });
  await assert.rejects(new RerankClient(service,"key").rerank("q",["a","b"],2,undefined,async()=>{
    await Promise.resolve();
    if(++checks>1) throw Error("revoked");
  }),/revoked/);
  assert.equal(checks,2);
  assert.equal(sent,1);
});

import { changeApiMode, modelPolicy, readApiMode } from "../src/org/apiMode";
test("API mode upgrades old policies without opening restricted data",()=>{
  const seed = {teamPersonalApi:"off",teamApiPriority:"organization",invite:"admins"} as const;
  assert.equal(readApiMode(seed,false,false,true),"free");
  assert.equal(readApiMode({...seed,publicLinks:"off"},false,false,true),"separate");
  assert.equal(readApiMode(seed,false,false,false),"separate");
  assert.equal(readApiMode({teamApiPriority:"organization"},true,false,false),"separate");
  assert.equal(readApiMode({},true,true,false),"managed");
  assert.equal(readApiMode({membersOwnProviders:"off",teamPersonalApi:"on"},true,false,false),"managed");
  assert.equal(changeApiMode("managed",{membersOwnProviders:"on"},true),"separate");
  assert.equal(changeApiMode("managed",{teamPersonalApi:"on"},true),"managed");
  assert.equal(changeApiMode("free",{apiMode:"managed"},false),undefined);
  assert.equal(changeApiMode("free",{apiMode:"separate",teamPersonalApi:"on"},true),undefined);
  for (const mode of ["managed","separate","free"] as const) {
    assert.equal(changeApiMode(mode,{invite:"members"},true),mode);
    assert.equal(readApiMode(modelPolicy(mode),true,false,false),mode);
  }
});
