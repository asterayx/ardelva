// Node's catalog is shared by all accounts. The web editor never receives a
// credential, including when loading an unsaved environment default.
import { SecretBox } from "./secure";
import { keyNames, roles, serverDefaults, type Role } from "./serverDefaults";
import { probeDefault } from "./probeDefaults";
import type { Env } from "./types";

type Item = Record<string,unknown> | null;
type Entry = {role:Role; config:Item; key:string; version:string};
type Catalog = {
  read(role:Role|"sso"):string|undefined;
  write(role:Role|"sso",value:string):void;
  publish():void;
};
const json = (data:unknown,status=200)=>Response.json(data,{status,headers:{"cache-control":"no-store"}});
const invalid = ()=>json({error:"请检查服务类型、地址、模型和密钥。"},400);
const conflict = ()=>json({error:"配置已变化，请核对后重试"},409);
const destination = (cfg:Item)=>JSON.stringify([cfg?.kind,cfg?.format,cfg?.baseURL]);
const takesKey = (cfg:Item)=>!!cfg && !["free","localExtract","appleTTS"].includes(String(cfg.kind));

export async function defaultControl(env:Env,catalog:Catalog):Promise<NonNullable<Env["DEFAULT_CONTROL"]>> {
  const box=new SecretBox(env.MASTER_KEY,{domain:"deployment-defaults",strict:true});
  const configs=JSON.parse(env.SERVER_DEFAULTS!);
  const current=new Map<Role,Entry>();
  const install=(entry:Entry)=>{
    current.set(entry.role,entry);
    configs[entry.role]=entry.config;
    env[keyNames[entry.role]]=entry.key;
    env.SERVER_DEFAULTS=JSON.stringify(configs);
    env.DEFAULT_SEARCH_MCP=configs.search?.kind==="free" ? "on" : "off";
  };
  for (const role of roles) {
    const stored=catalog.read(role);
    if (stored) {
      const value=stored.startsWith("g:v2:") && await box.open(stored);
      if (!value) throw Error("Cannot decrypt deployment default: "+role);
      const entry=JSON.parse(value);
      if (entry.role!==role) throw Error("Deployment default role mismatch");
      install(entry);
    } else {
      const config=configs[role]??null;
      current.set(role,{role,config,version:crypto.randomUUID(),key:takesKey(config) ? env[keyNames[role]]?.trim()??"" : ""});
    }
  }
  serverDefaults(env);
  return async (req,path)=>{
    const [role,action,...rest]=path.split("/") as [Role,string,...string[]];
    if (!roles.includes(role) || rest.length) return json({error:"未配置服务"},404);
    const old=current.get(role)!;
    const view=({config,version,key}:Entry)=>json({config,version,hasKey:!!key});
    if (req.method==="GET" && !action) return view(old);
    if (req.method!=="POST" || !["test","save"].includes(action)) return json({error:"无权限"},403);
    if (!req.headers.get("content-type")?.startsWith("application/json")) return invalid();
    const audio=role==="speech" && action==="test";
    const limit=audio ? 7100000 : 32768;
    if (Number(req.headers.get("content-length"))>limit) return invalid();
    const raw=await req.text();
    if (raw.length>limit) return invalid();
    const body=JSON.parse(raw);
    if (!body || !Object.hasOwn(body,"config")) return invalid();
    if (body.version!==old.version || old!==current.get(role)) return conflict();
    const config:Item=body.config;
    if (JSON.stringify(config).length>16384) return invalid();
    if (body.key!=null && (typeof body.key!=="string" || body.key.length>8192 || /[\r\n]/.test(body.key))) return invalid();
    // Never forward a saved key to a changed URL or different API protocol.
    const key=takesKey(config) ? body.key?.trim() ?? (destination(old.config)===destination(config) ? old.key : "") : "";
    let plan;
    try {
      plan=serverDefaults({SERVER_DEFAULTS:JSON.stringify({[role]:config}),[keyNames[role]]:key})!;
    } catch { return invalid(); }
    if (action==="test") {
      if (!config) return invalid();
      if (!audio) return probeDefault(plan,role,req);
      if (typeof body.audio!=="string" || !/^audio\/[\w.+-]+$/.test(body.mime)) return invalid();
      let bytes;
      try { bytes=Uint8Array.from(atob(body.audio),c=>c.charCodeAt(0)); } catch { return invalid(); }
      if (!bytes.length || bytes.length>5*1024*1024) return invalid();
      return probeDefault(plan,role,new Request(req.url,{method:"POST",headers:{"content-type":body.mime},body:bytes,signal:req.signal}));
    }
    const next={role,config,key,version:crypto.randomUUID()};
    const sealed=await box.seal(JSON.stringify(next));
    // No await between the compare, durable commit, and publication. Other
    // categories may have changed while we were encrypting this entry.
    if (old!==current.get(role)) return conflict();
    catalog.write(role,sealed);
    install(next);
    catalog.publish();
    return view(next);
  };
}

// The installer pins the trusted issuer. Only a deployment administrator
// signed in with an installation token may register the client credentials.
// An explicit environment OIDC configuration always takes precedence.
export async function configureSSO(env:Env,catalog:Catalog) {
  const issuer=env.SERVER_OIDC_ISSUER?.replace(/\/+$/,"");
  if (!issuer || env.OIDC_ISSUER || !env.AUTH_TOKENS) return;
  const url=new URL(issuer);
  if ((url.protocol!=="https:" && !(url.protocol==="http:" && url.hostname==="127.0.0.1")) ||
      url.username || url.password || url.search || url.hash) throw Error("Invalid SERVER_OIDC_ISSUER");
  const box=new SecretBox(env.MASTER_KEY,{domain:"deployment-sso",strict:true});
  const install=(entry:{issuer:string;client:string;secret:string})=>{
    if (entry.issuer!==issuer || !entry.client || !entry.secret) throw Error("Check saved SSO issuer");
    env.OIDC_ISSUER=issuer;
    env.OIDC_CLIENT_ID=entry.client;
    env.OIDC_CLIENT_SECRET=entry.secret;
  };
  const stored=catalog.read("sso");
  if (stored) {
    const value=stored.startsWith("g:v2:") && await box.open(stored);
    if (!value) throw Error("Cannot decrypt SSO credentials");
    install(JSON.parse(value));
  }
  env.SSO_CONTROL=async req=>{
    if (!req.headers.get("content-type")?.startsWith("application/json")) return invalid();
    const body=await req.json<{client?:string; secret?:string}>();
    if (typeof body?.client!=="string" || !body.client.trim() || body.client.length>512 ||
        typeof body.secret!=="string" || !body.secret.trim() || body.secret.length>4096) return invalid();
    const entry={issuer,client:body.client.trim(),secret:body.secret.trim()};
    // Check discovery without sending the client secret. Only a complete
    // interactive callback can prove the credentials and redirect are valid.
    try {
      const response=await fetch(issuer+"/.well-known/openid-configuration",{redirect:"error",signal:AbortSignal.timeout(10000)});
      const doc=await response.json<{issuer:string;authorization_endpoint:string;token_endpoint:string;jwks_uri:string}>();
      if (!response.ok || doc.issuer!==issuer || ![doc.authorization_endpoint,doc.token_endpoint,doc.jwks_uri]
          .every(endpoint=>new URL(endpoint).protocol===url.protocol)) throw Error();
    } catch { return json({error:"无法验证身份提供方"},502); }
    const sealed=await box.seal(JSON.stringify(entry));
    catalog.write("sso",sealed);
    install(entry);
    return json({ok:true});
  };
}
