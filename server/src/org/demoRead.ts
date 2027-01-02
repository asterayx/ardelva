import type { Env } from "../types";
import { limitedBody } from "../requestLimit";
import type { OrgRole } from "./model";
import { call, callerHeaders, directoryStub, orgStub, type Caller } from "./stubs";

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

/** 演示站 SSO 账号作为组织标准成员 + 只读知识库允许访问的 Org 路径（管理与知识库写操作一律拒绝） */
export function demoMemberAllowed(method: string, path: string) {
  if (method === "GET") {
    if (/^\/forum\/(?:settings|topics(?:\/t-[a-z0-9]{20})?)$/.test(path)) return true;
    return ["", "/", "/groups", "/members", "/brand", "/assistants", "/contacts",
      "/spaces", "/spaces/shared", "/spaces/names", "/spaces/templates"].includes(path)
      || /^\/brand\/logo\/[0-9a-f]{64}$/.test(path)
      || /^\/spaces\/[0-9a-f-]+(?:\/index|\/(?:detail|file)\/[0-9a-f-]+|\/version\/[0-9a-f-]+\/[0-9]+)?$/.test(path);
  }
  if (method === "PUT") {
    return path === "/assistants/me";
  }
  return method === "POST" && (path === "/spaces/search" ||
    /^\/spaces\/[0-9a-f-]+\/(?:search|(?:activity|page|summary|renderView)\/[0-9a-f-]+)$/.test(path));
}

const denied = () => Response.json({error:"演示组织仅供查看"}, {status:403});
export async function demoRead(
  env: Env,
  req: Request,
  url: URL,
  session: string,
  userId: string,
  profile: VisitorProfile = {},
  pushConfigured = false,
) {
  const path = url.pathname;
  if (env.ORG_SINGLE !== "on" || !env.DIRECTORY || !env.ORG || req.headers.has("upgrade")) return denied();
  const basic = req.method==="GET" && (path==="/api/me" || path==="/api/orgs");
  const match = /^\/api\/o\/(o-[a-z0-9]+)(\/.*)?$/.exec(path);
  if (!basic && (!match || !demoMemberAllowed(req.method,match[2]??""))) return denied();
  const caller: Caller = {
    userId,
    email: profile.email ?? null,
    emailVerified: profile.emailVerified === true,
    name: profile.name ?? null,
  };
  const org = await call<{id:string;name:string;role:OrgRole|null;joined:boolean}>(
    directoryStub(env),
    "/internal/ensure-demo-member",
    { user: caller },
  );
  const noStore = {"cache-control":"private, no-store"};
  if (basic) {
    const value = path==="/api/me"
      ? {
          userId,
          sessionId:session,
          name:profile.name??null,
          email:profile.email??null,
          ...(org.joined ? { demoOrg: org.id } : {}),
          personalStorage:demoPersonalSync(env,userId,profile) ? "sync" : "local",
          pushConfigured,
        }
      : {
          orgs: org.joined && org.role ? [{ id: org.id, name: org.name, role: org.role }] : [],
          invites: [],
          single: true,
          spacesEnabled: true,
          canCreate: false,
        };
    return Response.json(value,{headers:noStore});
  }
  if (!org.joined || !match || match[1]!==org.id) return denied();
  const body = (req.method==="POST" || req.method==="PUT") ? await limitedBody(req,256*1024) : undefined;
  if (body===null) return Response.json({error:"内容过长"},{status:413});
  const response = await orgStub(env,org.id).fetch("https://do"+path+url.search,{
    method:req.method,body,headers:{...callerHeaders(caller),"content-type":"application/json"}
  });
  const headers=new Headers(response.headers);
  headers.set("cache-control","private, no-store");
  return new Response(response.body,{status:response.status,headers});
}
