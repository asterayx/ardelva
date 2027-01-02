// Exercise the actual user-side knowledge proxy and generation boundary.
// User identities are injected after authentication. No real service is called.
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {setTimeout as wait} from "node:timers/promises";
import {InternalError} from "../../src/org/stubs.ts";
import {Org,storage} from "./runtime.mjs";
const hooks=registerHooks({
  // Match Workers' compiled module import without linking WASI in Node.
  load(url, context, next) {
    if (!url.endsWith("/@evan/opus/wasm/opus.wasm")) return next(url, context);
    return {
      shortCircuit: true, format: "module",
      source: `import { readFileSync } from "node:fs";
        export default new WebAssembly.Module(readFileSync(new URL(import.meta.url)));`,
    };
  },
  resolve(specifier,context,next){
    if(specifier==="cloudflare:sockets"||specifier==="cloudflare:workers"){
      return {shortCircuit:true,url:"data:text/javascript,export class DurableObject {} export function connect(){throw Error('no sockets')}"};
    }
    return next(specifier,context);
  }
});
const {UserAgent}=await import("../../src/agent.ts");
hooks.deregister();
const tenant="o-"+"a".repeat(20),room="faf-e";
const provider={id:"synth",model:"inkling-2-small",stream:true,
  baseURL:"https://answer.invalid/v1",format:"openai",extraHeaders:"",authStyle:"bearer"};
const originalFetch=globalThis.fetch;
const results=[];

