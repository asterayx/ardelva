// Keep all synthetic requests independent, sharing a single authenticated
// TLS connection to the fixed Demo host. Never follow redirects or retry a
// measurement. The original admission time still includes stream queueing.
import {connect,sensitiveHeaders} from "node:http2";
import assert from "node:assert/strict";

export function transport(ticket,open=connect) {
  assert.match(ticket,/^[a-zA-Z0-9_-]{43}$/);
  let client;
  function close(){
    client?.destroy();
    client=undefined;
  }
  async function send(input,signal){
    signal.throwIfAborted();
    if(!client || client.closed || client.destroyed) {
      client=open("https://demo.ardelva.com");
      // Streams fail on session errors. Avoid printing any request headers.
      client.on("error",()=>{});
    }
    const body=JSON.stringify(input);
    const started=performance.now();
    let headersMs,routerMs,finishMs;
    const response=await new Promise((resolve,reject)=>{
      const stream=client.request({
        ":method":"POST",":path":"/api/mrag-scale",
        "user-agent":"Ardelva-Demo-Verification/1","content-type":"application/json",
        "content-length":String(Buffer.byteLength(body)),
        "x-scale-ticket":ticket,[sensitiveHeaders]:["x-scale-ticket"],
      },{signal});
      let status=0,length=0;
      const chunks=[];
      const fail=()=>reject(Object.assign(Error("measurement stream failed"),{status}));
      stream.on("finish",()=>{finishMs=performance.now()-started;});
      stream.on("response",headers=>{
        headersMs=performance.now()-started;
        routerMs=Number(headers["x-scale-router-ms"]);
        status=headers[":status"];
      });
      stream.on("data",data=>{
        length+=data.length;
        if(length>2048){fail();stream.destroy();}
        else chunks.push(data);
      });
      stream.on("error",fail);
      stream.on("aborted",fail);
      stream.on("close",fail);
      stream.on("end",()=>{
        if(status===200)resolve(Buffer.concat(chunks).toString("utf8"));
        else fail();
      });
      stream.end(body);
    });
    try {
      const data=JSON.parse(response);
      return input.op==="query"?{...data,headersMs,routerMs,finishMs}:data;
    }
    catch {throw Object.assign(Error("invalid measurement payload"),{status:200});}
  }
  return {send,close};
}

// Only the read-only ABI handshake can be repeated during release
// propagation. Pin the working protocol before allocating any stores.
export function hosted(ticket,report,open=connect,post=fetch) {
  const multiplexed=transport(ticket,open);
  let active;
  const sendHTTP=async(input,signal)=>{
    const started=performance.now();
    const res=await post("https://demo.ardelva.com/api/mrag-scale",{
      method:"POST",redirect:"error",signal,body:JSON.stringify(input),
      headers:{"x-scale-ticket":ticket,"Content-Type":"application/json","User-Agent":"Ardelva-Demo-Verification/1"},
    });
    if(!res.ok){
      await res.body?.cancel();
      throw Object.assign(Error("measurement request failed"),{status:res.status});
    }
    const headersMs=performance.now()-started;
    const routerMs=Number(res.headers.get("x-scale-router-ms")??NaN);
    try {
      const data=await res.json();
      return input.op==="query"?{...data,headersMs,routerMs}:data;
    }
    catch {throw Object.assign(Error("invalid measurement payload"),{status:res.status});}
  };
  const attempt=async(fn,input,signal)=>{
    try {return await fn(input,signal);}
    catch(err){
      const code=Number.isSafeInteger(err?.status)?err.status:0;
      report({op:input.op,protocol:fn===sendHTTP?"https":"h2",status:code});
      throw Object.assign(Error("measurement request failed"),{status:code});
    }
  };
  return {
    close:multiplexed.close,
    async send(input,signal){
      if(active)return attempt(active,input,signal);
      assert.equal(input.op,"abi");
      for(const fn of [multiplexed.send,sendHTTP]){
        signal.throwIfAborted();
        let data;
        // Leave part of the total ten-second deadline for a fresh connection.
        const budget=fn===sendHTTP?signal:AbortSignal.any([signal,AbortSignal.timeout(4000)]);
        try {data=await attempt(fn,input,budget);}
        catch(err){
          if(err.status && err.status!==502 && err.status!==503)throw err;
          continue;
        }
        // A negative self-test is final regardless of protocol.
        active=fn;
        report({op:"abi",protocol:fn===sendHTTP?"https":"h2",status:200});
        return data;
      }
      throw Error("handshake failed");
    }
  };
}
