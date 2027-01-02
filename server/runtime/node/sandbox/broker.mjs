// Local control plane. Only the optional dynamic broker can contact a dedicated
// Docker daemon. Never accept a command, image, mount, environment or
// container ID from the application. Python and attachments go on stdin.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync,chownSync,unlinkSync } from "node:fs";
import { once } from "node:events";
import { finished } from "node:stream/promises";

const socket=process.env.SANDBOX_SOCKET || "/ipc/sandbox.sock";
const image=process.env.SANDBOX_IMAGE;
const resident=process.env.SANDBOX_RESIDENT==="1"?await import("./resident.mjs"):null;
if (!resident && !/^ardelva-sandbox:[a-zA-Z0-9_.-]+$/.test(image)) throw Error("Invalid sandbox image");
const MiB=1024*1024, idle=600_000, limit=resident?32:4, maxFile=128*MiB;
const boxes=new Map();
const project=process.env.SANDBOX_PROJECT;
if(project && !/^[a-z0-9][a-z0-9_-]*$/.test(project))throw Error("Invalid sandbox project");
const ownerLabel=project && "ardelva.project="+project;
const validId=id=>typeof id==="string" && /^[a-zA-Z0-9-]{1,64}$/.test(id);
const fail=(status,message)=>{throw Object.assign(Error(message),{status});};
function checkPath(path) {
  if(typeof path!=="string" || path.length>2048 || path.includes("\0") ||
     (path!=="/workspace" && !path.startsWith("/workspace/")) ||
     path.split("/").slice(2).some(p=>!p || p===".." || p==="."))
    fail(400,"invalid workspace path");
}

// Drain both streams even when a script exceeds its displayed output budget.
async function collect(stream,cap,tail,onStart) {
  let bytes=0,size=0,parts=[];
  for await (const data of stream) {
    if(!bytes) onStart?.();
    bytes+=data.length;
    if(tail){
      parts.push(data);size+=data.length;
      while(size-parts[0].length>=cap) size-=parts.shift().length;
    } else if(size<cap){
      const chunk=data.subarray(0,cap-size);
      parts.push(chunk);size+=chunk.length;
    }
  }
  return {bytes,data:Buffer.concat(parts).subarray(tail?Math.max(0,size-cap):0)};
}
async function cli(args,input,cap=65536,timeout=60000){
  const proc=spawn("docker",args,{timeout,killSignal:"SIGKILL"});
  const exit=once(proc,"close");
  const sent=finished(proc.stdin).catch(err=>{if(err.code!=="EPIPE") throw err;});
  proc.stdin.end(input);
  const [[code],out,err]=await Promise.all([exit,collect(proc.stdout,cap,false),collect(proc.stderr,16384,true),sent]);
  return {code,out,err};
}
async function remove(box) {
  if(!box.removing) box.removing=(async()=>{
    box.closed=true;
    await box.started.catch(()=>{});
    if(resident){
      box.stop?.();
      await box.running?.catch(()=>{});
      resident.destroy(box);
      boxes.delete(box.key);
      return;
    }
    const r=await cli(["rm","-f",box.name]);
    if(r.code!==0 && !r.err.data.toString().includes("No such container")) throw Error("worker cleanup failed");
    boxes.delete(box.key);
  })().catch(err=>{box.removing=null;throw err;});
  return box.removing;
}
async function start(box) {
  if(resident) return resident.create(box);
  const r=await cli(["run","--pull=never","--rm","-d","--name",box.name,
    "--label","ardelva.worker=1",...(ownerLabel?["--label",ownerLabel]:[]),"--user=65534:65534","--network=none","--read-only",
    "--cap-drop=ALL","--security-opt=no-new-privileges","--log-driver=none",
    "--env=MPLCONFIGDIR=/tmp/mpl","--cpus=1","--memory=1536m","--memory-swap=1536m","--pids-limit=160",
    "--ulimit","nofile=1024:1024","--ulimit","nproc=256:256","--ulimit","core=0:0",
    "--ulimit","fsize=268435456:268435456","--ulimit","cpu=1800:1805",
    "--tmpfs","/workspace:rw,nosuid,nodev,noexec,size=512m,mode=1777",
    "--tmpfs","/tmp:rw,nosuid,nodev,noexec,size=256m,mode=1777",
    image,"sh","-ec","mkdir input output && cp -r /opt/mplconfig /tmp/mpl && exec sleep 7200"]);
  if(r.code!==0) fail(503,"isolated worker failed to start");
}
async function execute(box,op,args,input) {
  await box.started;
  if(box.closed) fail(409,"workspace closed");
  if(op==="prepare") return false;
  const invoke=()=>{
    if(op==="run"&&box.pending.get(args.id)?.cancelled) fail(409,"cancelled");
    return runCommand(box,op,args,input);
  };
  if(!resident) return invoke();
  box.running=resident.serialized(box,invoke);
  try {return await box.running;}
  finally {box.running=null;}
}
async function runCommand(box,op,args,input) {
  if(op!=="run"){
    const cap=op==="read"?maxFile:8*MiB;
    const r=resident?await resident.command(box,[op,args.path],input,cap,60000,collect)
      :await cli(["exec","-i",box.name,"python3","-I","/opt/files.py",op,args.path],input,cap);
    if(r.code!==0 || r.out.bytes>cap) fail(422,"workspace file operation failed");
    if(op==="read") return r.out.data;
    return op==="list"?JSON.parse(r.out.data.toString()):true;
  }
  const {id,timeout}=args;
  const before=Date.now();
  const task=box.active={id};
  const timer=setTimeout(()=>{
    task.timedOut=true;
    remove(box).catch(()=>console.error("Worker removal will retry"));
  },timeout*1000);
  try {
    const r=resident?await resident.command(box,["run"],input,65536,(timeout+1)*1000,collect)
      :await cli(["exec","-i",box.name,"python3","-I","-u","-"],input,65536,(timeout+30)*1000);
    if(!resident&&(task.timedOut||task.cancelled)) await remove(box);
    if(r.code===null) fail(504,"worker did not respond");
    return {exitCode:task.timedOut?124:task.cancelled?137:r.code,timedOut:!!task.timedOut,
      durationMs:Date.now()-before,stdout:r.out.data.toString(),stderr:r.err.data.toString(),
      stdoutBytes:r.out.bytes,stderrBytes:r.err.bytes};
  } finally {clearTimeout(timer);box.active=null;}
}