async function trial(mode,stream){
  const orgStore=storage(),userStore=storage();
  const db=orgStore.sql;
  const pending=[];
  const waitUntil=p=>pending.push(p);
  const org=new Org({storage:orgStore,waitUntil},{ORG_SINGLE:"on"});
  db.exec("INSERT INTO kv VALUES('id',?),('config',?),('configRev','17')",tenant,JSON.stringify({providers:[provider]}));
  db.exec("INSERT INTO members(user_id,role,joined) VALUES('reader','member',1),('owner','owner',1)");
  db.exec("INSERT INTO spaces VALUES(?,'采购','owner',0,1)",room);
  db.exec("INSERT INTO space_grants VALUES(?,'*','reader')",room);
  const deadline=Date.now()+1500;
  const secret="SYNTHETIC_BODY_"+mode;
  const reply="SYNTHETIC_REPLY_"+mode;
  const metadata={approved:true,approvedRev:2,...(mode==="ttl"?{effectiveUntil:deadline}:{})};
  db.exec("INSERT INTO space_items VALUES(?,'target','采购条款','memory',2,'owner',1,0,?)",room,JSON.stringify(metadata));
  db.exec("INSERT INTO space_versions VALUES('target',2,?,'owner',1)",secret);
  db.exec("INSERT INTO space_items VALUES(?,'blocked','BLOCKED_TITLE','memory',1,'owner',1,0,'{}')",room);
  db.exec("INSERT INTO space_versions VALUES('blocked',1,'BLOCKED_BODY','owner',1)");
  let changed=false,calls=0,verifications=0,failures=[];
  const revoke=()=>{
    changed=true;
    db.exec("UPDATE space_items SET extra=json_set(extra,'$.approved',0) WHERE id='target'");
  };
  const stub={
    fetch:async(url,init)=>{
      if(url.includes("/verify/"))verifications++;
      const response=await org.fetch(new Request(url,init));
      if(url.endsWith("/internal/secrets")&&mode==="secret"&&!changed)revoke();
      if(url.includes("/retrieve/")&&mode==="model"&&!changed){
        changed=true;
        db.exec("UPDATE kv SET value='18' WHERE key='configRev'");
      }
      return response;
    }
  };
  const agent={
    env:{ORG_SINGLE:"on",DIRECTORY:{},ORG:{idFromName:id=>id,get:id=>{assert.equal(id,tenant);return stub}}},
    userId:"reader",caller:()=>({userId:"reader"}),ctx:{storage:userStore,waitUntil},
    teamRoutes:UserAgent.prototype.teamRoutes,store:{configRev:()=>1,overlay:()=>null,personalConfig:()=>undefined},
    usageQueue:{enqueueTeam(){}},flushUsage:async()=>{},trError:t=>t
  };
  const request=async(action,payload)=>{
    const url=new URL("https://app.invalid/api/o/"+tenant+"/spaces/"+room+"/"+action);
    const req=new Request(url,payload?{method:"POST",body:JSON.stringify(payload),headers:{
      "content-type":"application/json",accept:stream?"application/x-ndjson":"application/json"}}:{});
    try {
      const response=await UserAgent.prototype.orgProxy.call(agent,req,tenant,url);
      if(mode==="midstream" && payload){
        let raw="";
        for await (const chunk of response.body){
          raw+=new TextDecoder().decode(chunk);
          if(raw.includes('"delta":"PUBLIC_PREFIX"'))gate.resolve();
        }
        return {status:response.status,raw};
      }
      return {status:response.status,raw:await response.text()};
    }catch(e){
      // orgProxy throws typed internal errors to the outer HTTP handler.
      if(mode!=="model"||stream||!(e instanceof InternalError))throw e;
      return {status:e.status,raw:e.message,thrown:true};
    }
  };
  const gate=Promise.withResolvers();
  const ask=previous=>request("knowledge/"+room,{text:"采购条款的编号是多少",scope:"current",previous});
  globalThis.fetch=async(url,init)=>{
    try {
      assert.equal(url,provider.baseURL+"/chat/completions");
      assert.equal(changed,false);
      assert.ok(init.body.includes(secret));
      assert.ok(!init.body.includes("BLOCKED_"));
      calls++;
      if(mode==="live"||mode==="retry")revoke();
      if(mode==="retry"){
        assert.equal(JSON.parse(init.body).thinking_token_budget,32);
        return Response.json({error:{message:"unsupported thinking_token_budget"}},{status:422});
      }
      if(mode==="ttl"){
        assert.ok(Date.now()<deadline);
        await wait(deadline-Date.now()+10);
        changed=true;
      }
      const event={choices:[{delta:{content:reply},finish_reason:"stop"}]};
      if(mode==="midstream"){
        // Do not revoke until the real client consumed a verified first batch.
        // The next model token and final completion must be suppressed.
        return new Response(new ReadableStream({async start(controller){
          const send=value=>controller.enqueue(new TextEncoder().encode("data: "+value+"\n\n"));
          const timer=setTimeout(()=>gate.reject(Error("first delta timeout")),3000);
          try {
            send(JSON.stringify({choices:[{delta:{content:"PUBLIC_PREFIX"}}]}));
            await gate.promise;
            revoke();send(JSON.stringify(event));send("[DONE]");controller.close();
          } catch(e){ failures.push(e);controller.error(e); }
          finally { clearTimeout(timer); }
        }}));
      }
      return new Response("data: "+JSON.stringify(event)+"\n\ndata: [DONE]\n\n");
    } catch(e){failures.push(e);throw e}
  };
  try {
    const output=await ask();
    if(failures.length)throw failures[0];
    const events=stream?output.raw.trim().split("\n").map(s=>JSON.parse(s)):[];
    const history=async()=>JSON.parse((await request("knowledge-history")).raw).turns;
    if(mode==="archive"){
      assert.equal(output.status,200);
      assert.ok(output.raw.includes(reply));
      const turn=(await history())[0];
      assert.equal(turn.result.answer,reply);
      assert.equal((await history()).length,1);
      revoke();
      assert.deepEqual(await history(),[]);
      const followup=await ask(turn.id);
      assert.ok(!followup.raw.includes(secret)&&!followup.raw.includes(reply));
      if(stream)assert.ok(followup.raw.includes('"error"'));else assert.equal(followup.status,409);
    }else{
      assert.ok(changed);
      assert.ok(!output.raw.includes(reply)&&!output.raw.includes(secret));
      if(stream){
        assert.ok(events.some(e=>e.error));
        assert.ok(events.every(e=>!e.done&&!e.meta));
        assert.deepEqual(events.filter(e=>e.delta).map(e=>e.delta),mode==="midstream"?["PUBLIC_PREFIX"]:[]);
      }else assert.equal(output.status,409);
      assert.ok((await history()).every(t=>t.state==="interrupted"&&!t.result));
    }
    assert.equal(calls,["secret","model"].includes(mode)?0:1);
    if(mode==="retry")assert.ok(verifications>=2);
    if(failures.length)throw failures[0];
    results.push({mode,stream,calls,verifications,status:output.status,typedError:!!output.thrown,
      errorEvent:events.some(e=>!!e.error),deltas:events.filter(e=>e.delta).length,answerReleased:output.raw.includes(reply)});
  } finally{
    await Promise.all(pending);
    orgStore.close();userStore.close();
  }
}
try {
  for(const stream of [false,true])for(const mode of ["secret","model","retry","live","archive","ttl"])
    await trial(mode,stream);
  await trial("midstream",true);
  console.log(JSON.stringify({runtime:process.version,synthetic:true,cases:results.length,results},null,2));
}finally{globalThis.fetch=originalFetch}
