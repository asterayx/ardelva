// Organization verification is an additional condition on an invitation.
// It cannot create a personal session, select a user, or confer a role.
import { randomToken, sha256, verifyIdToken, type Discovery, type IdClaims } from "../oidc";
import { SecretBox } from "../secure";
import type { Env } from "../types";
import type { OrgLogin, OrgLoginSettings, OrgProvider } from "./model";
import { normEmail } from "./stubs";

export class IdentityError extends Error {
  constructor(message: string, public status = 403) { super(message); }
}
type Stored = OrgLogin & { sealed: string };
type Config = { providers: Stored[]; revision: string };
type Flow = { user: string; invitation: string; revision: string; kind: OrgProvider; redirect: string; nonce: string; verifier: string };
type Proof = { revision: string; issuer: string; subject: string; email: string };
const google: Discovery = {
  issuer: "https://accounts.google.com",
  authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
  token_endpoint: "https://oauth2.googleapis.com/token",
  jwks_uri: "https://www.googleapis.com/oauth2/v3/certs",
};

export function checkIdentity(provider: OrgLogin, claims: IdClaims & { hd?: string; azp?: string; aud?: string | string[] }, nonce: string) {
  if (claims.nonce !== nonce || ((claims.azp !== undefined || (Array.isArray(claims.aud) && claims.aud.length > 1)) && claims.azp !== provider.clientId) ||
      claims.email_verified !== true || typeof claims.email !== "string" || !normEmail(claims.email))
    throw new IdentityError("组织身份验证失败，请使用已验证邮箱");
  // Google documents hd as the tenant assertion. Never infer it from email.
  if (provider.kind === "google" && (typeof claims.hd !== "string" || claims.hd.toLowerCase() !== provider.domain))
    throw new IdentityError("请使用指定 Google Workspace 工作账号");
  return normEmail(claims.email);
}

