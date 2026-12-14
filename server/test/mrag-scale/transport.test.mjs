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
