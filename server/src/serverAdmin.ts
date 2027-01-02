import type { Env } from "./types";
import { SecretBox } from "./secure";
import { exchangeCode, randomToken, sha256, userIdFor, type Discovery } from "./oidc";
import { assertPublicURL } from "./netguard";
import { createApnsJwt } from "./push";

type User = {id:string; name?:string; email?:string};
type Catalog = {
  read(key:string):string|undefined;
  write(key:string,value:string):void;
  status():{node:string;seconds:number;active:number};
  users(name?:string):User[];
  disconnect(name:string):void;
};
type Login = {
  issuer:string; client:string; secret:string; provider:string; label:string;
  domains:string; register:boolean; document?:Discovery; post?:boolean;
};
type Google = {client:string; secret:string};
type Apns = {keyId:string; teamId:string; topic:string; voipTopic:string; key:string};
type Settings = {
  version:string; revision:string; legacyIssuer?:string; login?:Login; enabled:boolean; google?:Google; apns?:Apns;
  tokens:{id:string;name:string;digest:string}[]; blocked:string[]; tokensEnabled:boolean;
};
type Draft = {owner:string; version:string; login:Login; binding:string; nonce:string; verifier:string;
  expires:number; status:"pending"|"checking"|"verified"|"failed"};
const reply=(body:unknown,status=200,headers:Record<string,string>={})=>Response.json(body,{status,headers:{"cache-control":"no-store",...headers}});
const bad=()=>reply({error:"请检查服务器配置。"},400);
const stale=()=>reply({error:"配置已变化，请核对后重试"},409);
const clean=(v:unknown,n=512)=>typeof v==="string" && v.length<=n && !/[\r\n]/.test(v) ? v.trim() : "";
const providers=["Logto","Google","Microsoft Entra ID","Authentik","Keycloak","OIDC"];
const strip=(v:string)=>v.replace(/\/+$/,"");
const callbackResult=(ok:boolean)=>new Response(ok?"验证成功。请关闭此页并返回服务器管理，确认启用。":"验证失败或已过期。请返回服务器管理重新测试。",{
  status:ok?200:400,headers:{"content-type":"text/plain; charset=utf-8","cache-control":"no-store","referrer-policy":"no-referrer"}
});

export type ServerAdmin=Awaited<ReturnType<typeof createServerAdmin>>;

