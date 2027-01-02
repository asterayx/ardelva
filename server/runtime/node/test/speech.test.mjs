import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { configureNetGuard } from "../../../src/netguard.ts";
import { speechFetch } from "../network.mjs";

test("speech keeps an immediate greeting until the relay subscribes",async()=>{
  configureNetGuard({ALLOW_PRIVATE_HOSTS:"127.0.0.1"});
  const server = new WebSocketServer({host:"127.0.0.1",port:0});
  server.on("connection",ws=>ws.send("session.created"));
  try {
    await once(server,"listening");
    const url="http://127.0.0.1:"+server.address().port+"/realtime";
    for(let i=0;i<8;i++) {
      const {webSocket:ws} = await speechFetch(url,{headers:new Headers()});
      try {
        await nextTurn();
        ws.accept();
        await Promise.resolve();
        const [data]=await once(ws,"message",{signal:AbortSignal.timeout(3000)});
        assert.equal(data.toString(),"session.created");
      } finally { ws.close(); }
    }
  } finally {
    for(const ws of server.clients) ws.terminate();
    server.close();
    configureNetGuard({});
  }
});
