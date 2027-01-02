// 登录与按用户同步的端到端测试：本地 wrangler dev + 模拟的 OIDC 身份服务器（行为与 Logto 一致：ES384 签名的 ID Token）
// 用法：node test/auth-e2e.mjs
import http from "node:http";
import { testWorkspace, spawnTestServer } from "./workspace.mjs";
import { generateKeyPairSync, createHash, sign, randomBytes } from "node:crypto";
import assert from "node:assert/strict";

const demo = process.argv.includes("--demo");
const IDP_PORT = demo ? 18952 : 18951;
const WORKER_PORT = demo ? 18798 : 18797;
const BASE = `http://127.0.0.1:${WORKER_PORT}`;
const ISSUER = `http://127.0.0.1:${IDP_PORT}/oidc`;
const CLIENT_ID = "ardelva-test", CLIENT_SECRET = "s3cret-for-tests";
const LEGACY = "legacy-token-xyz";
const log = (...a) => console.log("[auth-e2e]", ...a);
const b64url = (b) => Buffer.from(b).toString("base64url");

// MARK: 模拟 IdP

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-384" });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "ES384", use: "sig" };
let currentUser = { sub: "alice01", email: "alice@example.com", name: "Alice" };
const codes = new Map();
let redirectToken = false, followedTokenRedirect = false;

function idToken(claims) {
  const h = b64url(JSON.stringify({ alg: "ES384", kid: "k1", typ: "JWT" }));
  const p = b64url(JSON.stringify(claims));
  const sig = sign("sha384", Buffer.from(`${h}.${p}`), { key: privateKey, dsaEncoding: "ieee-p1363" });
  return `${h}.${p}.${b64url(sig)}`;
}

