// Real Docker workers; run only on the VPS release lane.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import { sandboxBinding } from "../sandbox/client.mjs";
import { verifyNodeSandbox } from "../../../test/selfhost-e2e.mjs";

const dir=mkdtempSync(join(tmpdir(),"ardelva-broker-"));
const resident=process.env.TEST_RESIDENT_SOCKET;
const socket=resident||join(dir,"sandbox.sock");
const broker=resident?null:spawn(process.execPath,["runtime/node/sandbox/broker.mjs"],{
  stdio:["ignore","pipe","inherit"],env:{...process.env,SANDBOX_SOCKET:socket}
});
const stopped=broker&&once(broker,"exit");
try {
  if(broker) await once(broker.stdout,"data",{signal:AbortSignal.timeout(10000)});
  const binding=sandboxBinding(socket);
  const a=binding.getByName("py:alice:alpha"), b=binding.getByName("py:alice:beta");
  assert.deepEqual(await Promise.all([a.prepare(),b.prepare()]),[true,true]);
  assert.equal(await a.prepare(),false);
  const path="/workspace/input/数据/data.bin";
  const data=Buffer.alloc(2*1024*1024,123);
  await a.writeFile(path,data);
  assert.deepEqual(Buffer.from(await a.readFile(path)),data);
  assert.deepEqual(await b.listFiles("/workspace/input"),[]);
  await assert.rejects(a.readFile("/workspace/../etc/hosts"),/400/);
  const result=await a.runPython("one",`
from pathlib import Path
import os, sys, subprocess
assert os.getuid()!=0 and not Path("/var/run/docker.sock").exists()
assert not Path("/config/ardelva.env").exists() and not Path("/data/node-v1").exists()
assert not os.getenv("MASTER_KEY") and not os.getenv("AUTH_TOKENS")
assert os.statvfs("/").f_flag & os.ST_RDONLY
assert os.listdir("/sys/class/net")==["lo"]
if ${process.env.VERIFY_SANDBOX_LIMITS==="1"?"True":"False"}:
    cg=Path("/sys/fs/cgroup")
    assert int((cg/"memory.max").read_text())==1536*1024*1024
    quota,period=map(int,(cg/"cpu.max").read_text().split())
    assert quota==period and period>0
    assert int((cg/"pids.max").read_text())==160
p=Path("input/数据/data.bin")
Path("output/out").write_bytes(p.read_bytes()[:20])
Path("output/link").symlink_to("/etc/hosts")
subprocess.run(["ffmpeg","-loglevel","error","-f","lavfi","-i","sine=duration=0.2","output/test.wav"],check=True)
print("a"*100000)
print("b"*25000+"tail",file=sys.stderr)
`,60);
  assert.equal(result.exitCode,0,result.stderr.slice(-500));
  assert.equal(result.stdoutBytes,100001);
  assert.equal(result.stdout.length,65536);
  assert.equal(result.stderr.length,16384);
  assert.match(result.stderr,/tail\n$/);
  assert.deepEqual((await a.listFiles("/workspace/output")).map(f=>f.path).sort(),["out","test.wav"]);
  await assert.rejects(a.readFile("/workspace/output/link"),/422/);
  const repeat=await a.runPython("two","print(len(open('output/out','rb').read()))",15);
  assert.equal(repeat.stdout,"20\n");
  console.log("Sandbox isolation, streaming, FFmpeg, reuse and output limits passed");
  if(resident){
    const other=binding.getByName("py:bob:alpha");
    await other.prepare();
    const first=await a.runPython("private",`
import os, subprocess, sys
from pathlib import Path
Path("private").write_text("alice-only")
os.chmod("private",0o644)
p=subprocess.Popen([sys.executable,"-c","import time;time.sleep(60)"],start_new_session=True)
print(os.getuid(),p.pid)
`,10);
    assert.equal(first.exitCode,0,first.stderr);
    const [uid,pid]=first.stdout.trim().split(" ").map(Number);
    assert.ok(uid>=20000 && pid>1);
    const next=await other.runPython("private",`
import os,socket,tempfile
from pathlib import Path
assert os.getuid() != ${uid} and not os.getgroups()
assert not Path("/proc/${pid}").exists()
assert "CapEff:\t0000000000000000" in Path("/proc/self/status").read_text()
assert not Path("private").exists()
for name in ["/pool/vault/${uid}/files/private", "/proc/1/environ", "/ipc/sandbox.sock"]:
    try: Path(name).read_bytes()
    except PermissionError: pass
    else: raise AssertionError(name)
try: socket.socket(socket.AF_UNIX).connect("/ipc/sandbox.sock")
except PermissionError: pass
else: raise AssertionError("broker socket accessible")
assert tempfile.gettempdir()=="/pool/current/tmp"
assert not os.access("/tmp",os.W_OK) and not os.access("/dev/shm",os.W_OK)
Path("private").write_text("bob-only")
`,10);
    assert.equal(next.exitCode,0,next.stderr);
    assert.equal(Buffer.from(await a.readFile("/workspace/private")).toString(),"alice-only");
    assert.equal(Buffer.from(await other.readFile("/workspace/private")).toString(),"bob-only");
    const jobs=await Promise.all([a,other].map(box=>box.runPython("same","print(open('private').read())",10)));
    assert.deepEqual(jobs.map(r=>r.stdout.trim()),["alice-only","bob-only"]);
    console.log("Cross-user UIDs, hidden files, IPC, detached descendant cleanup and concurrent submissions passed");
  }
  const timeout=await b.runPython("timeout","import time;time.sleep(80)",1);
  assert.ok(timeout.timedOut && timeout.exitCode===124);
  const task=a.runPython("cancel","import time;time.sleep(80)",60);
  await sleep(700);
  await a.abort("cancel");
  assert.equal((await task).exitCode,137);
  console.log("Timeout and cancellation passed");
  await verifyNodeSandbox(socket);
  console.log("Sandbox business APIs passed");
} finally {
  broker?.kill("SIGTERM");
  await stopped;
  rmSync(dir,{force:true,recursive:true});
}
