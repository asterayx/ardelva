import test from "node:test";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import WebSocket from "ws";
import {socketClient} from "./socket.mjs";

const ticket="f".repeat(43);
const query=(user=0)=>({op:"query",user});
const path={op:"path",user:0};
function fixture(){
  const sockets=[],events=[];
  const client=socketClient(ticket,r=>events.push(r),(url,options)=>{
    const ws=Object.assign(new EventEmitter(),{url,options,readyState:WebSocket.CONNECTING,written:[]});
    ws.send=(body,callback)=>ws.written.push({...JSON.parse(body),callback});
    ws.establish=(ray="0123456789abcdef-SJC")=>{
      ws.emit("upgrade",{headers:{"cf-ray":ray}});
      ws.readyState=WebSocket.OPEN;
      ws.emit("open");
    };
    ws.terminate=()=>{
      ws.readyState=WebSocket.CLOSED;
      ws.emit("close");
    };
    ws.reply=(overrides={})=>{
      ws.emit("message",Buffer.from(JSON.stringify({
        id:ws.written.at(-1).id,status:200,data:{found:true},routerMs:7,...overrides,
      })),false);
    };
    sockets.push(ws);
    return ws;
  });
  return {sockets,events,send:(input,signal=AbortSignal.timeout(4000))=>client.send(input,signal),close:client.close};
}

test("50 synthetic users each reuse their own fixed WSS session with no extra requests",async()=>{
  const {sockets,events,send,close}=fixture();
  assert.equal(sockets.length,0);
  const all=Promise.all(Array.from({length:50},(_,i)=>send(query(i))));
  assert.equal(sockets.length,50);
  for(const [user,ws] of sockets.entries()){
    assert.equal(ws.url,"wss://demo.ardelva.com/api/mrag-scale");
    assert.deepEqual(ws.options,{headers:{"x-scale-ticket":ticket,"x-scale-user":String(user),
      "User-Agent":"Ardelva-Demo-Verification/1"},perMessageDeflate:false,followRedirects:false,maxPayload:4096});
    assert.equal(ws.written.length,0);
    ws.establish(user===49?ticket+"-XYZ":undefined);
    assert.equal(ws.written.length,1);
    assert.deepEqual(ws.written[0].input,query(user));
    assert.equal(ws.written[0].id,1);
    ws.written[0].callback();
  }
  for(let i=49;i>=0;i--)sockets[i].reply({data:{user:i}});
  for(const [i,result] of (await all).entries()){
    assert.equal(result.user,i);
    assert.equal(result.routerMs,7);
    assert.ok(result.frameMs>=result.finishMs && result.finishMs>=0);
    assert.ok(!Object.hasOwn(result,"headersMs"));
  }
  const next=send(path),ws=sockets[0];
  assert.equal(ws.written[1].id,2);
  assert.deepEqual(ws.written[1].input,path);
  ws.reply({data:{path:true}});
  ws.written[1].callback();
  assert.deepEqual(await next,{path:true});
  close();
  close();
  assert.ok(sockets.every(s=>s.readyState===WebSocket.CLOSED));
  assert.deepEqual(events,[{op:"close",protocol:"wss",slots:50,opened:50,regions:{SJC:49}}]);
});

test("control operations, invalid users, inactive tickets and already aborted work cannot connect",async()=>{
  assert.throws(()=>socketClient(ticket+"x",()=>{}),e=>!e.message.includes(ticket));
  const {sockets,events,send,close}=fixture();
  for(const op of ["abi","clear","seed","verify","revoke","write",ticket])await assert.rejects(send({op,user:0}));
  for(const user of [undefined,null,"0",1.5,50,-1])await assert.rejects(send({op:"query",user}));
  await assert.rejects(send(query(),AbortSignal.abort(Error(ticket))),e=>!e.message.includes(ticket));
  close();
  await assert.rejects(send(query()));
  assert.equal(sockets.length,0);
  assert.ok(!JSON.stringify(events).includes(ticket));
});

