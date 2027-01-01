// Only loaded inside the offline tools container. Inactive sessions are behind
// a root-only directory, even if a previous Python script changed its file modes.
import { mkdirSync, chmodSync, chownSync, renameSync, rmSync, cpSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { finished } from "node:stream/promises";

const vault="/pool/vault", current="/pool/current";
const ids=new Set();
let next=20000;
export function create(box) {
  while(ids.has(next)) next=next===59999?20000:next+1;
  const uid=box.uid=next;
  next=next===59999?20000:next+1;
  ids.add(uid);
  box.path=vault+"/"+uid;
  mkdirSync(box.path,{mode:0o711});
  for(const dir of ["files","files/input","files/output","tmp"]){
    const path=box.path+"/"+dir;
    mkdirSync(path,{mode:0o700});
    chownSync(path,uid,uid);
  }
  const mpl=box.path+"/tmp/mpl";
  cpSync("/opt/mplconfig",mpl,{recursive:true});
  chownSync(mpl,uid,uid);
}
export function destroy(box) {
  rmSync(box.path,{recursive:true,force:true});
  ids.delete(box.uid);
}
function fatal() {
  // The whole PID namespace and tmpfs must go away on uncertain cleanup.
  console.error("Cannot confirm process isolation. Stopping tools container.");
  process.exit(70);
}

// Keep /workspace stable for existing Python tools. A queued request that
// expires must never start later, after the caller has already given up.
const waiting=new Set();
let active=false;
async function dispatch() {
  if(active) return;
  active=true;
  try {
    for(const entry of waiting){
      waiting.delete(entry);
      clearTimeout(entry.timer);
      const {box,fn,resolve,reject}=entry;
      try {
        if(box.closed) throw Object.assign(Error("workspace closed"),{status:409});
        renameSync(box.path,current);
        try {resolve(await fn());}
        finally {try {renameSync(current,box.path);} catch {fatal();}}
      } catch(e) {reject(e);}
    }
  } finally {active=false;}
}
export function serialized(box,fn) {
  return new Promise((resolve,reject)=>{
    const entry={box,fn,resolve,reject};
    entry.timer=setTimeout(()=>{
      waiting.delete(entry);
      reject(Object.assign(Error("tools queue expired"),{status:429}));
    },30000);
    waiting.add(entry);
    void dispatch();
  });
}

export async function command(box,args,input,cap,timeout,collect) {
  const proc=spawn("python3",["-I","/opt/runner.py",String(box.uid),...args],{
    stdio:["pipe","pipe","pipe","pipe"],env:{PATH:"/usr/local/bin:/usr/bin:/bin",LANG:"C.UTF-8"}
  });
  // Give the launcher time to install its handler even on immediate abort.
  let ready=false,cancelled=false;
  const stop=()=>{
    cancelled=true;
    if(ready) proc.kill("SIGTERM");
  };
  const started=()=>{
    ready=true;
    if(cancelled) stop();
  };
  box.stop=stop;
  const alarm=setTimeout(stop,timeout);
  const deadline=setTimeout(fatal,timeout+8000);
  try {
    const done=once(proc,"close");
    const sent=finished(proc.stdin).catch(e=>{if(e.code!=="EPIPE") throw e;});
    proc.stdin.end(input);
    const [[code],out,err,proof]=await Promise.all([done,collect(proc.stdout,cap,false),
      collect(proc.stderr,16384,true),collect(proc.stdio[3],32,false,started),sent]);
    if(proof.data.toString()!=="readyclean"||code===null) fatal();
    return {code,out,err};
  } catch {fatal();}
  finally {clearTimeout(deadline);clearTimeout(alarm);box.stop=null;}
}

export async function init(collect) {
  chmodSync("/pool",0o711);
  mkdirSync(vault,{mode:0o700});
  chownSync("/ipc",0,1000);
  chmodSync("/ipc",0o750);
  const box={};
  create(box);
  const probe=await serialized(box,()=>command(box,["probe"],null,1024,10000,collect));
  destroy(box);
  if(probe.code!==0) fatal();
}
