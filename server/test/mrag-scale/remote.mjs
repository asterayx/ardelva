// Unprivileged child process. The short-lived credential arrives via stdin.
import { readFileSync } from "node:fs";
import { drive } from "./drive.mjs";
const key=readFileSync(0,"utf8").trim();
if(!/^[a-zA-Z0-9_-]{43}$/.test(key))throw Error("invalid ticket");
const url="https://demo.ardelva.com/api/mrag-scale";
const log=(event,data)=>console.log("MRAG_SCALE "+JSON.stringify({event,data}));
let last="setup";
try{
  const result=await drive(async (input,signal)=>{
    if(input.op!=="clear")last=input.op;
    const res=await fetch(url,{method:"POST",body:JSON.stringify(input),
      headers:{"x-scale-ticket":key},redirect:"error",signal});
    if(!res.ok)throw Error("rejected");
    return res.json();
  },"pilot",log);
  // A completed, negative capacity verdict is distinct from a deployment
  // failure. Do not mark the measurement as passing in the release logs.
  if(!result.ok)console.log("::warning::P6 capacity not accepted. Review MRAG_SCALE evidence.");
}catch{
  log("interrupted",{last});
  process.exitCode=1;
}
