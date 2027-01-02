// 组织的端到端测试：本地开发服务器（vite + workerd）+ 模拟的 OIDC 身份服务器 + 模拟的模型服务。
// 第一轮：云端版的用法（自己建组织、按邮箱邀请、邀请链接、组织配置和 Key、策略、角色、组、审计、用量）；
// 第二轮：私有化部署的默认组织（DEFAULT_ORG、DEFAULT_ORG_OWNER、ALLOWED_EMAIL_DOMAINS、ORG_CREATE）。
// 用法：node test/org-e2e.mjs
import http from "node:http";
import { testWorkspace, spawnTestServer } from "./workspace.mjs";
import { generateKeyPairSync, createHash, sign, randomBytes } from "node:crypto";
import assert from "node:assert/strict";

const IDP_PORT = 18961;
const LLM_PORT = 18962;
const WORKER_PORT = 18807;
const BASE = `http://127.0.0.1:${WORKER_PORT}`;
const ISSUER = `http://127.0.0.1:${IDP_PORT}/oidc`;
const CLIENT_ID = "ardelva-test", CLIENT_SECRET = "s3cret-for-tests";
const TOKEN = "org-token-xyz";
const log = (...a) => console.log("[org-e2e]", ...a);
const b64url = (b) => Buffer.from(b).toString("base64url");

// MARK: 模拟 IdP（同 auth-e2e，另外带 email_verified）

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-384" });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "ES384", use: "sig" };
let currentUser = null;
const codes = new Map();
const idToken = (claims) => {
  const h = b64url(JSON.stringify({ alg: "ES384", kid: "k1", typ: "JWT" }));
  const p = b64url(JSON.stringify(claims));
  const sig = sign("sha384", Buffer.from(`${h}.${p}`), { key: privateKey, dsaEncoding: "ieee-p1363" });
  return `${h}.${p}.${b64url(sig)}`;
};
const idp = http.createServer((req, res) => {
  const url = new URL(req.url, ISSUER);
  res.setHeader("content-type", "application/json");
  if (url.pathname === "/oidc/.well-known/openid-configuration") {
    return res.end(JSON.stringify({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/auth`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks` }));
  }
  if (url.pathname === "/oidc/jwks") return res.end(JSON.stringify({ keys: [jwk] }));
  if (url.pathname === "/oidc/auth") {
    const q = url.searchParams;
    const code = b64url(randomBytes(16));
    codes.set(code, { user: currentUser, nonce: q.get("nonce") });
    res.writeHead(302, { location: `${q.get("redirect_uri")}?code=${code}&state=${encodeURIComponent(q.get("state"))}` });
    return res.end();
  }
  if (url.pathname === "/oidc/token") {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const c = codes.get(new URLSearchParams(body).get("code"));
      const now = Math.floor(Date.now() / 1000);
      const u = c.user;
      res.end(JSON.stringify({ access_token: "x", token_type: "Bearer", id_token: idToken({ iss: ISSUER, aud: CLIENT_ID, sub: u.sub, email: u.email, email_verified: u.verified, name: u.name, nonce: c.nonce, iat: now, exp: now + 3600 }) }));
    });
    return;
  }
  res.statusCode = 404;
  res.end("{}");
});

// MARK: 模拟模型：记下收到的 Key

const llmAuth = [];
let dailySearch;
const probes = [];
let pauseReply;
const llm = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", async () => {
    if (req.url === "/v1/models" && req.method === "GET") {
      probes.push(req.headers.authorization);
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ data: [{ id: "alpha" }, { id: "alpha" }, { id: "<html>" }, { id: "beta" }] }));
    }
    if (req.url === "/v1/audio/speech") {
      assert.equal(req.headers.authorization,"Bearer managed-voice");
      res.writeHead(200,{"content-type":"audio/mpeg"});
      return res.end("managed audio");
    }
    if (req.url === "/v1/embeddings" || req.url === "/v1/rerank") {
      res.writeHead(503);
      return res.end("{}");
    }
    llmAuth.push(req.headers.authorization ?? "");
    const j = JSON.parse(body || "{}");
    if (!j.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "{\"operations\": []}" }, finish_reason: "stop" }] }));
    }
    if (dailySearch && j.messages?.some(m=>m.content?.includes?.("MULTI-PROBE"))) {
      dailySearch.push(j);
      if (dailySearch.length===1) {
        res.writeHead(200,{"content-type":"text/event-stream"});
        const delta={tool_calls:[{index:0,id:"multi",type:"function",function:{
          name:"company_search",arguments:JSON.stringify({query:"MULTI-PROBE"})}}]};
        for (const choice of [{delta},{delta:{},finish_reason:"tool_calls"}])
          res.write("data: "+JSON.stringify({choices:[choice]})+"\n\n");
        return res.end("data: [DONE]\n\n");
      }
    }
    await pauseReply;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "组织模型的回答" } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 7 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
});

// MARK: 辅助

class User {
  constructor(label) { this.label = label; this.jar = {}; this.token = null; }
  cookie() { return Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join("; "); }
  take(res) {
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [kv, ...attrs] = c.split(";");
      const [k, v] = kv.split("=");
      if (attrs.some((a) => /max-age=0/i.test(a.trim()))) delete this.jar[k.trim()];
      else this.jar[k.trim()] = v;
    }
  }
  /// OIDC 登录；返回最后一个响应（登录被拒时是 400 的错误页）
  async login(profile) {
    currentUser = profile;
    let url = BASE + "/auth/login?return=/";
    for (let i = 0; i < 6; i++) {
      const r = await fetch(url, { redirect: "manual", headers: { cookie: this.cookie() } });
      if (url.startsWith(BASE)) this.take(r);
      if (r.status !== 302) return r;
      url = new URL(r.headers.get("location"), url).toString();
      if (url.startsWith(BASE) && !url.includes("/auth/")) return r;
    }
    throw new Error("跳转太多");
  }
  async raw(method, path, body) {
    const headers = { "content-type": "application/json" };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    else Object.assign(headers, { cookie: this.cookie(), "x-ardelva": "1" });
    return fetch(BASE + "/api" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  /// 期望成功，返回 JSON
  async ok(method, path, body) {
    const r = await this.raw(method, path, body);
    const text = await r.text();
    if (!r.ok) throw new Error(`${this.label} ${method} ${path} → ${r.status} ${text}`);
    try { return JSON.parse(text); } catch { return text; }
  }
  /// 期望失败，返回状态码和错误
  async no(method, path, body) {
    const r = await this.raw(method, path, body);
    const j = await r.json().catch(() => ({}));
    assert.ok(!r.ok, `${this.label} ${method} ${path} 应该失败，却返回 ${r.status}`);
    return { status: r.status, error: j.error };
  }
}
const tokenUser = (label, token) => Object.assign(new User(label), { token });

const waitFor = async (what, pred, ms = 10000) => {
  const t = Date.now();
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() - t > ms) throw new Error(`等待超时：${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};
const uuid = () => crypto.randomUUID().toUpperCase();
const provider = (id, name) => ({ id, name, format: "openai", baseURL: `http://127.0.0.1:${LLM_PORT}/v1`, model: "org-model", maxTokens: 1000, stream: true,
  extraHeaders: "", anthropicVersion: "", authStyle: "bearer", thinkingSummary: false, effort: "", refusalFallback: false, serverWebSearch: false });

