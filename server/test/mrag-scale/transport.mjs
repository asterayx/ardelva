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
    const response=await new Promise((resolve,reject)=>{
      const stream=client.request({
        ":method":"POST",":path":"/api/mrag-scale",
        "x-scale-ticket":ticket,[sensitiveHeaders]:["x-scale-ticket"],
      },{signal});
      let status=0,length=0;
      const chunks=[];
      const fail=()=>reject(Error("measurement stream failed"));
      stream.on("response",headers=>{status=headers[":status"];});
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
      stream.end(JSON.stringify(input));
    });
    return JSON.parse(response);
  }
  return {send,close};
}