export async function createServerAdmin(env:Env,db:Catalog) {
  const box=new SecretBox(env.MASTER_KEY,{domain:"server-management",strict:true});
  const admins=(env.SERVER_DEFAULT_ADMINS??"").split(",").map(x=>x.trim()).filter(Boolean);
  const fixed:string[]=Object.values(JSON.parse(env.AUTH_TOKENS!));
  const defaultDomains=env.ALLOWED_EMAIL_DOMAINS||"";
  const originalDigests=JSON.parse(env.AUTH_TOKEN_DIGESTS||"{}");
  const origin=new URL(env.PUBLIC_URL!).origin;
  const callback=origin+"/auth/callback";
  const testing=origin.startsWith("http://127.0.0.1:");
  const drafts=new Map<string,Draft>();
  // Values from the environment file stay in effect until the same group is saved here.
  const fileGoogle={client:env.GOOGLE_CLIENT_ID,secret:env.GOOGLE_CLIENT_SECRET};
  const fileApns={keyId:env.APNS_KEY_ID,teamId:env.APNS_TEAM_ID,topic:env.APNS_TOPIC,voipTopic:env.APNS_VOIP_TOPIC,key:env.APNS_KEY};
  const stored=db.read("admin");
  let settings:Settings;
  if (stored) {
    if (!stored.startsWith("g:v2:")) throw Error("Invalid server settings");
    settings=JSON.parse(await box.open(stored));
  } else {
    // Preserve the existing issuer's subject mapping only for that issuer.
    let old=env.OIDC_ISSUER ? {issuer:env.OIDC_ISSUER,client:env.OIDC_CLIENT_ID!,secret:env.OIDC_CLIENT_SECRET!}:undefined;
    const saved=db.read("sso");
    if (!old && saved && env.SERVER_OIDC_ISSUER) {
      if (!saved.startsWith("g:v2:")) throw Error("Invalid SSO settings");
      old=JSON.parse(await new SecretBox(env.MASTER_KEY,{domain:"deployment-sso",strict:true}).open(saved));
      if (old?.issuer!==strip(env.SERVER_OIDC_ISSUER)) throw Error("SSO issuer mismatch");
    }
    settings={version:randomToken(),revision:randomToken(),tokens:[],blocked:[],tokensEnabled:true,
      enabled:!!old,legacyIssuer:old && strip(old.issuer),
      login:old && {...old,provider:"OIDC",label:"SSO",domains:env.ALLOWED_EMAIL_DOMAINS||"",register:true}};
  }
  function apply(s:Settings) {
    settings=s;
    const active=s.enabled?s.login:undefined;
    env.OIDC_ISSUER=active?.issuer;
    env.OIDC_CLIENT_ID=active?.client;
    env.OIDC_CLIENT_SECRET=active?.secret;
    env.SSO_DOCUMENT=active?.document;
    env.SSO_POST=active?.post;
    env.ALLOWED_EMAIL_DOMAINS=active?.domains;
    const google=s.google??fileGoogle, apns=s.apns??fileApns;
    env.GOOGLE_CLIENT_ID=google.client;
    env.GOOGLE_CLIENT_SECRET=google.secret;
    env.APNS_KEY_ID=apns.keyId;
    env.APNS_TEAM_ID=apns.teamId;
    env.APNS_TOPIC=apns.topic;
    env.APNS_VOIP_TOPIC=apns.voipTopic||undefined;
    env.APNS_KEY=apns.key;
    env.AUTH_TOKEN_DIGESTS=JSON.stringify({...originalDigests,...Object.fromEntries(s.tokens.filter(t=>t.digest).map(t=>[t.digest,t.id]))});
  }
  apply(settings);
  function endpoint(raw:string) {
    const u=assertPublicURL(raw);
    if ((u.protocol!=="https:" && !(testing && u.hostname==="127.0.0.1")) || u.username || u.password || u.hash)
      throw Error("Invalid OIDC endpoint");
    return u;
  }
  async function discovery(issuer:string) {
    const u=endpoint(issuer);
    if (u.search) throw Error("Invalid issuer");
    const res=await fetch(issuer+"/.well-known/openid-configuration",{redirect:"manual",signal:AbortSignal.timeout(10000)});
    if (!res.ok) throw Error("OIDC discovery failed");
    const d=await res.json<Discovery & {token_endpoint_auth_methods_supported?:string[]}>();
    if ([d.issuer,d.authorization_endpoint,d.token_endpoint,d.jwks_uri].some(v=>!v || typeof v!=="string" || v.length>4096) || strip(d.issuer)!==issuer) throw Error("Issuer mismatch");
    for (const value of [d.authorization_endpoint,d.token_endpoint,d.jwks_uri]) endpoint(value);
    const document:Discovery={issuer:d.issuer,authorization_endpoint:d.authorization_endpoint,token_endpoint:d.token_endpoint,jwks_uri:d.jwks_uri};
    const methods=d.token_endpoint_auth_methods_supported;
    return {document,post:!!methods && !methods.includes("client_secret_basic") && methods.includes("client_secret_post")};
  }
  function clearExpired() {
    for (const [id,d] of drafts) if (Date.now()>=d.expires || d.version!==settings.version) drafts.delete(id);
  }
  function view() {
    const {login,version,enabled,tokensEnabled,blocked,tokens}=settings;
    const {secret,document,post,...provider}=login??{} as Partial<Login>;
    const users=new Map(db.users().map(u=>[u.id,u]));
    for (const id of fixed) if (!users.has(id)) users.set(id,{id});
    for (const token of tokens) users.set(token.id,{id:token.id,name:token.name});
    const source=(saved:unknown,ready:boolean)=>saved?"web":ready?"file":"";
    return {version,enabled,tokensEnabled,callback,hasKey:!!secret,
      google:{source:source(settings.google,!!(fileGoogle.client&&fileGoogle.secret)),client:env.GOOGLE_CLIENT_ID||"",callback:origin+"/auth/google/callback"},
      apns:{source:source(settings.apns,!!(fileApns.key&&fileApns.keyId&&fileApns.teamId&&fileApns.topic)),
        keyId:env.APNS_KEY_ID||"",teamId:env.APNS_TEAM_ID||"",topic:env.APNS_TOPIC||"",voipTopic:env.APNS_VOIP_TOPIC||""},
      provider:login?provider:{provider:env.SERVER_OIDC_ISSUER?"Logto":"OIDC",issuer:env.SERVER_OIDC_ISSUER||"",label:"SSO",client:"",domains:defaultDomains,register:true},
      users:[...users.values()].map(u=>({...u,admin:admins.includes(u.id),blocked:blocked.includes(u.id),
        source:fixed.includes(u.id)?"fixed":tokens.some(t=>t.id===u.id)?"token":"sso",
        revoked:tokens.some(t=>t.id===u.id&&!t.digest)})),
      status:db.status()};
  }
  async function handle(req:Request,action:string,owner:string):Promise<Response> {
    if (!admins.includes(owner)) return reply({error:"无权限"},403);
    if (!action && req.method==="GET") return reply(view());
    if (req.method!=="POST" || !req.headers.get("content-type")?.startsWith("application/json")) return bad();
    const raw=await req.text();
    if (raw.length>16384) return bad();
    const b=JSON.parse(raw);
    const base=settings;
    if (b?.version!==base.version) return stale();
    clearExpired();
    const draft=drafts.get(b.id);
    if (action==="progress") return reply({status:draft?.owner===owner?draft.status:"expired"});
    if (action==="discover" || action==="test") {
      const issuer=strip(clean(b.issuer));
      let doc;
      try { doc=await discovery(issuer); }
      catch { return reply({error:"无法验证身份提供方"},400); }
      if (action==="discover") return reply({issuer:doc.document.issuer});
      const client=clean(b.client),provider=clean(b.provider),label=clean(b.label,60);
      const domains=clean(b.domains,1024).toLowerCase().split(",").map((v:string)=>v.trim().replace(/^@/,"")).filter(Boolean);
      if (typeof b.domains!=="string" || b.domains.length>1024 || (b.domains.trim() && !domains.length) ||
          domains.some((v:string)=>!/^([a-z0-9-]+\.)+[a-z0-9-]+$/.test(v)) ||
          !client || !providers.includes(provider) || !label || typeof b.register!=="boolean") return bad();
      const prior=base.login;
      const keep=prior && prior.issuer===issuer && prior.client===client && prior.provider===provider &&
        (!prior.document || prior.document.token_endpoint===doc.document.token_endpoint);
      const secret=clean(b.secret,4096) || (keep ? prior.secret : "");
      if (!secret || (b.secret && !clean(b.secret,4096))) return bad();
      const login={issuer,client,secret,provider,label,domains:domains.join(","),register:b.register,...doc};
      const id="verify."+randomToken(),binding=randomToken(),nonce=randomToken(),verifier=randomToken();
      const target=new URL(doc.document.authorization_endpoint);
      const params={client_id:client,response_type:"code",redirect_uri:callback,scope:"openid profile email",state:id,nonce,
        code_challenge:await sha256(verifier),code_challenge_method:"S256",prompt:"login"};
      for (const [k,v] of Object.entries(params)) target.searchParams.set(k,v);
      if (settings!==base) return stale();
      for (const [key,d] of drafts) if (d.owner===owner) drafts.delete(key);
      drafts.set(id,{owner,version:base.version,login,binding,nonce,verifier,expires:Date.now()+600000,status:"pending"});
      return reply({id,url:target.href},200,{"set-cookie":"ardelva_verify="+binding+"; Path=/auth/callback; HttpOnly; SameSite=Lax; Max-Age=600"+(testing?"":"; Secure")});
    }
    const next={...base,version:randomToken()};
    let token,disconnect:string[]=[];
    switch(action) {
      case "enable":
        if (!draft || draft.owner!==owner || draft.status!=="verified") return reply({error:"请先完成测试登录。"},409);
        next.login=draft.login;
        next.enabled=true;
        next.revision=randomToken();
        break;
      case "disable":
        if (!fixed.some(id=>admins.includes(id))) return bad();
        next.enabled=false;
        next.revision=randomToken();
        break;
      case "issue": {
        const name=clean(b.name,80);
        if (!name || !base.tokensEnabled) return bad();
        token=randomToken();
        next.tokens=[...base.tokens,{id:"member-"+crypto.randomUUID(),name,digest:await sha256(token)}];
        break;
      }
      case "revoke":
        if (!base.tokens.some(t=>t.id===b.id && t.digest)) return bad();
        next.tokens=base.tokens.map(t=>t.id===b.id?{...t,digest:""}:t);
        disconnect=[b.id];
        break;
      case "renew": {
        const account=base.tokens.find(t=>t.id===b.id && !t.digest);
        if (!base.tokensEnabled || !account || admins.includes(account.id)) return bad();
        token=randomToken();
        const digest=await sha256(token);
        next.tokens=base.tokens.map(t=>t===account?{...t,digest}:t);
        break;
      }
      case "tokens":
        if (typeof b.enabled!=="boolean") return bad();
        next.tokensEnabled=b.enabled;
        if (!b.enabled) disconnect=[...fixed,...base.tokens.map(t=>t.id)].filter(id=>!admins.includes(id));
        break;
      case "block":
        if (admins.includes(b.id) || typeof b.blocked!=="boolean" || !view().users.some(u=>u.id===b.id)) return bad();
        next.blocked=base.blocked.filter(id=>id!==b.id);
        if (b.blocked) { next.blocked.push(b.id); disconnect=[b.id]; }
        break;
      case "google": {
        if (b.remove===true) { if (!base.google) return bad(); delete next.google; break; }
        const client=clean(b.client);
        const secret=clean(b.secret,4096) || (base.google?.client===client ? base.google.secret : "");
        if (!client || !secret || (b.secret && !clean(b.secret,4096))) return bad();
        next.google={client,secret};
        break;
      }
      case "apns": {
        if (b.remove===true) { if (!base.apns) return bad(); delete next.apns; break; }
        const keyId=clean(b.keyId,20),teamId=clean(b.teamId,20),topic=clean(b.topic,255),voipTopic=clean(b.voipTopic,255);
        const pasted=typeof b.key==="string" && b.key.length<=8192 ? b.key.trim() : "";
        const key=pasted || base.apns?.key || "";
        const name=/^[A-Za-z0-9][A-Za-z0-9.-]*$/;
        if (![keyId,teamId].every(v=>/^[A-Z0-9]{10}$/.test(v)) || !name.test(topic) || (b.voipTopic && !name.test(voipTopic)) ||
            !key || (b.key && !pasted)) return bad();
        try { await createApnsJwt(key,keyId,teamId,true); }
        catch { return reply({error:"APNs 密钥无效，请粘贴完整的 .p8 文件内容。"},400); }
        next.apns={keyId,teamId,topic,voipTopic,key};
        break;
      }
      default: return bad();
    }
    const sealed=await box.seal(JSON.stringify(next));
    if (base!==settings) return stale();
    db.write("admin",sealed);
    apply(next);
    drafts.clear();
    for (const id of disconnect) db.disconnect(id);
    return reply({...view(),token});
  }
  return {
    handle,
    get revision(){return settings.revision;},
    get label(){return settings.enabled ? settings.login?.label : undefined;},
    blocked(id:string,legacy:boolean){
      return settings.blocked.includes(id) || (legacy && ((!settings.tokensEnabled && !admins.includes(id)) || settings.tokens.some(token=>token.id===id&&!token.digest)));
    },
    allowed(id:string){
      return settings.enabled && !settings.blocked.includes(id) && (!!settings.login?.register || db.users(id).length>0);
    },
    async identity(sub:string){
      const issuer=strip(settings.login!.issuer);
      return issuer===settings.legacyIssuer ? userIdFor(env,sub) : "oidc-"+await sha256(JSON.stringify([issuer,sub]));
    },
    async callback(url:URL,binding?:string) {
      clearExpired();
      const d=drafts.get(url.searchParams.get("state")??"");
      if (!d || !binding || binding!==d.binding || d.status!=="pending") return callbackResult(false);
      d.status="checking";
      const p=d.login;
      try {
        const code=url.searchParams.get("code");
        if (!code || url.searchParams.has("error")) throw Error();
        const claims=await exchangeCode({...env,OIDC_CLIENT_ID:p.client,OIDC_CLIENT_SECRET:p.secret,OIDC_ISSUER:p.issuer,
          SSO_DOCUMENT:p.document,SSO_POST:p.post},code,d.verifier,callback);
        if (claims.nonce!==d.nonce || d.version!==settings.version || Date.now()>=d.expires) throw Error();
        const email=claims.email?.trim()??"";
        if (p.domains && (!/^[^@\s]+@[^@\s]+$/.test(email) ||
          !(claims.email_verified===true || (claims.email_verified===undefined && env.OIDC_TRUST_EMAIL==="1")) ||
          !p.domains.split(",").includes(email.split("@")[1].toLowerCase()))) throw Error();
        d.status="verified";
        return callbackResult(true);
      } catch { d.status="failed";return callbackResult(false); }
    }
  };
}