async function startServer(vars) {
  const cwd = testWorkspace([
    `AUTH_TOKENS={"${TOKEN}":"tester","cold-config":"cold","cold-run":"first"}`, "MASTER_KEY=local-master-key", "DEFAULT_SEARCH_MCP=off", "ALLOW_PRIVATE_HOSTS=127.0.0.1", `ORG_INTERNAL_AI_URLS=http://127.0.0.1:${LLM_PORT}/v1`,
    `OIDC_ISSUER=${ISSUER}`, `OIDC_CLIENT_ID=${CLIENT_ID}`, `OIDC_CLIENT_SECRET=${CLIENT_SECRET}`, ...vars,
  ].join("\n") + "\n");
  const dev = spawnTestServer(cwd, WORKER_PORT);
  const st = { dev, out: "" };
  dev.stdout.on("data", (d) => (st.out += d));
  dev.stderr.on("data", (d) => (st.out += d));
  for (let i = 0; ; i++) {
    try { if ((await fetch(BASE + "/api/health")).ok) break; } catch { /* 还没启动 */ }
    if (i > 60) throw new Error("worker 没有启动\n" + st.out.slice(-2000));
    await new Promise((r) => setTimeout(r, 1000));
  }
  return st;
}
const stop = async (st) => {
  try { process.kill(-st.dev.pid, "SIGTERM"); } catch { /* 已退出 */ }
  // 等端口空出来，免得下一轮连到还没退出的旧服务器
  for (let i = 0; i < 100; i++) {
    try { await fetch(BASE + "/api/health"); } catch { return; }
    await new Promise((r) => setTimeout(r, 200));
  }
  try { process.kill(-st.dev.pid, "SIGKILL"); } catch { /* 已退出 */ }
};

const ALICE = { sub: "alice", email: "alice@example.com", name: "Alice", verified: true };
const BOB = { sub: "bob", email: "Bob@Example.com", name: "Bob", verified: true };
const CAROL = { sub: "carol", email: "carol@example.com", name: "Carol", verified: false };
const DAVE = { sub: "dave", email: "dave@other.org", name: "Dave", verified: true };

// MARK: 第一轮：云端版