let reserved=0,closing=false;
async function handle(req) {
  const match=/^\/([a-f0-9]{64})\/(prepare|write|read|list|run|abort)$/.exec(req.url);
  if(!match||req.method!=="POST"||closing) fail(404,"not found");
  const [,key,op]=match;
  let args;
  try {args=JSON.parse(Buffer.from(req.headers["x-args"],"base64").toString());}
  catch {fail(400,"invalid arguments");}
  if(!args || typeof args!=="object") fail(400,"invalid arguments");
  if(["list","write","read"].includes(op)) checkPath(args.path);
  if((op==="run"||op==="abort")&&!validId(args.id)) fail(400,"invalid run");
  if(op==="run"&&(!Number.isInteger(args.timeout)||args.timeout<1||args.timeout>1800)) fail(400,"invalid timeout");
  const size=Number(req.headers["content-length"]);
  if(!Number.isSafeInteger(size)||size<0||size>(op==="write"?maxFile:op==="run"?2*MiB:0)) fail(413,"payload too large");
  if(size+reserved>2*maxFile) fail(429,"busy");
  reserved+=size;
  try {
    const chunks=[];
    for await(const chunk of req) chunks.push(chunk);
    if(closing) fail(503,"stopping");
    let box=boxes.get(key);
    if(op==="abort"){
      if(box?.active?.id===args.id){
        box.active.cancelled=true;
        await remove(box);
      } else if(box?.pending.has(args.id)) box.pending.get(args.id).cancelled=true;
      return true;
    }
    if(!box) {
      if(op==="list") return [];
      if(op!=="prepare") fail(409,"workspace expired");
      if(boxes.size>=limit) fail(429,"all isolated workers busy");
      box={key,name:"ardelva-job-"+randomUUID(),last:Date.now(),tail:Promise.resolve(),pending:new Map(),busy:0};
      boxes.set(key,box);
      box.started=start(box);
      try {await box.started;return true;}
      catch(e){await remove(box);throw e;}
    }
    if(box.closed||box.busy>=12) fail(429,"workspace busy");
    if(op==="run"&&box.pending.has(args.id)) fail(409,"duplicate run");
    const pending={};
    if(op==="run") box.pending.set(args.id,pending);
    box.busy++;
    const job=box.tail.then(()=>{
      if(pending.cancelled) fail(409,"cancelled");
      return execute(box,op,args,Buffer.concat(chunks));
    });
    box.tail=job.catch(()=>{});
    try {
      const result=await job;
      if(box.removing) await box.removing;
      return result;
    }
    finally {
      if(op==="run") box.pending.delete(args.id);
      box.last=Date.now();box.busy--;
    }
  } finally {reserved-=size;}
}
const server=createServer(async(req,res)=>{
  try {
    const data=await handle(req);
    res.end(Buffer.isBuffer(data)?data:JSON.stringify(data));
  } catch(e) {
    res.writeHead(e.status||500).end(e.status?e.message:"sandbox unavailable");
  }
});
const gc=setInterval(()=>{
  for(const b of boxes.values()) if(b.closed||(!b.busy&&Date.now()-b.last>idle))
    remove(b).catch(()=>console.error("Retrying expired worker cleanup"));
},10000);
if(resident) await resident.init(collect);
else if(ownerLabel){
  // One broker per Compose project. Never remove another project's workers.
  const stale=await cli(["ps","-aq","--no-trunc","--filter","label=ardelva.worker=1","--filter","label="+ownerLabel]);
  if(stale.code!==0)throw Error("Worker inventory failed");
  for(const id of stale.out.data.toString().trim().split(/\s+/).filter(Boolean)){
    if(!/^[a-f0-9]{64}$/.test(id))throw Error("Invalid worker ID");
    const r=await cli(["rm","-f",id]);
    if(r.code!==0 && !r.err.data.toString().includes("No such container"))throw Error("Worker cleanup failed");
  }
}
try {unlinkSync(socket);} catch(e){if(e.code!=="ENOENT") throw e;}
server.listen(socket,()=>{
  if(resident) chownSync(socket,0,1000);
  chmodSync(socket,resident?0o660:0o666); // shared only with the app via a private volume
  console.log("Sandbox broker ready");
});
async function shutdown(){
  if(closing) return;
  closing=true;clearInterval(gc);
  server.close();
  await Promise.allSettled([...boxes.values()].map(remove));
}
process.on("SIGTERM",shutdown);
process.on("SIGINT",shutdown);
