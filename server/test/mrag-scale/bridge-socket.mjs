// Real WS framing over loopback. Route the upgrade through both release
// Workers while retaining the original host, ticket and user-slot checks.
import {createServer} from "node:http";
import {once} from "node:events";
import {WebSocket,WebSocketServer} from "ws";
import assert from "node:assert/strict";
import {socketClient} from "./socket.mjs";
export async function bridgeSocket(mf,url,ticket,report){
  const upgrade=headers=>mf.dispatchFetch(url,{headers:{Upgrade:"websocket",...headers}});
  const credentials={"x-scale-ticket":ticket,"x-scale-user":"0"};
  for(const change of [{"x-scale-user":"50"},{"x-scale-user":"00"},{"x-scale-ticket":"bad"},
    {Origin:"https://demo.ardelva.com"},{Cookie:"fixture"},{Authorization:"fixture"}]){
    const denied=await upgrade({...credentials,...change});
    assert.equal(denied.status,404);
    await denied.text();
  }
  // Invalid frames must close without delivering any payload.
  for(const input of [{op:"seed",user:0},{op:"path",user:1},{op:"path",user:0,pad:"界".repeat(180)}]){
    const res=await upgrade(credentials);
    assert.equal(res.status,101);
    const ws=res.webSocket;
    ws.accept();
    const closed=new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error("invalid frame was not refused")),4000);
      ws.addEventListener("message",()=>reject(Error("invalid frame released data")));
      ws.addEventListener("close",()=>{clearTimeout(timer);resolve();});
    });
    ws.send(JSON.stringify({id:1,input}));
    await closed;
  }
  const local=createServer();
  const bridge=new WebSocketServer({noServer:true,perMessageDeflate:false,maxPayload:512});
  local.on("upgrade",async (req,connection,head)=>{
    try{
      assert.equal(req.url,"/api/mrag-scale");
      const res=await upgrade({"x-scale-ticket":req.headers["x-scale-ticket"],"x-scale-user":req.headers["x-scale-user"]});
      if(res.status!==101){connection.destroy();return;}
      const upstream=res.webSocket;
      upstream.accept();
      bridge.handleUpgrade(req,connection,head,ws=>{
        ws.on("error",()=>ws.terminate());
        ws.on("message",data=>upstream.send(data.toString()));
        upstream.addEventListener("message",e=>ws.send(e.data));
        upstream.addEventListener("close",()=>ws.terminate());
        ws.on("close",()=>{try{upstream.close(1000);}catch{}});
      });
    }catch{connection.destroy();}
  });
  local.listen(0,"127.0.0.1");
  await once(local,"listening");
  const client=socketClient(ticket,report,(_url,options)=>new WebSocket(
    "ws://127.0.0.1:"+local.address().port+"/api/mrag-scale",options));
  return {send:client.send,close(){client.close();bridge.close();local.close();}};
}