test("one outstanding request per slot, interruption and stale replies never cause retries",async()=>{
  const {sockets,events,send,close}=fixture();
  for(const connecting of [true,false]){
    const ctl=new AbortController();
    const current=send(query(),ctl.signal),old=sockets.at(-1);
    if(!connecting)old.establish();
    await assert.rejects(send(path));
    ctl.abort(Error(ticket));
    await assert.rejects(current,e=>e.status===0 && !e.message.includes(ticket));
    assert.equal(old.readyState,WebSocket.CLOSED);
    const replacement=send(query());
    const ws=sockets.at(-1);
    assert.notEqual(ws,old);
    ws.establish();
    if(!connecting){
      old.written[0].callback();
      old.reply({data:{found:false}});
    }
    old.emit("error",Error(ticket));
    ws.written[0].callback();
    ws.reply();
    assert.equal((await replacement).found,true);
    ws.terminate();
  }
  assert.equal(sockets.length,4);
  close();
  assert.equal(events.at(-1).slots,1);
  assert.equal(events.at(-1).opened,4);
  assert.ok(!JSON.stringify(events).includes(ticket));
});

test("HTTP refusal and frame errors have sanitized statuses and never switch transports",async()=>{
  for(const status of [302,401,403,404,503]){
    const {sockets,events,send,close}=fixture();
    const request=send(query());
    let disposed=false;
    sockets[0].emit("unexpected-response",null,{statusCode:status,destroy(){disposed=true;}});
    await assert.rejects(request,{status});
    assert.equal(disposed,true);
    assert.equal(sockets.length,1);
    assert.deepEqual(events,[{op:"query",protocol:"wss",status}]);
    close();
  }
  const {sockets,events,send,close}=fixture();
  for(const corrupt of [
    ws=>ws.reply({id:2}),ws=>ws.reply({data:[]}),ws=>ws.reply({routerMs:-1}),
    ws=>ws.reply({data:{headersMs:1}}),ws=>ws.reply({status:401,data:ticket}),
    ws=>ws.emit("message",Buffer.from(ticket),false),
    ws=>ws.emit("message",Buffer.from("{}"),true),ws=>ws.reply({data:{tail:"测".repeat(1400)}}),
    ws=>ws.emit("error",Error(ticket)),ws=>ws.terminate(),
  ]){
    const request=send(query()),ws=sockets.at(-1);
    ws.establish();
    ws.written[0].callback();
    corrupt(ws);
    await assert.rejects(request,e=>!e.message.includes(ticket));
    assert.equal(ws.readyState,WebSocket.CLOSED);
  }
  const request=send(query()),ws=sockets.at(-1);
  ws.establish();
  ws.written[0].callback(Error(ticket));
  await assert.rejects(request,e=>!e.message.includes(ticket));
  await assert.rejects(send({...query(),padding:"测".repeat(1400)}));
  assert.equal(sockets.at(-1).written.length,1);
  close();
  assert.ok(!JSON.stringify(events).includes(ticket));
  assert.equal(events.filter(r=>r.status===401).length,1);
});

test("closing the client rejects both connecting and established requests",async()=>{
  const {sockets,send,close}=fixture();
  const pending=Promise.allSettled([send(query(1)),send(query(2))]);
  sockets[0].establish();
  close();
  assert.ok((await pending).every(r=>r.status==="rejected"));
  assert.ok(sockets.every(s=>s.readyState===WebSocket.CLOSED));
});

test("512-byte request limit and 4096-byte reply limit count UTF-8 envelope bytes",async()=>{
  const {sockets,send,close}=fixture();
  const input={...query(),pad:"测"};
  const bytes=x=>Buffer.byteLength(JSON.stringify(x));
  input.pad+=".".repeat(512-bytes({id:1,input}));
  await assert.rejects(send({...input,pad:input.pad+"."}));
  assert.equal(sockets.length,0);
  const pending=send(input),ws=sockets[0];
  ws.establish();
  assert.equal(ws.written[0].id,1);
  ws.written[0].callback();
  const reply={id:1,status:200,data:{pad:"测"},routerMs:0};
  reply.data.pad+=".".repeat(4096-bytes(reply));
  ws.reply(reply);
  assert.equal((await pending).pad,reply.data.pad);
  const next=send(query());
  ws.written[1].callback();
  reply.data.pad+=".";
  ws.reply({...reply,id:2});
  await assert.rejects(next);
  close();
});