async function cloudRound() {
  const alice = new User("alice"), bob = new User("bob"), carol = new User("carol"), tester = tokenUser("tester", TOKEN), dave = new User("dave");
  const firstId = new User("id-a"), secondId = new User("id-b");
  assert.equal((await firstId.login({ ...ALICE, sub: "normalized:a" })).status, 302);
  assert.equal((await secondId.login({ ...BOB, sub: "normalized_a" })).status, 400);
  assert.equal((await firstId.ok("GET", "/me")).email, ALICE.email);
  await alice.login(ALICE);
  await bob.login(BOB);
  await carol.login(CAROL);
  await dave.login(DAVE);

  // 建组织
  let r = await alice.ok("GET", "/orgs");
  assert.deepEqual(r.orgs, []);
  assert.equal(r.canCreate, true);
  const create = { name: "Acme", requestId: crypto.randomUUID() };
  const { org } = await alice.ok("POST", "/orgs", create);
  assert.equal((await alice.ok("POST", "/orgs", create)).org.id, org.id);
  assert.equal((await alice.no("POST", "/orgs", { ...create, name: "Other" })).status, 409);
  assert.match(org.id, /^o-[a-z0-9]{20}$/);
  assert.equal(org.role, "owner");
  const O = `/o/${org.id}`;
  r = await alice.ok("GET", O);
  assert.equal(r.name, "Acme");
  assert.equal(r.role, "owner");
  assert.equal(r.policies.membersOwnProviders, "on");
  // 不是成员：看不到
  assert.equal((await bob.no("GET", O)).status, 404);
  assert.equal((await bob.no("GET", "/o/o-aaaaaaaaaaaaaaaaaaaa")).status, 404);
  log("create ok", org.id);

  // 按邮箱邀请：邮箱不分大小写；只有 IdP 确认过的邮箱才看得到、接受得了
  r = await alice.ok("POST", `${O}/invites`, { emails: ["bob@example.com", "carol@example.com"], role: "member" });
  assert.deepEqual(r.invited, ["bob@example.com", "carol@example.com"]);
  assert.equal((await alice.no("POST", `${O}/invites`, { emails: ["not-an-email"] })).status, 400);
  r = await bob.ok("GET", "/orgs");
  assert.equal(r.invites.length, 1);
  assert.equal(r.invites[0].orgName, "Acme");
  const inv = r.invites[0];
  assert.equal((await carol.ok("GET", "/orgs")).invites.length, 0);
  const carolInvite = (await alice.ok("GET", `${O}/invites`)).find((i) => i.email === "carol@example.com");
  assert.equal((await carol.no("POST", "/orgs/accept", { orgId: org.id, inviteId: carolInvite.id })).status, 403);
  // 别人的邀请不能接受
  assert.equal((await dave.no("POST", "/orgs/accept", { orgId: org.id, inviteId: inv.inviteId })).status, 403);
  r = await bob.ok("POST", "/orgs/accept", { orgId: org.id, inviteId: inv.inviteId });
  assert.equal(r.org.role, "member");
  assert.equal((await bob.ok("GET", O)).role, "member");
  assert.deepEqual((await bob.ok("GET", "/orgs")).orgs.map((o) => o.id), [org.id]);
  // 用过的邀请失效
  assert.equal((await bob.no("POST", "/orgs/accept", { orgId: org.id, inviteId: inv.inviteId })).status, 404);
  log("email invite ok");

  const same = uuid();
  for (const user of [alice, bob]) {
    await user.ok("POST", "/conversations", { id: same, title: user.label });
    await user.ok("PUT", "/notes/file", { path: "private.md", content: user.label, baseRev: 0 });
  }
  for (const user of [alice, bob]) {
    assert.equal((await user.ok("GET", "/conversations/" + same)).conversation.title, user.label);
    assert.equal((await user.ok("GET", "/notes/file?path=private.md")).content, user.label);
  }
  await alice.ok("PUT", O + "/policies", { invite: "members" });
  await bob.ok("POST", O + "/invites", { emails: ["own@example.org"] });
  assert.deepEqual((await bob.ok("GET", O + "/invites")).map(i => i.email), ["own@example.org"]);
  assert.equal((await bob.no("POST", O + "/invites", { emails: ["skip@example.org", carolInvite.email] })).status, 403);
  assert.equal((await bob.ok("GET", O + "/invites")).length, 1);
  assert.equal((await bob.no("DELETE", O + "/invites/" + carolInvite.id)).status, 403);
  await alice.ok("PUT", O + "/policies", { invite: "admins" });
  log("isolation ok");

  // 邀请链接：只有管理员能建；访问令牌用户（没有邮箱）也能用
  assert.equal((await bob.no("POST", `${O}/invite-links`, { days: 7 })).status, 403);
  const link = await alice.ok("POST", `${O}/invite-links`, { days: 7, maxUses: 1 });
  assert.match(link.code, new RegExp(`^${org.id}\\.`));
  r = await tester.ok("GET", `/orgs/link?code=${encodeURIComponent(link.code)}`);
  assert.equal(r.orgName, "Acme");
  assert.equal(r.member, false);
  await Promise.all([1, 2].map(() => tester.ok("POST", "/orgs/join", { code: link.code })));
  assert.equal((await alice.ok("GET", `${O}/invite-links`))[0].uses, 1);
  assert.equal((await tester.ok("GET", O)).role, "member");
  // 次数用完
  assert.equal((await dave.no("POST", "/orgs/join", { code: link.code })).status, 404);
  assert.equal((await dave.no("POST", "/orgs/join", { code: `${org.id}.wrong` })).status, 404);
  assert.equal((await alice.ok("GET", `${O}/members`)).length, 3);
  log("invite link ok");

  // 组织配置：只有管理员能看、能改；成员能用，看不到 Key
  assert.equal((await bob.no("GET", `${O}/config`)).status, 403);
  const PID = uuid();
  for (const [coll,item] of [
    ["providers",{...provider(PID,"external"),baseURL:"https://api.mistral.ai/v1"}],
    ...["openaiEmbedding","rerankAPI","openaiTranscription","deepgram"].map(kind =>
      ["services",{id:uuid(),kind,baseURL:"https://api.elevenlabs.io/v1"}]),
  ]) {
    assert.equal((await alice.no("POST", O+"/config/ops",{baseRev:0,ops:[{op:"put",coll,item}]})).status,403);
  }
  r = await alice.ok("POST", `${O}/config/ops`, { baseRev: 0, ops: [{ op: "put", coll: "providers", item: provider(PID, "Acme 模型") }, { op: "select", providerID: PID }], secrets: { [`provider.${PID}`]: "org-secret-key" } });
  assert.deepEqual(r.secretKeys, [`provider.${PID}`]);
  assert.equal(r.config.selectedProviderID, PID);
  const replace = { baseRev: r.rev, ops: [{ op: "delete", coll: "providers", id: PID }] };
  assert.equal((await alice.no("POST", `${O}/config/ops`, { ...replace, baseRev: 0 })).status, 409);
  assert.equal((await alice.no("POST", `${O}/config/ops`, { ...replace, secrets: { invalid: "bad" } })).status, 400);
  assert.deepEqual(await alice.ok("GET", `${O}/config`), r);
  const race = await Promise.all([1, 2].map(() => alice.raw("POST", `${O}/config/ops`, {
    baseRev: r.rev, ops: [], secrets: { [`provider.${PID}`]: "org-secret-key" },
  })));
  assert.deepEqual(race.map(x => x.status).sort(), [200, 409]);
  const bobProvider = await waitFor("成员看到组织的模型", async () => {
    const c = await bob.ok("GET", "/config");
    return c.config.providers.find((p) => p.id === PID);
  });
  assert.deepEqual(bobProvider.managedBy, { id: org.id, name: "Acme" });
  let bc = await bob.ok("GET", "/config");
  assert.ok(bc.secretKeys.includes(`provider.${PID}`));
  assert.deepEqual(bc.org, { restricted: false, orgs: [{ id: org.id, name: "Acme" }] });
  assert.ok(!JSON.stringify(bc).includes("org-secret-key"), "Key 不能出现在成员的配置里");
  // 允许自己的服务商时，新账号的默认模型还是个人的（策略打开时由个人选择）
  assert.notEqual(bc.config.selectedProviderID, PID);
  // 组织的条目不能改、不能删
  assert.equal((await bob.no("POST", "/config/ops", { ops: [{ op: "delete", coll: "providers", id: PID }] })).status, 403);
  assert.equal((await bob.no("POST", "/config/ops", { ops: [{ op: "put", coll: "providers", item: { ...provider(PID, "改名") } }] })).status, 403);
  // 可以选它
  await bob.ok("POST", "/config/ops", { ops: [{ op: "select", providerID: PID }] });
  log("org config ok");

  // 用组织的模型对话：请求带组织的 Key；用量记到组织
  const conv = uuid();
  llmAuth.length = 0;
  const own = uuid();
  await bob.ok("POST", "/config/ops", { ops: [{ op: "put", coll: "providers", item: provider(own, "个人模型") }], secrets: { [`provider.${own}`]: "personal" } });
  let resume;
  pauseReply = new Promise(resolve => { resume = resolve; });
  await bob.ok("POST", "/conversations", { id: conv });
  await bob.ok("POST", `/conversations/${conv}/send`, { message: { id: uuid(), role: "user", text: "你好", createdAt: Date.now() } });
  await waitFor("组织模型已收到请求", () => llmAuth.includes("Bearer org-secret-key"));
  await bob.ok("POST", "/config/ops", { ops: [{ op: "select", providerID: own }] });
  resume();
  await waitFor("对话完成", async () => {
    const c = await bob.ok("GET", `/conversations/${conv}`);
    return !c.run && c.messages.some((m) => m.role === "assistant" && m.text.includes("组织模型的回答"));
  });
  assert.ok(llmAuth.includes("Bearer org-secret-key"), `模型请求应带组织的 Key：${llmAuth.join(", ")}`);
  const usage = await waitFor("用量", async () => {
    const u = await alice.ok("GET", `${O}/usage?days=7`);
    return u.byUser.find((x) => x.userId === "lt-bob") && u;
  });
  const bu = usage.byUser.find((x) => x.userId === "lt-bob");
  assert.equal(bu.runs, 1);
  assert.equal(bu.inputTokens, 120);
  assert.equal(bu.outputTokens, 7);
  assert.equal(bu.email, "bob@example.com");
  pauseReply = new Promise(resolve => { resume = resolve; });
  const second = uuid();
  await bob.ok("POST", `/conversations/${second}/send`, { message: { id: uuid(), role: "user", text: "切换", createdAt: Date.now() } });
  await waitFor("个人模型收到请求", () => llmAuth.includes("Bearer personal"));
  await bob.ok("POST", "/config/ops", { ops: [{ op: "select", providerID: PID }] });
  resume();
  await waitFor("第二次完成", async () => (await bob.ok("GET", `/runs?convId=${second}`))[0]?.status === "ok");
  assert.deepEqual((await alice.ok("GET", `${O}/usage`)).total, { runs: 1, inputTokens: 120, outputTokens: 7 });
  log("usage ok");

  // 策略：只能用组织配置的服务
  await bob.ok("POST", "/config/ops", { ops: [{ op: "put", coll: "providers", item: provider(uuid(), "Bob 自己的") }] });
  assert.equal((await bob.no("PUT", `${O}/policies`, { membersOwnProviders: "off" })).status, 403);
  r = await alice.ok("PUT", `${O}/policies`, { apiMode: "managed" });
  assert.equal(r.policies.apiMode, "managed");
  assert.equal(r.policies.teamPersonalApi, "off");
  assert.equal(r.policies.membersOwnProviders, "off");
  bc = await waitFor("成员只剩组织的模型", async () => {
    const c = await bob.ok("GET", "/config");
    return c.org?.restricted && c;
  });
  assert.deepEqual(bc.config.providers.map((p) => p.id), [PID]);
  assert.deepEqual(bc.config.mcpServers, []);
  assert.ok(!bc.secretKeys.includes("provider." + own));
  assert.equal(bc.config.selectedProviderID, PID);
  r = await bob.no("POST", "/config/ops", { ops: [{ op: "put", coll: "providers", item: provider(uuid(), "又一个") }] });
  assert.equal(r.status, 403);
  // 设置照常能改
  await bob.ok("POST", "/config/ops", { ops: [{ op: "settings", patch: { systemPrompt: "简短回答" } }] });
  // 打开后，自己的又回来
  await alice.ok("PUT", `${O}/policies`, { membersOwnProviders: "on" });
  bc = await waitFor("个人的模型回来", async () => {
    const c = await bob.ok("GET", "/config");
    return !c.org.restricted && c;
  });
  assert.ok(bc.config.providers.some((p) => p.name === "Bob 自己的"));
  assert.equal(bc.config.settings.systemPrompt, "简短回答");
  log("policy ok");

  // 角色：只有 owner 能改角色；管理员能移除普通成员
  assert.equal((await bob.no("DELETE", `${O}/members/lt-alice`)).status, 403);
  assert.equal((await bob.no("PATCH", `${O}/members/lt-bob`, { role: "admin" })).status, 403);
  await alice.ok("PATCH", `${O}/members/lt-bob`, { role: "admin" });
  assert.equal((await bob.ok("GET", O)).role, "admin");
  assert.equal((await bob.no("PATCH", `${O}/members/tester`, { role: "admin" })).status, 403);
  assert.equal((await bob.no("DELETE", `${O}/members/lt-alice`)).status, 403);
  for (const path of ["invites", "invite-links"]) {
    assert.equal((await bob.no("POST", `${O}/${path}`, { emails: ["new@example.org"], role: "admin" })).status, 403);
    assert.equal((await alice.no("POST", `${O}/${path}`, { emails: ["new@example.org"], role: "owner" })).status, 403);
  }
  await alice.ok("POST", O + "/invites", { emails: ["admin@example.org"], role: "admin" });
  const elevated = (await alice.ok("GET", O + "/invites")).find(i => i.role === "admin");
  const elevatedLink = await alice.ok("POST", O + "/invite-links", { role: "admin" });
  assert.equal((await bob.no("POST", O + "/invites", { emails: [elevated.email] })).status, 403);
  assert.equal((await bob.no("DELETE", O + "/invites/" + elevated.id)).status, 403);
  assert.equal((await bob.no("DELETE", O + "/invite-links/" + elevatedLink.id)).status, 403);
  await alice.ok("DELETE", O + "/invites/" + elevated.id);
  await alice.ok("DELETE", O + "/invite-links/" + elevatedLink.id);
  // 组
  const g = await bob.ok("POST", `${O}/groups`, { name: "设计组" });
  assert.equal((await bob.no("POST", `${O}/groups`, { name: "设计组" })).status, 409);
  await bob.ok("PUT", `${O}/groups/${g.id}/members`, { userIds: ["lt-bob", "tester", "nobody"] });
  r = await alice.ok("GET", `${O}/groups`);
  assert.deepEqual(r[0].members.sort(), ["lt-bob", "tester"]);
  assert.deepEqual((await alice.ok("GET", `${O}/members`)).find((m) => m.userId === "tester").groups, [g.id]);
  // 移除成员：马上失去访问，组织配置也从他的配置里消失
  await bob.ok("DELETE", `${O}/members/tester`);
  assert.equal((await tester.no("GET", O)).status, 404);
  assert.deepEqual((await tester.ok("GET", "/orgs")).orgs, []);
  await waitFor("被移除的成员看不到组织的模型", async () => !(await tester.ok("GET", "/config")).config.providers.some((p) => p.id === PID));
  assert.deepEqual((await alice.ok("GET", `${O}/groups`))[0].members, ["lt-bob"]);
  // 最后一个 owner 不能退出、不能被降级
  assert.equal((await alice.no("DELETE", `${O}/members/me`)).status, 409);
  assert.equal((await alice.no("PATCH", `${O}/members/lt-alice`, { role: "member" })).status, 409);
  // 普通成员可以自己退出
  await alice.ok("PATCH", `${O}/members/lt-bob`, { role: "member" });
  await bob.ok("DELETE", `${O}/members/me`);
  assert.equal((await bob.no("GET", O)).status, 404);
  log("roles ok");

  // 改名，审计日志
  await alice.ok("PATCH", O, { name: "Acme 公司" });
  assert.equal((await alice.ok("GET", "/orgs")).orgs[0].name, "Acme 公司");
  const audit = await alice.ok("GET", `${O}/audit?limit=200`);
  const actions = audit.map((a) => a.action);
  for (const a of ["org.create", "member.join", "invite.create", "link.create", "config.change", "policy.change", "member.role", "group.create", "member.remove", "member.leave", "org.rename"]) {
    assert.ok(actions.includes(a), `审计日志应有 ${a}`);
  }
  const cfg = audit.find((a) => a.action === "config.change");
  assert.match(cfg.detail, /Acme 模型/);
  assert.ok(!JSON.stringify(audit).includes("org-secret-key"), "审计日志不能记 Key");
  const once = await alice.ok("POST", `${O}/invite-links`, { maxUses: 1 });
  assert.equal((await tester.no("POST", "/orgs/join", { code: once.code })).status, 404);
  const attempts = await Promise.all([carol, dave].map(u => u.raw("POST", "/orgs/join", { code: once.code })));
  assert.deepEqual(attempts.map(x => x.status).sort(), [200, 404]);
  const emails = Array.from({ length: 200 }, (_, i) => `batch${i}@example.com`);
  const start = Date.now();
  assert.deepEqual((await alice.ok("POST", `${O}/invites`, { emails })).invited, emails);
  log("batch invite ms", Date.now() - start);
  const csv = await alice.ok("GET", `${O}/audit.csv`);
  assert.match(csv, /org\.create/);
  assert.equal(csv.match(/,invite.create,"batch/g)?.length, 200);
  log("audit ok");

  // A managed deployment still uses the curated service exclusively inside its library.
  const library = (await tester.ok("POST","/orgs",{knowledge:true})).org;
  const K = "/o/"+library.id;
  const curatedId = uuid(), key="provider."+curatedId;
  await tester.ok("POST",K+"/config/ops",{baseRev:0,modes:{chat:"custom",embedding:"off",rerank:"off"},ops:[
    {op:"put",coll:"providers",item:provider(curatedId,"library-only")},
    {op:"select",providerID:curatedId}],secrets:{[key]:"library-key"}});
  assert.equal((await tester.no("PUT",K+"/policies",{apiMode:"managed"})).status,400);
  await tester.ok("PUT",K+"/policies",{apiMode:"separate"});
  const before = await alice.ok("GET","/config");
  const invite = await tester.ok("POST",K+"/invite-links",{role:"member"});
  await alice.ok("POST","/orgs/join",{code:invite.code});
  const after = await alice.ok("GET","/config");
  assert.deepEqual(after.org,before.org);
  assert.deepEqual(after.secretKeys,before.secretKeys);
  assert.deepEqual(after.config,before.config);
  assert.equal((await alice.ok("GET",K)).managedServices,false);
  assert.equal((await alice.no("POST",K+"/reindex",{retry:true})).status,403);
  assert.equal((await tester.ok("POST",K+"/reindex",{retry:true})).ok,true);
  assert.equal((await tester.ok("POST",K+"/reindex",{})).ok,true);
  assert.ok((await alice.ok("POST",O+"/reindex",{})).ok);
  const room=(await alice.ok("GET",K+"/spaces")).spaces[0].id;
  const path=K+"/spaces/"+room;
  assert.equal((await tester.no("POST",path+"/rename",{version:1,name:"changed"})).status,403);
  llmAuth.length=0;
  await alice.ok("POST",path+"/knowledge/"+room,{text:"Ardelva Knowledge 使用指南",scope:"current"});
  assert.deepEqual(llmAuth,["Bearer library-key"]);
  log("managed library stays out of personal services, reindex and team credentials ok");
}

// MARK: 第二轮：私有化部署的默认组织

async function selfhostRound() {
  const tester = tokenUser("tester", TOKEN), alice = new User("alice"), dave = new User("dave");
  // 第一个用到的人（访问令牌用户）：自动加入默认组织；DEFAULT_ORG_OWNER 指定了 owner
  let r = await tester.ok("GET", "/orgs");
  assert.equal(r.orgs.length, 1);
  assert.equal(r.orgs[0].name, "示例公司");
  assert.equal(r.orgs[0].role, "owner");
  assert.equal(r.canCreate, false);
  const O = `/o/${r.orgs[0].id}`;
  const info = await tester.ok("GET", O);
  assert.equal(info.isDefault, true);
  assert.equal(info.policies.membersOwnProviders, "off");
  assert.equal((await tester.no("POST", "/orgs", { name: "另一个" })).status, 403);

  // 组织配置一个模型：新成员登录后直接用它，个人默认的外部服务不出现
  const PID = uuid();
  await tester.ok("POST", `${O}/config/ops`, { baseRev: 0, ops: [{ op: "put", coll: "providers", item: provider(PID, "内部模型") }, { op: "select", providerID: PID }], secrets: { [`provider.${PID}`]: "internal-key" } });
  const voice = uuid();
  await tester.ok("POST", O+"/config/ops", {baseRev:1,ops:[
    {op:"put",coll:"services",item:{kind:"openaiTTS",id:voice,name:"Managed voice",model:"tts",baseURL:provider(PID,"").baseURL,extraHeaders:""}},
    {op:"active",category:"tts",serviceID:voice}
  ],secrets:{["service."+voice]:"managed-voice"}});
  const member=tokenUser("cold", "cold-config");
  const cold = await member.ok("GET", "/config");
  assert.ok(cold.config.services.some(s=>s.id===voice && s.managedBy?.id===info.id));
  assert.ok(!JSON.stringify(cold).includes("managed-voice"));
  assert.equal(await member.ok("POST","/tts",{serviceId:voice,text:"个人库朗读"}),"managed audio");
  assert.equal(cold.org.restricted, true);
  assert.deepEqual(cold.config.providers.map(p => p.id), [PID]);
  const first = tokenUser("first", "cold-run");
  const id = uuid();
  await first.ok("POST", `/conversations/${id}/send`, { message: { id: uuid(), role: "user", text: "首次调用", createdAt: Date.now() } });
  await waitFor("首条对话", async () => (await first.ok("GET", `/runs?convId=${id}`))[0]?.status === "ok");
  assert.ok(llmAuth.includes("Bearer internal-key"));
  // 允许的域名才能登录
  assert.equal((await dave.login({ ...DAVE, email: "a@b@example.com" })).status, 400);
  r = await dave.login(DAVE);
  assert.equal(r.status, 400);
  assert.match(await r.text(), /example\.com/);
  r = await alice.login(ALICE);
  assert.equal(r.status, 302);
  const ac = await alice.ok("GET", "/config");
  assert.deepEqual(ac.config.providers.map((p) => p.id), [PID]);
  assert.equal(ac.config.selectedProviderID, PID);
  assert.ok(ac.config.services.every((s) => s.managedBy), "个人默认的外部服务不应出现");
  assert.equal((await alice.ok("GET", O)).role, "member");
  // 默认组织不能自己退出；被移除的人下次登录不会自动回来，管理员可以恢复
  assert.equal((await alice.no("DELETE", `${O}/members/me`)).status, 409);
  await tester.ok("DELETE", `${O}/members/lt-alice`);
  await alice.login(ALICE);
  assert.deepEqual((await alice.ok("GET", "/orgs")).orgs, []);
  assert.equal((await tester.ok("GET", `${O}/members?removed=1`))[0].userId, "lt-alice");
  await tester.ok("POST", `${O}/members/lt-alice/restore`);
  assert.equal((await alice.ok("GET", "/orgs")).orgs.length, 1);
  log("default org ok");
}

// The new cloud deployment uses separate personal and team service credentials.
async function separateRound() {
  const alice = new User("owner"), bob = new User("member");
  await alice.login(ALICE);
  await bob.login(BOB);
  assert.equal((await alice.ok("GET", "/orgs")).canCreate, true);
  assert.equal((await bob.ok("GET", "/orgs")).canCreate, false);
  assert.equal((await bob.no("POST", "/orgs", { name: "blocked", userId: "lt-alice" })).status, 403);
  assert.equal((await bob.no("POST", "/orgs", { name: "blocked", example: true })).status, 403);
  const id = uuid();
  const setProvider = (key) => ({
    ops: [{ op: "put", coll: "providers", item: provider(id, key + " model") }, { op: "select", providerID: id }],
    secrets: { ["provider." + id]: key },
  });
  const before = await bob.ok("POST", "/config/ops", setProvider("personal"));
  assert.equal(before.config.mcpServers.filter(s => s.defaultSearch).length, 2);
  const checkPersonal = async () => {
    const state = await bob.ok("GET", "/config");
    assert.equal(state.org, null);
    assert.deepEqual(state.config.providers, before.config.providers);
    assert.deepEqual(state.config.services, before.config.services);
    assert.deepEqual(state.config.mcpServers, before.config.mcpServers);
    assert.deepEqual(state.secretKeys, before.secretKeys);
  };
  const query = { id, baseURL: provider(id, "").baseURL };
  assert.deepEqual((await bob.ok("POST", "/config/models", query)).models, ["alpha", "beta"]);
  assert.equal((await bob.no("POST", "/config/models", { ...query, baseURL: "https://invalid.test" })).status, 409);
  const rooms = [];
  llmAuth.length = 0;
  for (const key of ["company-a", "company-b"]) {
    const { org } = await alice.ok("POST", "/orgs", { name: key });
    const O = "/o/" + org.id;
    const { code } = await alice.ok("POST", O + "/invite-links", { role: "member", days: 1, maxUses: 1 });
    await bob.ok("POST", "/orgs/join", { code });
    await alice.ok("PUT", O + "/policies", { membersOwnProviders: "off" });
    const space = await alice.ok("POST", O + "/spaces", { name: "room" });
    const path = O + "/spaces/" + space.id;
    await alice.ok("POST", path + "/access", { version: 1, subject: "*", role: "editor" });
    // A space administrator is not an organization administrator.
    if (key==="company-a") {
      const roster=await alice.ok("GET",O+"/members");
      const peer=roster.find(m=>m.role==="member").userId;
      await alice.ok("POST",O+"/groups",{name:"Private roster"});
      await alice.ok("POST",path+"/access",{version:2,subject:"u:"+peer,role:"admin"});
      assert.ok((await bob.ok("GET",path)).groups.length);
      await alice.ok("PUT",O+"/policies",{directory:"private"});
      const restricted=await bob.ok("GET",path);
      assert.equal(restricted.role,"admin");
      for (const field of ["members","groups"]) assert.deepEqual(restricted[field],[]);
      assert.deepEqual(restricted.grants,[{subject:"*",role:"editor"}]);
      assert.equal((await bob.no("POST",path+"/access",{version:restricted.version,subject:"u:unknown",role:"reader"})).status,403);
      const full=await alice.ok("GET",path);
      assert.ok(full.groups.length && full.grants.some(g=>g.subject==="u:"+peer));
      await alice.ok("PUT",O+"/policies",{directory:"all"});
    }
    const chat = await alice.ok("POST", path + "/create", { kind: "chat", title: "chat" });
    const ask = path + "/ask/" + chat.id;
    // 审计日志：空间显示空间名；空间里的内容只显示所在空间名，不透露标题
    const named = await alice.ok("GET", `${O}/audit?limit=20`);
    assert.equal(named.find((a) => a.action === "space.create" && a.target === space.id)?.targetName, "room");
    assert.equal(named.find((a) => a.action === "space.create.chat" && a.target === chat.id)?.targetName, "room");
    for (const kind of ["openaiTTS","appleTTS"]) {
      const item={id:uuid(),kind,name:"voice"};
      assert.equal((await alice.no("POST",O+"/config/ops",{baseRev:0,ops:[{op:"put",coll:"services",item}]})).status,403);
    }
    await bob.ok("POST",ask,{text:"personal by default"});
    assert.equal(llmAuth.pop(),"Bearer personal");
    await alice.ok("PUT", O+"/policies",{apiMode:"separate"});
    assert.equal((await bob.no("POST", ask, { text: "no fallback" })).status, 409);
    assert.equal(llmAuth.length, 0);
    await alice.ok("POST", O + "/config/ops", { baseRev: (await alice.ok("GET",O+"/config")).rev, ...setProvider(key) });
    const params = { ...query, baseRev: (await alice.ok("GET",O+"/config")).rev };
    assert.equal((await bob.no("POST", O + "/config/models", params)).status, 403);
    assert.equal((await alice.no("POST", O + "/config/models", { ...params, baseRev: -1 })).status, 409);
    assert.deepEqual((await alice.ok("POST", O + "/config/models", params)).models, ["alpha", "beta"]);
    await checkPersonal();
    await alice.ok("POST",path+"/create",{kind:"note",title:"MULTI-PROBE",text:"VISIBLE-"+key});
    rooms.push({ O, ask, key });
  }
  assert.deepEqual(probes, ["Bearer personal", "Bearer company-a", "Bearer company-b"]);
  await Promise.all(rooms.map(({ ask }) => bob.ok("POST", ask, { text: "team" })));
  assert.deepEqual(llmAuth.sort(), ["Bearer company-a", "Bearer company-b"]);
  for (const { O } of rooms) {
    const report = await waitFor("team usage", async () => {
      const usage = await alice.ok("GET", O + "/usage");
      return usage.total.runs && usage;
    });
    assert.deepEqual(report.total, { runs: 1, inputTokens: 120, outputTokens: 7 });
    assert.equal(report.byUser[0].userId, "lt-bob");
  }
  // Preset presence and isolation were checked above. This credential check
  // must only reach our mock model, even when the public MCPs are offline.
  await bob.ok("POST", "/config/ops", { ops: [{ op: "settings", patch: { disabledBuiltins: ["search"] } }] });
  await alice.ok("PUT", rooms[0].O+"/policies",{apiMode:"free"});
  const hidden=await alice.ok("POST",rooms[0].O+"/spaces",{name:"private"});
  await alice.ok("POST",rooms[0].O+"/spaces/"+hidden.id+"/create",{kind:"note",title:"MULTI-PROBE hidden",text:"HIDDEN-PROBE"});
  const staffOnly=await bob.ok("POST",rooms[0].O+"/spaces",{name:"staff-only"});
  assert.equal((await alice.no("POST",rooms[0].O+"/spaces/"+staffOnly.id+"/knowledge/"+staffOnly.id,
    {text:"MULTI-PROBE",scope:"current"})).status,404);
  dailySearch=[];
  llmAuth.length=0;
  const conv = uuid();
  await bob.ok("POST", "/conversations", { id: conv });
  await bob.ok("POST", "/conversations/" + conv + "/send", { message: { id: uuid(), role: "user", text: "个人 MULTI-PROBE", createdAt: Date.now() } });
  await waitFor("multi-org personal search", () => dailySearch.length>=2);
  assert.ok(llmAuth.includes("Bearer personal"));
  assert.ok(dailySearch[0].tools.some(t=>t.function.name==="company_search"));
  const content=dailySearch[1].messages.at(-1).content;
  assert.match(content,/VISIBLE-company-a/);
  assert.doesNotMatch(content,/HIDDEN-PROBE|VISIBLE-company-b/);
  dailySearch=undefined;
  await bob.ok("POST",rooms[0].O+"/spaces/"+staffOnly.id+"/access",{version:1,subject:"u:lt-alice",role:"owner"});
  for (const { O, ask } of rooms) {
    assert.equal((await alice.ok("GET", O + "/usage")).total.runs, 1);
    await bob.ok("DELETE", O + "/members/me");
    assert.equal((await bob.no("POST", ask, { text: "revoked" })).status, 404);
    await checkPersonal();
  }
  const founder = tokenUser("founder", TOKEN);
  const community = "/orgs/community";
  assert.ok(!(await bob.ok("GET","/orgs")).communityAvailable);
  assert.equal((await bob.no("POST",community,{})).status,404);
  assert.equal((await new User("anonymous").no("POST",community,{})).status,401);
  assert.equal((await founder.ok("GET","/orgs")).canCreateKnowledge,true);
  assert.equal((await alice.no("POST","/orgs",{knowledge:true})).status,403);
  assert.equal((await alice.no("POST","/orgs",{name:"Ardelva　 KNOwledge"})).status,403);
  assert.equal((await alice.no("PATCH",rooms[0].O,{name:"Ardelva Knowledge"})).status,403);
  assert.equal((await alice.no("POST","/orgs",{name:"Ardelva　COMMUNITY"})).status,403);
  const {org} = await founder.ok("POST","/orgs",{knowledge:true});
  assert.equal(org.name,"Ardelva Community");
  assert.equal((await founder.ok("GET","/orgs")).orgs.find(o=>o.id===org.id).name,org.name);
  assert.equal((await founder.ok("POST","/orgs",{knowledge:true})).org.id,org.id);
  const K = "/o/"+org.id;
  assert.equal((await founder.no("PATCH",K,{name:"Other"})).status,403);
  assert.equal((await alice.no("GET",K+"/spaces")).status,404);
  const discovery = await bob.ok("GET","/orgs");
  assert.equal(discovery.communityAvailable,true);
  for (const invalid of [null, [], "invalid"]) {
    assert.equal((await bob.no("POST","/orgs/identity",invalid)).status,400);
    assert.equal((await bob.no("POST",community,invalid)).status,400);
  }
  assert.ok(!discovery.orgs.some(x=>x.id===org.id));
  assert.ok(!(await founder.ok("GET","/orgs")).communityAvailable);
  assert.equal((await founder.ok("POST",community,{})).org.role,"owner");
  for(const invalid of [{orgId:rooms[0].O.slice(3)},{role:"admin"},{userId:"lt-alice"}])
    assert.equal((await bob.no("POST",community,invalid)).status,400);
  assert.equal((await bob.no("GET",rooms[0].O)).status,404);
  const joins=await Promise.all([1,2].map(()=>bob.ok("POST",community,{})));
  for(const result of joins) assert.deepEqual(result.org,{...org,role:"member"});
  const joined=await bob.ok("GET","/orgs");
  assert.ok(!joined.communityAvailable);
  assert.equal(joined.orgs.filter(x=>x.id===org.id).length,1);
  assert.equal((await founder.ok("GET",K+"/audit")).filter(a=>a.action==="member.join" && a.detail==="member · community").length,1);
  assert.equal((await alice.no("GET",K)).status,404);
  assert.equal((await bob.no("GET",K+"/config")).status,403);
  const roster=await founder.ok("GET",K+"/members");
  const owner=roster.find(u=>u.role==="owner").userId;
  const reader=roster.find(u=>u.role==="member").userId;
  const contacts=K+"/contacts",channels=K+"/im/channels";
  const dm={kind:"dm",peerUserId:owner};
  const policy=(await bob.ok("GET",contacts)).policy;
  assert.deepEqual(policy,{directory:"private",directMessages:"consent",calls:"consent"});
  assert.deepEqual((await bob.ok("GET",K+"/members")).map(m=>m.userId),[reader]);
  assert.equal((await bob.no("PUT",K+"/policies",{directory:"all"})).status,403);
  assert.equal((await founder.no("PUT",K+"/policies",{calls:"oops"})).status,400);
  assert.equal((await bob.no("POST",contacts,{action:"find",query:owner})).status,404);
  assert.equal((await bob.no("POST",channels,dm)).status,403);
  assert.equal((await bob.no("POST",channels,{kind:"group",name:"bypass",memberIds:[owner]})).status,403);
  assert.deepEqual((await bob.ok("GET",channels)).onlineUserIds,[]);
  const code=(await founder.ok("POST",contacts,{action:"code"})).code;
  const request={action:"request",query:code,kind:"directMessages"};
  const pending=await bob.ok("POST",contacts,request);
  const consentId=pending.contacts[0].id;
  assert.equal((await bob.no("POST",contacts,request)).status,409);
  assert.equal((await bob.no("POST",contacts,{action:"accept",id:consentId})).status,403);
  await founder.ok("POST",contacts,{action:"accept",id:consentId});
  const channel=channels+"/"+(await bob.ok("POST",channels,dm)).channel.id;
  await bob.ok("POST",channel+"/messages",{content:"approved",clientMsgId:"approved-one"});
  const startCall=()=>bob.no("POST",channel+"/meetings",{kind:"direct_audio"});
  assert.equal((await startCall()).status,403);
  const calls=await bob.ok("POST",contacts,{...request,kind:"calls"});
  const callId=calls.contacts.find(x=>x.kind==="calls").id;
  await founder.ok("POST",contacts,{action:"accept",id:callId});
  assert.equal((await startCall()).status,503); // approved, no LiveKit configured
  await founder.ok("POST",contacts,{action:"revoke",id:consentId});
  assert.equal((await bob.no("POST",channel+"/messages",{content:"blocked",clientMsgId:"approved-two"})).status,403);
  assert.equal((await bob.no("POST",contacts,request)).status,409);
  await founder.ok("POST",contacts,{action:"unblock",id:consentId});
  const retry=await bob.ok("POST",contacts,request);
  await founder.ok("POST",contacts,{action:"decline",id:retry.contacts.find(x=>x.kind==="directMessages").id});
  await founder.ok("PUT",K+"/policies",{directory:"lookup",directMessages:"off"});
  assert.equal((await bob.ok("POST",contacts,{action:"find",query:owner})).found.userId,owner);
  assert.equal((await bob.ok("GET",K+"/members")).length,1);
  assert.equal((await bob.no("POST",channels,dm)).status,403);
  await bob.ok("POST",channels,{...dm,forCall:true});
  await founder.ok("PUT",K+"/policies",{directory:"all",directMessages:"allow"});
  assert.equal((await bob.ok("GET",K+"/members")).length,2);
  await founder.ok("PUT",K+"/policies",policy);
  await bob.ok("DELETE",K+"/members/me");
  assert.equal((await bob.no("GET",K+"/spaces")).status,404);
  assert.equal((await bob.ok("GET","/orgs")).communityAvailable,true);
  assert.equal((await bob.ok("POST",community,{})).org.role,"member");
  assert.deepEqual((await bob.ok("GET",contacts)).contacts,[]);
  assert.equal((await startCall()).status,403);
  const {spaces} = await bob.ok("GET",K+"/spaces");
  assert.equal(spaces.length,1);
  assert.equal(spaces[0].role,"reader");
  assert.equal(spaces[0].category,"common");
  assert.equal(spaces[0].name,"Ardelva Knowledge");
  const path=K+"/spaces/"+spaces[0].id;
  const {items,people}=await bob.ok("GET",path);
  assert.deepEqual(people.map(p=>p.id),[reader]);
  assert.equal(items.length,1);
  assert.match(JSON.stringify(await bob.ok("GET",path+"/detail/"+items[0].id)),/使用指南/);
  assert.equal((await bob.no("POST",path+"/create",{kind:"note",title:"x"})).status,403);
  assert.equal((await bob.no("POST",path+"/save/"+items[0].id,{text:"x",rev:1})).status,403);
  assert.equal((await founder.no("POST",path+"/access",{subject:"*",role:"editor",version:1})).status,403);
  const queryPath = path+"/knowledge/"+spaces[0].id;
  const question = {text:"Ardelva Knowledge 使用指南",scope:"current"};
  const configPath=K+"/config/ops";
  const cfg=await founder.ok("GET",K+"/config");
  assert.equal(Object.keys(cfg.community.modes).length,6);
  assert.ok(Object.values(cfg.community.modes).every(v=>v==="server"));
  assert.equal(cfg.config.providers.length,0);
  assert.equal((await founder.ok("GET",K)).policies.apiMode,"free");
  assert.equal((await alice.no("POST",rooms[0].O+"/config/ops",{baseRev:(await alice.ok("GET",rooms[0].O+"/config")).rev,modes:{chat:"server"}})).status,400);
  assert.equal(cfg.community.names.chat,"Community-test");
  assert(!JSON.stringify(cfg).includes("deployment-test-key"));
  assert.equal((await bob.no("POST",configPath,{baseRev:0,modes:{chat:"off"}})).status,403);
  assert.equal((await founder.no("POST",configPath,{baseRev:0,modes:{invalid:"off"}})).status,400);
  assert.equal((await founder.no("POST",configPath,{baseRev:0,modes:{chat:"personal"}})).status,400);
  llmAuth.length=0;
  await bob.ok("POST",queryPath,question);
  assert.deepEqual(llmAuth,["Bearer personal"]);
  await founder.ok("PUT",K+"/policies",{apiMode:"separate"});
  llmAuth.length=0;
  await bob.ok("POST",queryPath,question);
  assert.deepEqual(llmAuth,["Bearer deployment-test-key"]);
  const serviceAudit = async () => (await founder.ok("GET",K+"/audit?limit=100"))
    .filter(a => ["policy.change","config.change"].includes(a.action));
  const disabled = await founder.ok("POST",configPath,{baseRev:1,modes:{chat:"off",search:"server"}});
  const repeated = await founder.ok("POST",configPath,{baseRev:2,modes:{chat:"off"}});
  assert.deepEqual(repeated, disabled);
  assert.deepEqual((await serviceAudit()).map(a=>[a.action,a.detail]), [
    ["policy.change","chat: server → off"],
    ["policy.change","apiMode: free → separate"],
    ["policy.change","directory: all → private；directMessages: allow → consent"],
    ["policy.change","directory: lookup → all；directMessages: off → allow"],
    ["policy.change","directory: private → lookup；directMessages: consent → off"],
  ]);
  assert.equal((await founder.no("POST",configPath,{baseRev:1,modes:{chat:"server"}})).status,409);
  assert.equal((await bob.no("POST",queryPath,question)).status,409);
  await founder.ok("POST",configPath,{baseRev:2,modes:{chat:"custom"},...setProvider("curated")});
  const audit = await serviceAudit();
  assert.equal(audit.filter(a=>a.action==="config.change").length,1);
  assert.ok(audit.some(a=>a.action==="policy.change" && a.detail==="chat: off → custom"));
  llmAuth.length=0;
  const answer=await bob.ok("POST",queryPath,question);
  assert.deepEqual(llmAuth,["Bearer curated"],JSON.stringify(answer));
  await founder.ok("POST",configPath,{baseRev:3,modes:{chat:"server"}});
  await bob.ok("POST",queryPath,question);
  await founder.ok("POST",configPath,{baseRev:4,modes:{chat:"custom"}});
  await bob.ok("POST",queryPath,question);
  assert.deepEqual(llmAuth,["Bearer curated","Bearer deployment-test-key","Bearer curated"]);
  await checkPersonal();
  log("knowledge organization: reservation, reader access and organization credentials ok");
  await founder.ok("PATCH",K+"/members/lt-bob",{role:"admin"});
  const capped=await bob.ok("GET",path);
  assert.equal(capped.role,"reader");
  assert.equal(capped.manager,false);
  assert.equal(capped.readOnlyKnowledge,true);
  assert.equal((await bob.ok("GET",path+"/detail/"+items[0].id)).canDictate,false);
  assert.equal((await bob.no("POST",path+"/create",{kind:"note",title:"admin write"})).status,403);
  await founder.ok("PATCH",K+"/members/lt-bob",{role:"member"});
  const endpoint=K+"/identity";
  const state = await founder.ok("GET",endpoint);
  assert.deepEqual(state.issuers,[ISSUER]);
  assert.equal((await bob.no("GET",endpoint)).status,403);
  const settings={kind:"logto",issuer:ISSUER,clientId:CLIENT_ID,secret:CLIENT_SECRET,revision:state.revision};
  assert.equal((await bob.no("PUT",endpoint,settings)).status,403);
  assert.equal((await founder.no("PUT",endpoint,{...settings,issuer:"https://unknown.test/oidc"})).status,400);
  const first=await founder.ok("PUT",endpoint,settings);
  assert.ok(!JSON.stringify(first).includes(CLIENT_SECRET));
  assert.equal((await founder.no("PUT",endpoint,settings)).status,409);
  const google={kind:"google",clientId:"testing",secret:"testing-secret",domain:"example.com",revision:first.revision};
  const second=await founder.ok("PUT",endpoint,google);
  assert.equal(second.providers.length,2);
  await founder.ok("POST",K+"/invites",{emails:[ALICE.email],role:"member"});
  const {orgId,inviteId} = (await alice.ok("GET","/orgs")).invites.find(i=>i.orgId===org.id);
  const invitation={orgId,inviteId};
  assert.equal((await bob.no("POST","/orgs/identity",invitation)).status,403);
  assert.equal((await alice.no("POST","/orgs/accept",invitation)).status,403);
  const list=await alice.ok("POST","/orgs/identity",invitation);
  assert.deepEqual(list.providers.map(p=>p.kind),["logto","google"]);
  const g = await alice.ok("POST","/orgs/identity",{...invitation,kind:"google"});
  assert.equal(new URL(g.url).origin,"https://accounts.google.com");
  assert.equal(new URL(g.url).searchParams.get("hd"),"example.com");
  const authorize=async(user,invite,profile)=>{
    const result=await user.ok("POST","/orgs/identity",{...invite,kind:"logto"});
    const url=new URL(result.url);
    assert.equal(url.searchParams.get("redirect_uri"),BASE+"/auth/org/logto/callback");
    assert.equal(url.searchParams.get("code_challenge_method"),"S256");
    currentUser=profile;
    const r=await fetch(url,{redirect:"manual"});
    const dest=new URL(r.headers.get("location"));
    assert.equal(dest.searchParams.get("state"),result.state);
    assert.equal((await fetch(dest)).status,200);
    return {state:result.state,authorizationCode:dest.searchParams.get("code")};
  };
  const wrong=await authorize(alice,invitation,BOB);
  assert.equal((await alice.no("POST","/orgs/accept",{...invitation,proof:wrong})).status,403);
  const stale=await authorize(alice,invitation,ALICE);
  await founder.ok("PUT",endpoint,{revision:second.revision,kind:"google",remove:true});
  assert.equal((await alice.no("POST","/orgs/accept",{...invitation,proof:stale})).status,403);
  const proof=await authorize(alice,invitation,ALICE);
  const link=await founder.ok("POST",K+"/invite-links",{role:"member",maxUses:1});
  assert.equal((await alice.no("POST","/orgs/join",{code:link.code,proof})).status,403);
  await alice.ok("POST","/orgs/accept",{...invitation,proof});
  const visitor=new User("community");
  const visitorProfile={...BOB,sub:"visitor",email:"visitor@example.org"};
  await visitor.login(visitorProfile);
  assert.equal((await visitor.no("POST",community,{})).status,403);
  assert.equal((await visitor.no("GET",K)).status,404);
  const workProof=await authorize(visitor,{community:true},visitorProfile);
  assert.equal((await visitor.no("POST","/orgs/join",{code:link.code,proof:workProof})).status,403);
  assert.equal((await visitor.ok("POST",community,{proof:workProof})).org.role,"member");
  assert.ok(!(await visitor.ok("GET",K+"/members")).some(m=>m.userId==="lt-alice" && m.email));
  assert.equal((await visitor.no("POST",path+"/create",{kind:"note",title:"blocked"})).status,403);
  const other=new User("other");
  await other.login(DAVE);
  const join={code:link.code};
  assert.equal((await other.no("POST","/orgs/join",join)).status,403);
  const duplicate=await authorize(other,join,ALICE);
  assert.equal((await other.no("POST","/orgs/join",{...join,proof:duplicate})).status,403);
  assert.equal((await other.no("POST","/orgs/join",{...join,proof:duplicate})).status,403);
  await other.ok("POST","/orgs/join",{...join,proof:await authorize(other,join,DAVE)});
  assert.equal((await other.ok("GET",K)).role,"member");
  await founder.ok("DELETE",K+"/members/lt-bob");
  assert.equal((await bob.no("POST",community,{})).status,403);
  assert.equal((await bob.no("POST","/orgs/identity",{community:true})).status,403);
  await founder.ok("POST",K+"/invites",{emails:[BOB.email],role:"member"});
  const removed=(await bob.ok("GET","/orgs")).invites.find(i=>i.orgId===org.id);
  const blocked=await bob.no("POST","/orgs/identity",{orgId:org.id,inviteId:removed.inviteId,kind:"logto"});
  assert.equal(blocked.status,403);
  assert.match(blocked.error,/恢复成员资格/);
  assert.equal((await bob.no("GET",path)).status,404);
  assert.equal((await bob.no("POST",queryPath,question)).status,403);
  await checkPersonal();
  log("organization identity: discovery, challenge, binding, expiry and revocation ok");
  log("separate providers, same UUID, allowlist, usage, search defaults and departure ok");
}

// MARK: 未验证的请求不建立账号

/// 默认组织没有指定 owner 时，第一个加入的人成为 owner。带着格式正确但从未签发过的令牌到达的请求
/// 不能留下账号，也不能触发加入默认组织，否则任何人都能抢在管理员之前成为 owner，或者灌入假成员。
async function unverifiedRound() {
  const fake = (id) => `${id}~AAAAAAAAAAAAAAAAAAAAAA~BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB`;
  const bearer = (id) => ({ authorization: `Bearer ${fake(id)}` });
  for (const path of ["/api/me", "/api/config", "/api/orgs", "/api/conversations"]) {
    assert.equal((await fetch(BASE + path, { headers: bearer("ghost-api") })).status, 401, path);
  }
  assert.equal((await fetch(`${BASE}/api/ws?token=${encodeURIComponent(fake("ghost-ws"))}`)).status, 401);
  let r = await fetch(BASE + "/auth/redeem", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: fake("ghost-redeem"), verifier: "v".repeat(43) }) });
  assert.equal(r.status, 400);
  r = await fetch(`${BASE}/auth/handoff?code=${encodeURIComponent(fake("ghost-handoff"))}`, { redirect: "manual" });
  assert.equal(r.status, 400);
  r = await fetch(BASE + "/auth/logout", { method: "POST", headers: bearer("ghost-logout") });
  assert.equal(r.status, 200);
  // 后台维护在请求之后几秒运行：等它有机会执行
  await new Promise((done) => setTimeout(done, 8000));

  // 第一位真正登录的人才是默认组织的 owner，成员里只有他
  const tester = tokenUser("tester", TOKEN);
  const orgs = await tester.ok("GET", "/orgs");
  assert.equal(orgs.orgs.length, 1);
  assert.equal(orgs.orgs[0].role, "owner");
  const O = `/o/${orgs.orgs[0].id}`;
  assert.deepEqual((await tester.ok("GET", `${O}/members`)).map((m) => m.userId), ["tester"]);
  // 再来一批未验证的请求，成员仍然不变
  await fetch(BASE + "/api/me", { headers: bearer("ghost-late") });
  await new Promise((done) => setTimeout(done, 7000));
  assert.deepEqual((await tester.ok("GET", `${O}/members`)).map((m) => m.userId), ["tester"]);
  log("unverified requests ok");
}

