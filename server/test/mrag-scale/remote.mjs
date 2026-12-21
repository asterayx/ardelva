// Unprivileged child process. The short-lived credential arrives via stdin.
import {readFileSync} from "node:fs";
import {socketClient} from "./socket.mjs";
import {hosted} from "./transport.mjs";
import {drive} from "./drive.mjs";
import {ready,pathSample} from "./path.mjs";
const key=readFileSync(0,"utf8").trim();
if(!/^[a-zA-Z0-9_-]{43}$/.test(key))throw Error("invalid ticket");
const report=data=>console.log("MRAG_TRANSPORT "+JSON.stringify(data));
const client=hosted(key,report,undefined,undefined,{perUser:true});
const socket=socketClient(key,report);
let last="setup",users,control;
const log=(event,data)=>{
  console.log("MRAG_SCALE "+JSON.stringify({event,data}));
  if(data.phase==="setup"){users=data.users;control=undefined;}
  if(data.phase==="hot"||data.phase==="recovery")control={level:data.level,n:data.n};
};
try{
  report({op:"ready",checks:await ready(process.env.SCALE_RELEASE)});
  const result=await drive(async (input,signal)=>{
    if(input.op!=="clear")last=input.op;
    return (input.op==="query"?socket:client).send(input,signal);
  },"pilot",log);
  if(!result.ok)console.log("::warning::P6 capacity not accepted. Review MRAG_SCALE evidence.");
  // Never continue after a safety, authorization or transport fault.
  // One independent network diagnostic at most, at the last measured load.
  if(control && (result.ok || (result.violations.length===1 && result.violations[0]==="p95"))){
    last="path";
    report(await pathSample(socket.send,users,control.level,control.n));
  }
}catch{
  log("interrupted",{last});
  process.exitCode=1;
}finally{socket.close();client.close();}
