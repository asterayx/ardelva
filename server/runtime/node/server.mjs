import { createServerAdmin } from "../../src/serverAdmin.ts";
import { defaultControl } from "../../src/defaultControl.ts";
import { createTelemetry } from "./telemetry.mjs";
import { applyInferenceGateway } from "./options.mjs";
import { serverDefaults } from "../../src/serverDefaults.ts";
import http from "node:http";
import { Worker } from "node:worker_threads";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { openAsBlob, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { parseEnv } from "node:util";
import { WebSocketServer } from "ws";
import { checkEnv } from "../../selfhost/env-check.mjs";
import { buildForwardHeaders } from "../../selfhost/proxy-headers.mjs";
import { maxRequestBytes } from "../../src/limits.ts";
import gateway, { SHARE_HTML_CSP } from "../../src/gateway.ts";
import { UserAgent } from "../../src/agent.ts";
import { Org } from "../../src/org/org.ts";
import { Directory } from "../../src/org/directory.ts";
import { OrgHub } from "../../src/im/hub.ts";
import { ImRoom } from "../../src/im/room.ts";
import { analyticsBinding } from "../../selfhost/analytics/binding.mjs";
import { knowledgeQueue } from "./knowledge-queue.mjs";
import { createHost } from "./host.mjs";
import { accepted, forward } from "./objects.mjs";
import { installNetwork } from "./network.mjs";
import { sandboxBinding } from "./sandbox/client.mjs";

process.umask(0o077);
const data = resolve(process.env.DATA_DIR || "./data");
const config = parseEnv(readFileSync(process.env.ENV_FILE || join(data,"ardelva.env"),"utf8"));
applyInferenceGateway(config);
const telemetry = createTelemetry(config);
const env = {
  DEFAULT_SEARCH_MCP:"off", PERSONAL_STORAGE:"sync", ORG_CREATE:config.DEFAULT_ORG?"off":"allowlist", ORG_CREATORS:"owner",
  ORG_SERVICE_MODE:"separate", ALLOW_PUBLIC_LINKS:"0",
  ...config,
  SELFHOSTED:"1"
};
const plan = serverDefaults(env);
if (plan) env.DEFAULT_SEARCH_MCP = plan.free ? "on" : "off";
for (const note of checkEnv(env)) console.warn(note);
for (const key of ["ANALYTICS","SANDBOX","SHARDS","SELFHOST_DNS_GUARD"]) delete env[key];
if (process.env.SANDBOX_SOCKET) env.SANDBOX = sandboxBinding(process.env.SANDBOX_SOCKET);
const origin = new URL(env.PUBLIC_URL);
installNetwork(env);
const client = resolve(process.env.WEB_DIR || join(import.meta.dirname,"client"));
const mime = {
  ".html":"text/html; charset=utf-8",".js":"text/javascript",".mjs":"text/javascript",
  ".css":"text/css",".json":"application/json",".svg":"image/svg+xml",".ico":"image/x-icon",
  ".png":"image/png",".webp":"image/webp",".jpg":"image/jpeg",".wasm":"application/wasm",
  ".woff2":"font/woff2",".woff":"font/woff",".ttf":"font/ttf",".webmanifest":"application/manifest+json",
  ".txt":"text/plain",".pdf":"application/pdf",".mp3":"audio/mpeg"
};
function cleanPath(url) {
  let path = url.pathname;
  for (let i=0;i<3;i++) {
    if (i && !/%[a-f0-9]{2}/i.test(path)) break;
    const decoded=decodeURIComponent(path);
    if(decoded===path)break;
    path=decoded;
  }
  if (path.includes("\\") || path.includes("\0") || /(^|\/)\.{1,2}(\/|$)/.test(path)) throw Error("Bad path");
  return path.replace(/\/{2,}/g,"/");
}
env.ASSETS = {async fetch(req) {
  if (!["GET","HEAD"].includes(req.method)) return new Response(null,{status:405});
  let path = resolve(client,"."+cleanPath(new URL(req.url)));
  if (!path.startsWith(client+sep) || !statSync(path,{throwIfNoEntry:false})?.isFile())
    path = join(client,"index.html");
  const blob = await openAsBlob(path);
  return new Response(req.method==="HEAD"?null:blob,{headers:{
    "content-type":mime[extname(path)] || "application/octet-stream",
    "content-security-policy":SHARE_HTML_CSP,
    "permissions-policy":"geolocation=(self), microphone=(self), camera=(self)",
    "content-length":String(blob.size),"cache-control":path.startsWith(join(client,"assets")+sep)
      ?"public,max-age=31536000,immutable":"no-cache"
  }});
}};
const host = createHost(data,env,{USER:UserAgent,ORG:Org,DIRECTORY:Directory,ORG_HUB:OrgHub,IM_ROOM:ImRoom});
// Use the authenticated Org path even in installations without a tools container.
// A trusted query worker reads the application volume. User Python never sees it.
const analytics = env.ANALYTICAL_TABLES === "on"
  ? analyticsBinding(join(data,"node-v1"), { script: join(import.meta.dirname,"analytics","worker.py") })
  : undefined;
if (analytics) env.ANALYTICS = { fetch: (url,init) => analytics(new Request(url,init)) };
// Keep aggregate scans off the request thread and out of the index poll.
delete env.KNOWLEDGE_USAGE;
if (analytics) {
  const reports=new Map();
  env.KNOWLEDGE_USAGE=(org,space,shared)=>{
    const key=JSON.stringify([org,space,shared]);
    if (reports.has(key)) return reports.get(key);
    const pending=new Promise((resolve,reject)=>{
      const worker=new Worker(new URL("./knowledge-usage.mjs",import.meta.url),{
        workerData:{data,org,space,shared},env:{},resourceLimits:{maxOldGenerationSizeMb:64},
      });
      const timer=setTimeout(()=>void worker.terminate(),30000);
      worker.once("message",resolve);
      worker.once("error",reject);
      worker.once("exit",()=>{clearTimeout(timer);reject(Error("Usage unavailable"));});
    });
    reports.set(key,pending);
    pending.then(()=>setTimeout(()=>reports.delete(key),60000).unref(),()=>reports.delete(key));
    return pending;
  };
}
delete env.DEFAULT_CONTROL;
delete env.SERVER_ADMIN;
delete env.SSO_DOCUMENT;
delete env.SSO_POST;
if (plan && env.AUTH_TOKENS && env.SERVER_DEFAULT_ADMINS && env.DEMO_SSO!=="on")
  env.SERVER_ADMIN = await createServerAdmin(env,host.defaults);
if (plan) env.DEFAULT_CONTROL = await defaultControl(env,host.defaults);
const ws = new WebSocketServer({noServer:true,maxPayload:8*1024*1024});
const admitQuestion=knowledgeQueue();
async function route(req,signal) {
  let url,path;
  try {
    if (!req.url.startsWith("/")) throw Error("Invalid target");
    url = new URL(origin.origin+req.url);
    path = cleanPath(url);
  } catch { return new Response(null,{status:400}); }
  if (/^\/(?:internal|cdn-cgi)(?:\/|$)/i.test(path) || Object.keys(req.headers).some(k=>k.startsWith("mf-")))
    return new Response(null,{status:404});
  if(req.method==="POST" && /^\/api\/o\/[^/]+\/spaces\/[^/]+\/knowledge\/[^/]+\/?$/.test(path)){
    if(!await admitQuestion(signal))return Response.json({error:"知识问答繁忙，请稍后重试"},{status:503,headers:{"Retry-After":"1"}});
    signal.throwIfAborted();
  }
  const headers = buildForwardHeaders(req,origin.host,env);
  for (const k of Object.keys(headers)) {
    if (/^x-(?:user-|session-|demo-|ardelva-session-)/i.test(k)) delete headers[k];
  }
  const limit = maxRequestBytes(env);
  const rejectLarge = () => Response.json({error:"上传的内容太大"},{status:413});
  if (Number(headers["content-length"]) > limit) return rejectLarge();
  let bytes = 0;
  let body = null;
  if (!["GET","HEAD"].includes(req.method)) {
    body = Readable.toWeb(req);
    // Chunked requests do not declare their size. Bound consumption even
    // when a handler catches a parsing error and supplies its own response.
    if (!headers["content-length"]) body = body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > limit) throw Error("Payload too large");
        controller.enqueue(chunk);
      }
    }));
  }
  const request = forward(url,{method:req.method,headers,body,signal});
  if (path==="/telemetry" || path.startsWith("/telemetry/"))
    return telemetry(request,env,gateway);
  if (!/^\/(?:api|auth|l|b)(\/|$)|^\/\.well-known\/caldav$/.test(url.pathname))
    return env.ASSETS.fetch(request);
  try {
    const response = await gateway.fetch(request,env);
    return bytes > limit ? rejectLarge() : response;
  } catch (err) {
    if (bytes > limit) return rejectLarge();
    throw err;
  }
}
// The manager's authorization probe must go through the same authenticated
// gateway as the web request. Never relax the Node outbound network guard.
const managerModule = analytics ? await import(new URL("./knowledge/manager.mjs", import.meta.url)) : null;
let manage;
const activeRequests=new Set();
const server = http.createServer(async(req,res)=>{
  const managerPath = managerModule && /^\/api\/o\/(o-[a-z0-9]{20})\/knowledge\/manager$/.exec(req.url);
  if (managerPath && !Object.keys(req.headers).some(k => k.startsWith("mf-"))) {
    manage ??= managerModule.knowledgeManager(data, "http://127.0.0.1:" + server.address().port, {
      state: "node-v1", official: true,
      repository: process.env.KNOWLEDGE_RELEASE_REPO || "asterayx/ardelva-knowledge",
      authorize: (url, options) => gateway.fetch(new Request(origin.origin + new URL(url).pathname, options), env),
    });
    return manage(req, res, managerPath[1]);
  }
  const abort = new AbortController();
  activeRequests.add(abort);
  res.once("close",()=>{activeRequests.delete(abort);if (!res.writableFinished) abort.abort();});
  try {
    const result = await route(req,abort.signal);
    res.statusCode=result.status;
    for (const [name,value] of result.headers) if(name!=="set-cookie") res.setHeader(name,value);
    const cookies=result.headers.getSetCookie();
    if (cookies.length) res.setHeader("set-cookie",cookies);
    res.setHeader("x-content-type-options","nosniff");
    if(!res.hasHeader("referrer-policy")) res.setHeader("referrer-policy","no-referrer");
    if(!req.url.startsWith("/api/preview") && !res.hasHeader("content-security-policy"))
      res.setHeader("content-security-policy","frame-ancestors 'none'; object-src 'none'; base-uri 'self'");
    if(result.body && req.method!=="HEAD") await pipeline(Readable.fromWeb(result.body),res);
    else res.end();
  } catch (err) {
    if (!abort.signal.aborted) console.error("HTTP handler failed",err.name,err.code ?? "");
    if (!res.headersSent) res.writeHead(500).end();
    else res.destroy();
  }
});
server.requestTimeout=3600000;
server.on("upgrade",async(req,socket,head)=>{
  socket.on("error",()=>socket.destroy());
  let endpoint;
  try {
    if(req.method!=="GET" || req.headers.upgrade?.toLowerCase()!=="websocket" ||
       (req.headers.origin && req.headers.origin!==origin.origin))
      return socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    const result = await route(req);
    endpoint=accepted(result);
    if (!endpoint) return socket.end("HTTP/1.1 "+(result.status>=400?result.status:400)+" Rejected\r\nConnection: close\r\n\r\n");
    if (socket.destroyed) return endpoint.finish();
    socket.once("close",()=>endpoint.finish());
    ws.handleUpgrade(req,socket,head,wire=>endpoint.attach(wire));
  } catch { endpoint?.finish();socket.destroy(); }
});
server.listen(Number(process.env.PORT || 8787),process.env.HOST || "127.0.0.1",()=>{
  console.log("Ardelva Node ready",server.address().port);
});
let closing=false;
async function shutdown() {
  if (closing) return;
  closing=true;
  analytics?.stop();
  setTimeout(()=>process.exit(1),25000).unref();
  for(const socket of ws.clients) socket.close(1001,"Shutting down");
  const drained=new Promise(done=>server.close(done));
  server.closeIdleConnections();
  // Give short writes time to complete. Interrupt long-lived responses
  // before the hard stop so host.close can checkpoint the databases.
  const drain=setTimeout(()=>{
    for(const request of activeRequests)request.abort();
    server.closeAllConnections();
    for(const socket of ws.clients)socket.terminate();
  },5000).unref();
  await drained;
  clearTimeout(drain);
  await host.close();
  process.exit(0);
}
for(const sig of ["SIGTERM","SIGINT"]) process.on(sig,shutdown);
