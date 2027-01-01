import { request } from "node:http";
import { createHash } from "node:crypto";

// Only the local socket can reach the broker. No Docker endpoint is exposed
// to the application. Keep the existing Cloudflare SandboxHandle interface.
export function sandboxBinding(socketPath) {
  return {getByName(name) {
    const key = createHash("sha256").update(name).digest("hex");
    async function call(op, args={}, data=Buffer.alloc(0)) {
      const payload = typeof data==="string" ? Buffer.from(data) : data;
      const res = await new Promise((resolve,reject)=>{
        const req = request({socketPath,method:"POST",path:"/"+key+"/"+op,
          signal:AbortSignal.timeout(((args.timeout||60)+60)*1000),
          headers:{"content-length":payload.byteLength,"x-args":Buffer.from(JSON.stringify(args)).toString("base64")}},resolve);
        req.on("error",reject);
        req.end(payload);
      });
      const chunks=[];
      for await(const chunk of res) chunks.push(chunk);
      const raw=Buffer.concat(chunks);
      if(res.statusCode!==200) throw Error("沙盒请求失败 "+op+" "+res.statusCode+" "+raw.toString().slice(0,160));
      return op==="read" ? new Uint8Array(raw.buffer,raw.byteOffset,raw.length) : JSON.parse(raw.toString());
    }
    return {
      prepare:()=>call("prepare"),
      listFiles:path=>call("list",{path}),
      readFile:path=>call("read",{path}),
      writeFile:async(path,data)=>{await call("write",{path},data);},
      runPython:(id,code,timeout)=>call("run",{id,timeout},code),
      abort:async id=>{await call("abort",{id});}
    };
  }};
}
