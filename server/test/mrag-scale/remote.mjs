// Unprivileged child process. The short-lived credential arrives via stdin.
import { readFileSync } from "node:fs";
import {hosted} from "./transport.mjs";
import { drive } from "./drive.mjs";
const key=readFileSync(0,"utf8").trim();
if(!/^[a-zA-Z0-9_-]{43}$/.test(key))throw Error("invalid ticket");
const client=hosted(key,data=>console.log("MRAG_TRANSPORT "+JSON.stringify(data)),undefined,undefined,{perUser:true});
const log=(event,data)=>console.log("MRAG_SCALE "+JSON.stringify({event,data}));
let last="setup";
try{
  // Let the private service binding propagate independently of the Demo
  // version. Do not include this pause in the measured request path.
  await new Promise(resolve=>setTimeout(resolve,10000));
  const result=await drive(async (input,signal)=>{
    if(input.op!=="clear")last=input.op;
    return client.send(input,signal);
  },"pilot",log);
  // A completed, negative capacity verdict is distinct from a deployment
  // failure. Do not mark the measurement as passing in the release logs.
  if(!result.ok)console.log("::warning::P6 capacity not accepted. Review MRAG_SCALE evidence.");
}catch{
  log("interrupted",{last});
  process.exitCode=1;
}finally{client.close();}
