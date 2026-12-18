import type { Env } from "../types";
import { limitedBody } from "../requestLimit";
import { call, directoryStub, orgStub } from "./stubs";

// Only reached after session verification. Never use the owner token, a member
// alias, or a client-supplied role. Raw (not URL-decoded) paths are deliberate.
export const isDemoVisitor = (env: Env, userId: string) =>
  env.DEMO_SSO === "on" && env.ORG_SINGLE === "on" && /^visit-[A-Za-z0-9_-]{43}$/.test(userId);

// This exception applies only to the visitor's own private replica. It never
// grants organization membership or changes the identity used for storage.
type VisitorProfile = { email?: string | null; emailVerified?: boolean; name?: string | null };

export function demoPersonalSync(env: Env, userId: string, profile: VisitorProfile) {
  if (env.PERSONAL_STORAGE !== "sync" || !isDemoVisitor(env, userId) || profile.emailVerified !== true) return false;
  const domain = /^[^@\s]+@([^@\s]+)$/.exec(profile.email ?? "")?.[1].toLowerCase();
  return !!domain && (env.DEMO_PERSONAL_SYNC_DOMAINS ?? "").split(",").some(d => d.trim().toLowerCase() === domain);
}

// Public AI requests are executed in the visitor's UserAgent, never forwarded
// straight to Org. Only server-built preparation/verification requests reach Org.
export function demoAIRequest(method: string, path: string) {
  return method === "GET" ? /^\/spaces\/[0-9a-f-]+\/knowledge-history$/.test(path) :
    method === "POST" && /^\/spaces\/[0-9a-f-]+\/knowledge\/[0-9a-f-]+$/.test(path);
}
export function demoAIPreparation(method: string, path: string) {
  return method === "POST" && /^\/spaces\/[0-9a-f-]+\/(?:history-access|(?:retrieve|verify)\/[0-9a-f-]+)$/.test(path);
}

export function demoReadAllowed(method: string, path: string) {
  if (method === "GET") {
    return ["", "/", "/dashboard", "/index-status", "/groups", "/members", "/usage",
      "/brand", "/spaces", "/spaces/shared", "/spaces/names", "/spaces/templates"].includes(path)
      || /^\/brand\/logo\/[0-9a-f]{64}$/.test(path)
      || /^\/spaces\/[0-9a-f-]+(?:\/index|\/(?:detail|file)\/[0-9a-f-]+|\/version\/[0-9a-f-]+\/[0-9]+)?$/.test(path);
  }
  // These queries take structured filters and cursors, but never save them.
  return method === "POST" && (path === "/spaces/search" ||
    /^\/spaces\/[0-9a-f-]+\/(?:search|(?:activity|page|summary|renderView)\/[0-9a-f-]+)$/.test(path));
}

const denied = () => Response.json({error:"演示组织仅供查看"}, {status:403});
export async function demoRead(env: Env, req: Request, url: URL, session: string, userId: string, profile: VisitorProfile = {}) {
  const path = url.pathname;
  if (env.ORG_SINGLE !== "on" || !env.DIRECTORY || !env.ORG || req.headers.has("upgrade")) return denied();
  const basic = req.method==="GET" && (path==="/api/me" || path==="/api/orgs");
  const match = /^\/api\/o\/(o-[a-z0-9]+)(\/.*)?$/.exec(path);
  if (!basic && (!match || !demoReadAllowed(req.method,match[2]??""))) return denied();
  const org = await call<{id:string;name:string}>(directoryStub(env),"/internal/demo-company",{});
  const noStore = {"cache-control":"private, no-store"};
  if (basic) {
    const value = path==="/api/me"
      ? {userId,sessionId:session,name:profile.name??null,email:profile.email??null,demoOrg:org.id,personalStorage:demoPersonalSync(env,userId,profile) ? "sync" : "local"}
      : {orgs:[{...org,role:"admin"}],invites:[],single:true,spacesEnabled:true,canCreate:false};
    return Response.json(value,{headers:noStore});
  }
  if (!match || match[1]!==org.id) return denied();
  const body = req.method==="POST" ? await limitedBody(req,256*1024) : undefined;
  if (body===null) return Response.json({error:"内容过长"},{status:413});
  const response = await orgStub(env,org.id).fetch("https://do"+path+url.search,{
    method:req.method,body,headers:{"x-demo-read":"1","content-type":"application/json"}
  });
  const headers=new Headers(response.headers);
  headers.set("cache-control","private, no-store");
  return new Response(response.body,{status:response.status,headers});
}