export class OrgIdentity {
  constructor(private db: SqlStorage, private env: Env, private org: string) {}
  private config(): Config {
    const row = this.db.exec<{value:string}>("SELECT value FROM kv WHERE key='org.identity'").toArray()[0];
    return row ? JSON.parse(row.value) : {providers: [], revision:""};
  }
  private issuers() {
    const configured = [this.env.OIDC_ISSUER, ...(this.env.ORG_LOGTO_ISSUERS ?? "").split(",")];
    return [...new Set(configured.flatMap(raw => {
      const issuer = raw?.trim().replace(/\/+$/, "");
      if (!issuer || !URL.canParse(issuer)) return [];
      const u = new URL(issuer);
      if (u.protocol !== "https:" && !(u.protocol === "http:" && u.hostname === "127.0.0.1")) return [];
      return !u.username && !u.password && !u.search && !u.hash && u.pathname.endsWith("/oidc") ? [issuer] : [];
    }))];
  }
  private box() {
    const box = new SecretBox(this.env.MASTER_KEY, {domain:"org-login:" + this.org, strict:true});
    if (!box.configured) throw new IdentityError("请先配置 MASTER_KEY",503);
    return box;
  }
  settings(): OrgLoginSettings {
    const {providers,revision} = this.config();
    return {revision, issuers:this.issuers(), providers:providers.map(({sealed,...p}) => p)};
  }
  async save(input: Partial<OrgLogin> & {revision?:string; secret?:string; remove?:boolean}, commit:(write:()=>OrgLoginSettings)=>OrgLoginSettings) {
    const {kind, revision} = input;
    const current = this.config();
    if (kind !== "google" && kind !== "logto") throw new IdentityError("不支持此登录方式",400);
    if (revision !== current.revision) throw new IdentityError("配置已更新，请刷新",409);
    const providers = current.providers.filter(p => p.kind !== kind);
    if (input.remove !== true) {
      const domain = kind === "google" ? String(input.domain ?? "").trim().toLowerCase() : "";
      const issuer = kind === "google" ? google.issuer : String(input.issuer ?? "");
      const clientId = String(input.clientId ?? "").trim();
      if (kind === "google" && (domain.length>253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)))
        throw new IdentityError("请填写 Workspace 主域名",400);
      if (kind === "logto" && !this.issuers().includes(issuer)) throw new IdentityError("请使用部署允许的 Logto 地址",400);
      if (!/^[A-Za-z0-9._-]{1,256}$/.test(clientId) || typeof input.secret !== "string" || !input.secret.trim() || input.secret.length>2048)
        throw new IdentityError("请填写客户端 ID 和密钥",400);
      const sealed = await this.box().seal(input.secret.trim());
      providers.push({kind, issuer, domain, clientId, sealed});
    }
    return commit(() => {
      if (revision !== this.config().revision) throw new IdentityError("配置已更新，请刷新",409);
      this.db.exec("INSERT OR REPLACE INTO kv VALUES('org.identity',?)", JSON.stringify({revision:randomToken(), providers}));
      return this.settings();
    });
  }
  private endpoints(p: Stored): Discovery {
    if (p.kind === "google") return google;
    if (!this.issuers().includes(p.issuer)) throw new IdentityError("Logto 服务未启用");
    return {issuer:p.issuer, authorization_endpoint:p.issuer+"/auth", token_endpoint:p.issuer+"/token", jwks_uri:p.issuer+"/jwks"};
  }
  private init() {
    this.db.exec(`CREATE TABLE IF NOT EXISTS org_auth_flows(state TEXT PRIMARY KEY, expires INTEGER, body TEXT);
      CREATE TABLE IF NOT EXISTS org_identities(issuer TEXT, subject TEXT, user_id TEXT, PRIMARY KEY(issuer,subject), UNIQUE(issuer,user_id));`);
    this.db.exec("DELETE FROM org_auth_flows WHERE expires<=?",Date.now());
  }
  async start(user: string, invitation: string, origin: string, kind?: string) {
    const {providers,revision} = this.config();
    if (!kind) return {providers:providers.map(({kind,domain,issuer}) => ({kind,domain,issuer}))};
    const p = providers.find(p => p.kind === kind);
    if (!p) throw new IdentityError("此组织未启用该登录方式");
    const url = new URL(this.endpoints(p).authorization_endpoint);
    const state = randomToken();
    const flow: Flow = {user,invitation,revision, kind:p.kind, nonce:randomToken(), verifier:randomToken(),
      redirect:origin+"/auth/org/"+p.kind+"/callback"};
    url.search = new URLSearchParams({client_id:p.clientId, response_type:"code", redirect_uri:flow.redirect,
      scope:"openid email profile", state, nonce:flow.nonce, code_challenge_method:"S256",
      code_challenge:await sha256(flow.verifier), ...(p.domain ? {hd:p.domain} : {})}).toString();
    this.init();
    this.db.exec("DELETE FROM org_auth_flows WHERE json_extract(body,'$.user')=?",user);
    this.db.exec("INSERT INTO org_auth_flows VALUES(?,?,?)",state,Date.now()+300000,JSON.stringify(flow));
    return {url:url.href, state};
  }
  async verify(user: string, invitation: string, proof?: {state:string; authorizationCode:string}): Promise<Proof | null> {
    if (!proof) return null;
    this.init();
    const {state,authorizationCode} = proof;
    const row = this.db.exec<{body:string}>("SELECT body FROM org_auth_flows WHERE state=?",String(state)).toArray()[0];
    if (!row || typeof authorizationCode!=="string" || !authorizationCode) throw new IdentityError("验证已失效，请重试");
    const flow: Flow = JSON.parse(row.body);
    const {revision,providers} = this.config();
    const p = providers.find(p => p.kind===flow.kind);
    if (!p || revision!==flow.revision || user!==flow.user || invitation!==flow.invitation)
      throw new IdentityError("邀请或账号已变更，请重试");
    this.db.exec("DELETE FROM org_auth_flows WHERE state=?",String(state));
    const d = this.endpoints(p);
    const secret = await this.box().open(p.sealed);
    if (!secret) throw new IdentityError("组织登录密钥不可用");
    let claims: IdClaims;
    try {
      const body = new URLSearchParams({client_id:p.clientId, grant_type:"authorization_code", code:authorizationCode,
        code_verifier:flow.verifier, redirect_uri:flow.redirect});
      const headers = new Headers({"Content-Type":"application/x-www-form-urlencoded"});
      if (p.kind==="google") body.set("client_secret",secret);
      else headers.set("Authorization","Basic "+btoa(encodeURIComponent(p.clientId)+":"+encodeURIComponent(secret)));
      const response = await fetch(d.token_endpoint,{method:"POST",body,headers,redirect:"manual",signal:AbortSignal.timeout(15000)});
      if (!response.ok) throw new Error();
      const {id_token} = await response.json<{id_token:string}>();
      claims = await verifyIdToken({...this.env,OIDC_CLIENT_ID:p.clientId},d,id_token);
    } catch { throw new IdentityError("工作账号验证失败，请重试"); }
    const email = checkIdentity(p,claims,flow.nonce);
    return {revision,issuer:p.issuer,subject:claims.sub,email};
  }
  // Must run in the same transaction as membership and invite consumption.
  bind(user: string, proof: Proof | null, email?:string) {
    const {providers,revision} = this.config();
    if (!providers.length && !proof) return;
    if (!proof || proof.revision!==revision || (email && proof.email!==email))
      throw new IdentityError("请通过网页使用受邀工作账号验证");
    const {issuer,subject} = proof;
    this.db.exec("INSERT OR IGNORE INTO org_identities VALUES(?,?,?)",issuer,subject,user);
    if (!this.db.exec("SELECT 1 FROM org_identities WHERE issuer=? AND subject=? AND user_id=?",issuer,subject,user).toArray().length)
      throw new IdentityError("工作身份已与其他账号绑定");
  }
}