const idp = http.createServer((req, res) => {
  const url = new URL(req.url, ISSUER);
  if (url.pathname === "/oidc/.well-known/openid-configuration") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({
      issuer: ISSUER, authorization_endpoint: `${ISSUER}/auth`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks`,
    }));
  }
  if (url.pathname === "/oidc/jwks") { res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ keys: [jwk] })); }
  if (url.pathname === "/oidc/auth") {
    // 「用户已登录」：直接带授权码回跳
    const q = url.searchParams;
    assert.equal(q.get("client_id"), CLIENT_ID);
    assert.equal(q.get("code_challenge_method"), "S256");
    const code = b64url(randomBytes(16));
    codes.set(code, { user: currentUser, nonce: q.get("nonce"), challenge: q.get("code_challenge"), redirect: q.get("redirect_uri") });
    res.writeHead(302, { location: `${q.get("redirect_uri")}?code=${code}&state=${encodeURIComponent(q.get("state"))}` });
    return res.end();
  }
  if (url.pathname === "/oidc/unexpected") followedTokenRedirect = true;
  if (url.pathname === "/oidc/token" && req.method === "POST") {
    if (redirectToken) {
      res.writeHead(307, { location: ISSUER + "/unexpected" });
      return res.end();
    }
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const f = new URLSearchParams(body);
      const basic = Buffer.from((req.headers.authorization ?? "").replace("Basic ", ""), "base64").toString();
      const c = codes.get(f.get("code"));
      codes.delete(f.get("code"));
      const ok = basic === `${CLIENT_ID}:${CLIENT_SECRET}` && c && c.redirect === f.get("redirect_uri")
        && b64url(createHash("sha256").update(f.get("code_verifier") ?? "").digest()) === c.challenge;
      res.setHeader("content-type", "application/json");
      if (!ok) { res.statusCode = 400; return res.end(JSON.stringify({ error: "invalid_grant" })); }
      const now = Math.floor(Date.now() / 1000);
      res.end(JSON.stringify({
        access_token: "opaque", token_type: "Bearer",
        id_token: idToken({ iss: ISSUER, aud: CLIENT_ID, sub: c.user.sub, email: c.user.email, email_verified: c.user.email_verified, name: c.user.name, nonce: c.nonce, iat: now, exp: now + 3600 }),
      }));
    });
    return;
  }
  res.statusCode = 404;
  res.end();
});

// MARK: 辅助

class Browser {
  constructor() { this.jar = {}; }
  cookieHeader() { return Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join("; "); }
  take(res) {
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [kv, ...attrs] = c.split(";");
      const [k, v] = kv.split("=");
      if (attrs.some((a) => /max-age=0/i.test(a.trim()))) delete this.jar[k.trim()];
      else this.jar[k.trim()] = v;
    }
  }
  async get(url, extra = {}) {
    const r = await fetch(url, { redirect: "manual", headers: { cookie: this.cookieHeader(), ...extra } });
    if (url.startsWith(BASE)) this.take(r);
    return r;
  }
  /// 提交跳转确认页上的表单
  async confirm(page, extra = {}) {
    const html = await page.text();
    const field = (n) => new RegExp(`name="${n}" value="([^"]*)"`).exec(html)?.[1];
    const r = await fetch(BASE + "/auth/handoff", {
      method: "POST", redirect: "manual", headers: { cookie: this.cookieHeader(), "content-type": "application/x-www-form-urlencoded", ...extra },
      body: new URLSearchParams({ code: field("code") ?? "", nonce: field("nonce") ?? "" }),
    });
    this.take(r);
    return r;
  }
  /// 从 /auth/login 开始一路跟随跳转（只在 Worker 域名上带 cookie），返回最后一个指向外部的跳转
  async login(path) {
    let url = BASE + path;
    for (let i = 0; i < 6; i++) {
      const r = await this.get(url);
      if (r.status !== 302) return r;
      const loc = r.headers.get("location");
      if (loc.startsWith("ardelva://")) return r;
      url = new URL(loc, url).toString();
      if (url.startsWith(BASE) && !url.includes("/auth/")) return r;
    }
    throw new Error("跳转太多");
  }
  api(method, path, body, headers = {}) {
    return fetch(BASE + "/api" + path, {
      method, redirect: "manual",
      headers: { cookie: this.cookieHeader(), "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
}

const bearer = (token) => ({
  api: (method, path, body) => fetch(BASE + "/api" + path, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }),
});

async function iosLogin(name = "测试 iPhone", verifierOverride, client = "ios", b = new Browser()) {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const r = await b.login(`/auth/login?client=${client}&challenge=${challenge}&device=${encodeURIComponent(name)}`);
  const loc = r.headers.get("location");
  assert.match(loc, /^ardelva:\/\/auth\?code=/);
  const code = new URL(loc).searchParams.get("code");
  const red = await fetch(BASE + "/auth/redeem", { method: "POST", body: JSON.stringify({ code, verifier: verifierOverride ?? verifier, name, ...(client === "mac" ? { platform: "mac" } : {}) }) });
  return { status: red.status, body: await red.json() };
}

function socket(headers, query = "") {
  return new Promise((ok, bad) => {
    const ws = new WebSocket(`ws://127.0.0.1:${WORKER_PORT}/api/ws${query}`, { headers });
    const events = [];
    ws.onmessage = (e) => events.push(JSON.parse(e.data));
    ws.onopen = () => ok({ ws, events, closed: new Promise((r) => (ws.onclose = (e) => r(e.code))) });
    ws.onerror = bad;
  });
}
const waitFor = async (pred, ms = 8000) => {
  const t = Date.now();
  while (Date.now() - t < ms) { const v = await pred(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error("等待超时");
};
const uuid = () => crypto.randomUUID().toUpperCase();
const provider = (id, name) => ({ id, name, format: "openai", baseURL: "http://127.0.0.1:1/v1", model: "m", maxTokens: 1000, stream: true,
  extraHeaders: "", anthropicVersion: "", authStyle: "bearer", thinkingSummary: false, effort: "", refusalFallback: false, serverWebSearch: false });

// MARK: 测试

async function main() {
  await new Promise((r) => idp.listen(IDP_PORT, r));
  const cwd = testWorkspace([
    ...(process.env.ARDELVA_TEST_RUNTIME === "node" ? ["DEFAULT_LLM_BASE_URL=https://models.example.test/v1"] : []),
    `AUTH_TOKENS={"${LEGACY}":"tester"}`, "MASTER_KEY=local-master-key", "DEFAULT_SEARCH_MCP=off",
    `OIDC_ISSUER=${ISSUER}`, `OIDC_CLIENT_ID=${CLIENT_ID}`, `OIDC_CLIENT_SECRET=${CLIENT_SECRET}`,
    ...(demo?["ORG_INTERNAL_AI_URLS=http://127.0.0.1:18953/v1","DEMO_SSO=on","DEMO_PERSONAL_SYNC_DOMAINS=ardelva.com","ALLOW_PUBLIC_LINKS=1","ALLOW_PRIVATE_HOSTS=127.0.0.1","ORG_SINGLE=on","ORG_SERVICE_MODE=separate","ORG_CREATE=allowlist","ORG_CREATORS=tester","PERSONAL_STORAGE=sync"]:[]),
    `USER_ALIASES={"old-owner":"tester"}`,
  ].join("\n") + "\n");
  let out = "";
  const dev = spawnTestServer(cwd, WORKER_PORT);
  dev.stdout.on("data", (d) => (out += d));
  dev.stderr.on("data", (d) => (out += d));
  try {
    for (let i = 0; ; i++) {
      try { if ((await fetch(BASE + "/api/health")).ok) break; } catch { /* 还没启动 */ }
      if (i > 60) throw new Error("worker 没有启动");
      await new Promise((r) => setTimeout(r, 1000));
    }
    assert.equal((await (await fetch(BASE + "/api/health")).json()).login, "oidc");
    log("worker up");
    // 令牌端点重定向不能转发授权码、PKCE 校验值或客户端密钥。
    redirectToken = true;
    try {
      const denied = new Browser();
      assert.equal((await denied.login("/auth/login")).status, 400);
      assert.ok(!denied.jar.ardelva_session);
      assert.equal(followedTokenRedirect, false);
    } finally { redirectToken = false; }

    if(demo){
      currentUser={...currentUser,sub:"old-owner"};
      return await (await import("./demo-sso.mjs")).testDemo(BASE,LEGACY,user=>{currentUser=user;},async (client="ios") => {
        const safari = new Browser();
        await safari.login("/auth/login");
        const cookie = safari.jar.ardelva_session;
        assert.ok(cookie);
        const bad = await iosLogin("iPhone", "wrong-verifier-wrong-verifier-wrong-verifier");
        assert.equal(bad.status, 400);
        const ios = await iosLogin(client, undefined, client, safari);
        assert.equal(ios.status, 200);
        assert.equal(safari.jar.ardelva_session, cookie);
        return bearer(ios.body.token);
      });
    }

    // 1. 网页登录
    const web = new Browser();
    let r = await web.login("/auth/login?return=/c/abc");
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("location"), "/c/abc");
    assert.ok(web.jar.ardelva_session, "应设置会话 cookie");
    assert.ok(!web.jar.ardelva_oidc, "登录状态 cookie 应清除");
    const me = await (await web.api("GET", "/me")).json();
    assert.equal(me.userId, "lt-alice01");
    assert.equal(me.runtime, process.env.ARDELVA_TEST_RUNTIME === "node" ? "node" : "workerd");
    assert.equal(me.capabilities.serverAdmin, false);
    assert.equal(me.capabilities.telemetry, false);
    assert.equal(me.capabilities.dynamicSSO, false);
    assert.equal((await web.api("GET", "/server")).status, 403);
    assert.equal(me.email, "alice@example.com");
    log("web login ok", me.userId);

    // 开放重定向被拦住
    for (const target of ["//other.example", "/\\other.example", "/a/..//other.example", "/\t/other.example"]) {
      const probe = new Browser();
      r = await probe.login("/auth/login?return=" + encodeURIComponent(target));
      assert.equal(r.headers.get("location"), "/");
      assert.equal((await fetch(BASE + "/auth/logout", { method: "POST", headers: { cookie: probe.cookieHeader(), "x-ardelva": "1" } })).status, 200);
    }
    const deepLink = "/spaces?org=o-demo&space=s-demo&item=i-demo#activity";
    r = await new Browser().login("/auth/login?return=" + encodeURIComponent(deepLink));
    assert.equal(r.headers.get("location"), deepLink);
    // state 不对
    r = await new Browser().get(BASE + "/auth/callback?code=x&state=y");
    assert.equal(r.status, 400);

    // CSRF：cookie 会话的写操作必须带 x-ardelva，跨站 Origin 一律拒绝
    assert.equal((await web.api("POST", "/conversations", {})).status, 403);
    assert.equal((await web.api("POST", "/conversations", {}, { "x-ardelva": "1", origin: "https://evil.example" })).status, 403);
    assert.equal((await web.api("POST", "/conversations", { title: "网页对话" }, { "x-ardelva": "1", origin: BASE })).status, 200);
    log("csrf guard ok");

    // 2. iOS 登录（PKCE 兑换）
    const bad = await iosLogin("坏 iPhone", "wrong-verifier-wrong-verifier-wrong-verifier");
    assert.equal(bad.status, 400);
    const ios = await iosLogin();
    assert.equal(ios.status, 200);
    assert.match(ios.body.token, /^lt-alice01~/);
    const phone = bearer(ios.body.token);
    assert.equal((await (await phone.api("GET", "/me")).json()).userId, "lt-alice01");
    const sessions = await (await phone.api("GET", "/sessions")).json();
    // 网页登录了两次（另一次是上面测站内深链的），iPhone 一次；兑换失败的那次不产生会话
    assert.deepEqual(sessions.map((s) => s.platform).sort(), ["ios", "web", "web"]);
    assert.ok(sessions.find((s) => s.platform === "ios").current);
    log("ios login ok");

    // Mac 录音助手：同一套 PKCE 兑换，设备列表里是 mac
    const mac = await iosLogin("测试 Mac", undefined, "mac");
    assert.equal(mac.status, 200);
    const macSessions = await (await bearer(mac.body.token).api("GET", "/sessions")).json();
    assert.equal(macSessions.find((s) => s.current).platform, "mac");
    assert.equal(macSessions.find((s) => s.current).name, "测试 Mac");
    log("mac login ok");

    // The platform shell passes its existing credential once. The browser
    // continues with the same revocable session and never needs a JS token.
    const shellWeb=new Browser();
    const exchangeHeaders={"x-ardelva-browser":"1",authorization:"Bearer "+mac.body.token};
    assert.equal((await shellWeb.get(BASE+"/api/me",{...exchangeHeaders,origin:"https://other.example"})).status,403);
    assert.equal(shellWeb.jar.ardelva_session,undefined);
    const accepted=await shellWeb.get(BASE+"/api/me",exchangeHeaders);
    assert.equal(accepted.status,200);
    assert.match(accepted.headers.get("set-cookie"),/HttpOnly/);
    assert.equal((await (await shellWeb.api("GET","/me")).json()).userId, "lt-alice01");
    const fixedWeb=new Browser();
    const fixed=await fixedWeb.get(BASE+"/api/me",{"x-ardelva-browser":"1",authorization:"Bearer "+LEGACY});
    assert.match(fixed.headers.get("set-cookie"),/Max-Age=43200/);
    assert.ok(!fixedWeb.jar.ardelva_session.includes(LEGACY));
    assert.equal((await (await fixedWeb.api("GET","/me")).json()).userId,"tester");
    log("browser credential exchange ok");

    // App 打开网页设置：一次性跳转码 → 网页会话（挂在 App 会话下），浏览器已登录时沿用
    const app = bearer(mac.body.token);
    const ho = async (path) => (await (await app.api("POST", "/handoff", { path })).json()).url;
    const link = await ho("/settings?embed=1#mail");
    assert.match(link, /\/auth\/handoff\?code=lt-alice01~/);
    const safari = new Browser();
    const ua = { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Safari/604.1" };
    // 浏览器里没登录这个账号：先显示确认页（写明账号），不直接登录
    r = await safari.get(link, ua);
    assert.equal(r.status, 200);
    assert.ok(!safari.jar.ardelva_session, "确认前不登录");
    const page = r.clone();
    assert.match(await r.text(), /alice@example\.com/);
    // 跨站自动提交的表单带不上 SameSite=Strict 的确认 cookie
    const forged = await new Browser().confirm(page.clone());
    assert.equal(forged.status, 400, "没有确认 cookie 的提交被拒绝");
    r = await safari.confirm(page, ua);
    assert.equal(r.status, 303);
    assert.equal(r.headers.get("location"), "/settings?embed=1#mail");
    assert.ok(safari.jar.ardelva_session);
    assert.equal((await (await safari.api("GET", "/me")).json()).userId, "lt-alice01");
    assert.equal((await new Browser().get(link)).status, 400, "跳转码只能用一次");
    assert.equal((await (await new Browser().get(BASE + "/auth/handoff?code=lt-alice01~X~Y")).status), 400);
    // 开放重定向：不是站内路径就回首页
    const b2 = new Browser();
    r = await b2.confirm(await b2.get(await ho("//evil.example")));
    assert.equal(r.headers.get("location"), "/");
    const before = (await (await app.api("GET", "/sessions")).json()).length;
    for (const section of ["providers","services/embedding","services/tts","services/search"]) {
      const path = "/settings?embed=1#" + section;
      const redirect = await safari.get(await ho(path));
      assert.equal(redirect.headers.get("location"), path);
    }
    r = await safari.get(await ho("/settings#calendar"));
    assert.equal(r.headers.get("location"), "/settings#calendar");
    assert.equal((await (await app.api("GET", "/sessions")).json()).length, before, "浏览器已登录：不再新建会话");
    const child = (await (await app.api("GET", "/sessions")).json()).find((x) => x.name === "Safari · iOS（测试 Mac）");
    assert.ok(child, "网页会话的名字带上 App 设备");
    // App 退出登录：从它跳过去的网页会话一起退出
    const macId = (await (await app.api("GET", "/sessions")).json()).find((x) => x.current).id;
    assert.equal((await app.api("DELETE", `/sessions/${macId}`)).status, 200);
    assert.equal((await safari.api("GET", "/me")).status, 401);
    log("handoff ok");

    // 3. 另一个用户：数据隔离
    currentUser = { sub: "bob02", email: "bob@example.com", name: "Bob" };
    const bob = new Browser();
    await bob.login("/auth/login");
    assert.equal((await (await bob.api("GET", "/me")).json()).userId, "lt-bob02");
    assert.equal((await (await bob.api("GET", "/conversations")).json()).length, 0);
    assert.equal((await (await web.api("GET", "/conversations")).json()).length, 1);
    const blob = await fetch(BASE + "/api/blobs/u/lt-alice01/att/x/y.txt", { headers: { cookie: bob.cookieHeader() } });
    assert.equal(blob.status, 403);
    log("isolation ok");

    // 伪造的「legacy」会话：令牌里自己写会话 ID legacy 不能跳过校验（Bearer 和 Cookie 都不行）
    for (const uid of ["lt-alice01", "tester", "lt-bob02"]) {
      assert.equal((await bearer(`${uid}~legacy~x`).api("GET", "/me")).status, 401, `伪造 legacy 令牌（${uid}）`);
      assert.equal((await fetch(BASE + "/api/me", { headers: { cookie: `ardelva_session=${uid}~legacy~x` } })).status, 401);
    }
    // 真正的 AUTH_TOKENS 固定令牌照常可用
    assert.equal((await (await bearer(LEGACY).api("GET", "/me")).json()).userId, "tester");
    log("forged legacy rejected");

    // 4. 别名：IdP 用户接到旧数据（AUTH_TOKENS 的 tester）
    currentUser = { sub: "old-owner", email: "owner@example.com", name: "Owner" };
    const owner = new Browser();
    await owner.login("/auth/login");
    assert.equal((await (await owner.api("GET", "/me")).json()).userId, "tester");
    assert.equal((await bearer(LEGACY).api("GET", "/me")).status, 200, "旧令牌仍然可用");
    log("alias + legacy ok");

    // 5. 按条目同步配置：两台设备同时改，互不覆盖
    const wsPhone = await socket({ authorization: `Bearer ${ios.body.token}` });
    wsPhone.ws.send(JSON.stringify({ type: "hello", lastSeq: 0, device: {
      timeZone: "Europe/Berlin",
      tools: [{ name: "reminders_create", description: "日历", schema: { type: "object", properties: {} }, sideEffect: true }],
    } }));
    await waitFor(() => wsPhone.events.find((e) => e.type === "hello_ack"));
    // 新账号带默认配置：与 iOS 第一次启动时一样
    const fresh = await (await web.api("GET", "/config")).json();
    assert.deepEqual(fresh.config.providers.map((p) => p.name), ["Inkling 2 Small"]);
    assert.equal(fresh.config.selectedProviderID, fresh.config.providers[0].id);
    assert.deepEqual(fresh.config.services.map((s) => s.kind).sort(),
      ["appleMaps", "appleTTS", "localExtract", "openaiEmbedding", "openaiTranscription", "rerankAPI"]);
    assert.equal((await (await web.api("GET", "/config")).json()).config.providers[0].id, fresh.config.providers[0].id, "默认条目的 id 固定");
    const DEF = fresh.config.providers[0].id;
    const P1 = uuid(), P2 = uuid();
    const H = { "x-ardelva": "1", origin: BASE };
    r = await web.api("POST", "/config/ops", { ops: [{ op: "put", coll: "providers", item: provider(P1, "网页加的") }, { op: "select", providerID: P1 },
      { op: "settings", patch: { systemPrompt: "说中文", timeZone: "Mars/Base" } }], secrets: { [`provider.${P1}`]: "sk-web" } }, H);
    assert.equal(r.status, 200, await r.clone().text());
    const rev1 = (await r.json()).rev;
    await waitFor(() => wsPhone.events.find((e) => e.type === "config_changed" && e.rev === rev1));
    r = await phone.api("POST", "/config/ops", { ops: [{ op: "put", coll: "providers", item: provider(P2, "手机加的") }, { op: "settings", patch: { maxSteps: 7 } }],
      secrets: { [`provider.${P2}`]: "sk-phone" } });
    const after = await r.json();
    assert.deepEqual(after.config.providers.map((p) => p.name), ["Inkling 2 Small", "网页加的", "手机加的"]);
    assert.equal(after.config.settings.systemPrompt, "说中文");
    assert.equal(after.config.settings.maxSteps, 7);
    assert.equal(after.config.settings.timeZone, "Europe/Berlin", "时区由设备 hello 决定，客户端改不了");
    assert.equal(after.config.selectedProviderID, P1);
    assert.equal(after.config.clientTools, undefined, "设备工具不出现在用户配置里");
    assert.deepEqual(after.secretKeys.sort(), [`provider.${P1}`, `provider.${P2}`].sort());
    // 品牌：网页保存后重新读取，字体、颜色都在；别的设备再改别的设置不会把品牌冲掉
    const brand = { enabled: true, colors: { primary: "#102B42" }, fonts: { heading: { latin: "Georgia", cjk: "Noto Sans CJK SC" }, body: { cjk: "Noto Sans CJK SC" } }, logo: {}, header: { left: "logo", right: "date", firstPage: false }, footer: { text: "页脚", showFolder: true, showPageNumber: true } };
    const rb = await web.api("POST", "/config/ops", { ops: [{ op: "settings", patch: { brand } }] }, H);
    assert.equal(rb.status, 200, await rb.clone().text());
    await phone.api("POST", "/config/ops", { ops: [{ op: "settings", patch: { maxSteps: 8 } }] });
    const bf = (await (await web.api("GET", "/config")).json()).config.settings.brand;
    assert.equal(bf?.fonts?.body?.cjk, "Noto Sans CJK SC", JSON.stringify(bf));
    assert.equal(bf?.colors?.primary, "102B42");
    assert.equal(bf?.enabled, true);
    // 同一条目以后到的为准
    await web.api("POST", "/config/ops", { ops: [{ op: "put", coll: "providers", item: { ...provider(P2, "网页改了名") } }] }, H);
    // 删除条目时连同密钥、当前选择一起清掉
    r = await web.api("POST", "/config/ops", { ops: [{ op: "delete", coll: "providers", id: P1 }] }, H);
    const del = await r.json();
    assert.deepEqual(del.config.providers.map((p) => p.name), ["Inkling 2 Small", "网页改了名"]);
    assert.equal(del.config.selectedProviderID, DEF, "删掉当前服务商后回到第一个");
    assert.deepEqual(del.secretKeys, [`provider.${P2}`]);
    assert.equal((await web.api("POST", "/config/ops", { ops: [{ op: "nope" }] }, H)).status, 400);
    const devs = await (await web.api("GET", "/sessions")).json();
    assert.deepEqual(devs.find((s) => s.platform === "ios").tools, ["reminders_create"]);
    // hello_ack 带上设备自己的会话 id：工具调用指定了 deviceId 时，设备据此判断是不是给自己的
    assert.equal(wsPhone.events.find((e) => e.type === "hello_ack").sessionId, devs.find((s) => s.platform === "ios").id);
    // 连接中途工具有变化：单独发 device
    wsPhone.ws.send(JSON.stringify({ type: "device", timeZone: "Europe/Berlin", tools: [
      { name: "clipboard_read", description: "剪贴板", schema: { type: "object", properties: {} } }] }));
    await waitFor(async () => (await (await web.api("GET", "/sessions")).json()).find((s) => s.platform === "ios").tools[0] === "clipboard_read");
    log("config ops ok");

    // 6. 吊销设备：令牌失效、WebSocket 断开
    const iosId = devs.find((s) => s.platform === "ios").id;
    assert.equal((await web.api("DELETE", `/sessions/${iosId}`, undefined, H)).status, 200);
    assert.equal(await wsPhone.closed, 4001);
    assert.equal((await phone.api("GET", "/me")).status, 401);
    log("revoke ok");

    // 7. 退出登录
    const cookieBefore = web.cookieHeader();
    r = await fetch(BASE + "/auth/logout", { method: "POST", headers: { cookie: cookieBefore, "x-ardelva": "1" } });
    assert.equal(r.status, 200);
    assert.equal((await fetch(BASE + "/api/me", { headers: { cookie: cookieBefore } })).status, 401);
    // 退出后再登录：带 prompt=login 让 IdP 重新询问账号；默认不带
    const loc = async (q) => (await fetch(BASE + "/auth/login?return=/" + q, { redirect: "manual" })).headers.get("location") ?? "";
    assert.match(await loc("&prompt=login"), /[?&]prompt=login/);
    assert.doesNotMatch(await loc(""), /prompt=/);
    log("logout ok");

    log("ALL PASSED");
  } catch (e) {
    console.error(out.slice(-3000));
    throw e;
  } finally {
    try { process.kill(-dev.pid, "SIGTERM"); } catch { /* 已退出 */ }
    idp.close();
  }
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
