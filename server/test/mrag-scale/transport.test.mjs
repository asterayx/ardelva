import test from "node:test";
import assert from "node:assert/strict";
import {sensitiveHeaders} from "node:http2";
import {EventEmitter} from "node:events";
import {transport} from "./transport.mjs";

const fixture="f".repeat(43);
test("50 distinct requests share TLS and never index the temporary header",async()=>{
  let opened=0;
  const pending=[];
  const client=new EventEmitter();
  client.request=(headers,options)=>{
    assert.equal(headers[":method"],"POST");
    assert.equal(headers[":path"],"/api/mrag-scale");
    assert.deepEqual(headers[sensitiveHeaders],["x-scale-ticket"]);
    assert.equal(headers["x-scale-ticket"],fixture);
    const stream=new EventEmitter();
    options.signal.addEventListener("abort",()=>stream.emit("aborted"));
    stream.end=text=>pending.push({stream,text});
    stream.destroy=()=>stream.emit("close");
    return stream;
  };
  client.destroy=()=>client.destroyed=true;
  const tx=transport(fixture,origin=>{
    assert.equal(origin,"https://demo.ardelva.com");
    opened++;
    return client;
  });
  const send=(i,signal=AbortSignal.timeout(4000))=>tx.send({user:i},signal);
  const all=Promise.all(Array.from({length:50},(_,i)=>send(i)));
  function reply({stream,text},status){
    stream.emit("response",{":status":status});
    stream.emit("data",Buffer.from(text));
    stream.emit("end");
    stream.emit("close");
  }
  assert.equal(pending.length,50);
  while(pending.length)reply(pending.pop(),200);
  assert.deepEqual((await all).map(v=>v.user),Array.from({length:50},(_,i)=>i));
  for(const status of [302,401,500,200]){
    const failed=send(1);
    reply({...pending.pop(),text:"x".repeat(status===200?2049:1)},status);
    await assert.rejects(failed,/measurement stream failed/);
  }
  const controller=new AbortController(),aborted=send(1,controller.signal);
  controller.abort();
  await assert.rejects(aborted,/measurement stream failed/);
  assert.equal(pending.length,1);
  assert.equal(opened,1);
  tx.close();
  assert.equal(client.destroyed,true);
});

import {hosted} from "./transport.mjs";
test("fallback only before provisioning, no credentials in errors and no query retries",async()=>{
  const events=[],seen=[];
  const tx=hosted(fixture,row=>events.push(row),()=>{throw Error(fixture);},async(url,opts)=>{
    assert.equal(url,"https://demo.ardelva.com/api/mrag-scale");
    assert.equal(opts.redirect,"error");
    const {op}=JSON.parse(opts.body);
    seen.push(op);
    return op==="abi"?Response.json({ok:true}):new Response(fixture,{status:503});
  });
  const send=op=>tx.send({op},AbortSignal.timeout(1000));
  await assert.rejects(send("seed"));
  assert.deepEqual(await send("abi"),{ok:true});
  await assert.rejects(send("query"),/measurement request failed/);
  assert.deepEqual(seen,["abi","query"]);
  assert.deepEqual(events.map(x=>x.status),[0,200,503]);
  assert.ok(!JSON.stringify(events).includes(fixture));
  tx.close();
});

test("refused preflight never changes protocols",async()=>{
  const events=[],client=new EventEmitter();
  client.destroy=()=>{};
  client.request=()=>{
    const stream=new EventEmitter();
    stream.end=()=>{
      stream.emit("response",{":status":404});
      stream.emit("end");
    };
    return stream;
  };
  const tx=hosted(fixture,row=>events.push(row),()=>client,()=>assert.fail());
  await assert.rejects(tx.send({op:"abi"},AbortSignal.timeout(1000)),{status:404});
  assert.deepEqual(events,[{op:"abi",protocol:"h2",status:404}]);
  tx.close();
});

test("malformed success is final and retains the HTTP status",async()=>{
  const events=[],client=new EventEmitter();
  client.destroy=()=>{};
  const signal=AbortSignal.timeout(10000);
  client.request=(_headers,opts)=>{
    assert.notEqual(opts.signal,signal);
    const stream=new EventEmitter();
    stream.end=()=>{
      stream.emit("response",{":status":200});
      stream.emit("data",Buffer.from("not json"));
      stream.emit("end");
    };
    return stream;
  };
  const tx=hosted(fixture,row=>events.push(row),()=>client,()=>assert.fail());
  await assert.rejects(tx.send({op:"abi"},signal),{status:200});
  assert.deepEqual(events,[{op:"abi",protocol:"h2",status:200}]);
  tx.close();
});

test("query keeps only numeric intervals from the authenticated response",async()=>{
  const client=new EventEmitter();
  client.destroy=()=>{};
  client.request=()=>{
    const stream=new EventEmitter();
    stream.end=()=>{
      stream.emit("finish");
      stream.emit("response",{":status":200,"x-scale-router-ms":"11","x-internal":fixture});
      stream.emit("data",Buffer.from('{"found":true,"objectMs":9}'));
      stream.emit("end");
    };
    return stream;
  };
  const tx=transport(fixture,()=>client);
  const result=await tx.send({op:"query"},AbortSignal.timeout(1000));
  assert.equal(result.routerMs,11);
  assert.equal(result.objectMs,9);
  assert.ok(result.finishMs>=0 && result.headersMs>=result.finishMs);
  assert.ok(!JSON.stringify(result).includes(fixture));
  tx.close();
});