async function main() {
  await new Promise((r) => idp.listen(IDP_PORT, r));
  await new Promise((r) => llm.listen(LLM_PORT, r));
  if (process.argv.includes("--unverified")) {
    const only = await startServer(["DEFAULT_ORG=示例公司"]);
    try { await unverifiedRound(); } catch (e) { console.error(only.out.slice(-4000)); throw e; } finally { await stop(only); }
    return log("ALL PASSED");
  }
  // 云端模拟部署显式指定个人默认模型，私有化部署仍不预置模型。
  let st = await startServer(["ORG_SERVICE_MODE=managed","SERVER_DEFAULT_ADMINS=tester", `DEFAULT_LLM_BASE_URL=http://127.0.0.1:${LLM_PORT}/v1`]);
  try {
    log("round 1: legacy managed accounts");
    await cloudRound();
  } catch (e) { console.error(st.out.slice(-4000)); throw e; } finally { await stop(st); }
  st = await startServer(["ORG_SERVICE_MODE=managed", "DEFAULT_ORG=示例公司", "DEFAULT_ORG_OWNER=tester", "ALLOWED_EMAIL_DOMAINS=example.com"]);
  try {
    log("round 2: selfhost default org");
    await selfhostRound();
  } catch (e) { console.error(st.out.slice(-4000)); throw e; } finally { await stop(st); }
  st = await startServer(["SERVER_DEFAULT_ADMINS=tester", "ORG_CREATE=allowlist", "ORG_CREATORS=lt-alice,lt-bobby", "ORG_SERVICE_MODE=separate",
    "DEFAULT_SEARCH_MCP=on", "SERVER_CHAT_API_KEY=deployment-test-key",
    "SERVER_DEFAULTS="+JSON.stringify({chat:{model:"Community-test",baseURL:`http://127.0.0.1:${LLM_PORT}/v1`},search:{kind:"free"}}),
    `DEFAULT_LLM_BASE_URL=http://127.0.0.1:${LLM_PORT}/v1`]);
  try {
    await separateRound();
  } catch (e) { console.error(st.out.slice(-2000)); throw e; } finally { await stop(st); }
  st = await startServer(["DEFAULT_ORG=示例公司"]);
  try {
    log("round 4: unverified requests");
    await unverifiedRound();
  } catch (e) { console.error(st.out.slice(-4000)); throw e; } finally { await stop(st); }
  log("ALL PASSED");
}

main().then(() => { idp.close(); llm.close(); process.exit(0); }, (e) => { console.error(e); process.exit(1); });
