// 团队 IM Phase 1 端到端测试：
// 覆盖 1:1 私聊/去重/幂等发送/多端实时广播、D8 组织管理员不可读私密群/1:1、
// 群聊入群历史截断(showHistory=false)、编辑/2 分钟撤回/表情/单会话检索/R2 附件、
// 部门群自动成员同步、成员移出组织 WS 4003 即刻断开、会话登出即刻拒绝 WS/API。
// 用法：node test/im-e2e.mjs
import http from "node:http";
import { createHash, createHmac, generateKeyPairSync, sign, randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { testWorkspace, spawnTestServer } from "./workspace.mjs";

const IDP_PORT = 18981;
const LK_PORT = 18982;
const LLM_PORT = 18983;
const WORKER_PORT = 18827;
const BASE = `http://127.0.0.1:${WORKER_PORT}`;
const WS_BASE = `ws://127.0.0.1:${WORKER_PORT}`;
const ISSUER = `http://127.0.0.1:${IDP_PORT}/oidc`;
const CLIENT_ID = "ardelva-im-test";
const CLIENT_SECRET = "s3cret-im-test";
const LK_DEFAULT_KEY = "lk-default-key";
const LK_DEFAULT_SECRET = "lk-default-secret-123456";
const LK_ORG_KEY = "lk-org-key";
const LK_ORG_SECRET = "lk-org-secret-987654321";
const log = (...a) => console.log("[im-e2e]", ...a);
const b64url = (b) => Buffer.from(b).toString("base64url");
const decodeJwtPayload = (tok) => JSON.parse(Buffer.from(tok.split(".")[1], "base64url").toString("utf8"));
const signHs256 = (payload, secret) => {
  const h = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const p = b64url(JSON.stringify(payload));
  const sig = createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url");
  return `${h}.${p}.${sig}`;
};

// MARK: 模拟 OIDC IdP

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
    return res.end(JSON.stringify({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/auth`,
      token_endpoint: `${ISSUER}/token`,
      jwks_uri: `${ISSUER}/jwks`,
    }));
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
      res.end(JSON.stringify({
        access_token: "x",
        token_type: "Bearer",
        id_token: idToken({
          iss: ISSUER, aud: CLIENT_ID, sub: u.sub,
          email: u.email, email_verified: true, name: u.name,
          nonce: c.nonce, iat: now, exp: now + 3600,
        }),
      }));
    });
    return;
  }
  res.statusCode = 404;
  res.end("{}");
});

class User {
  constructor(label) { this.label = label; this.jar = {}; this.userId = ""; }
  cookie() { return Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join("; "); }
  take(res) {
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [kv, ...attrs] = c.split(";");
      const [k, v] = kv.split("=");
      if (attrs.some((a) => /max-age=0/i.test(a.trim()))) delete this.jar[k.trim()];
      else this.jar[k.trim()] = v;
    }
  }
  async login(profile) {
    currentUser = profile;
    let url = BASE + "/auth/login?return=/";
    for (let i = 0; i < 6; i++) {
      const r = await fetch(url, { redirect: "manual", headers: { cookie: this.cookie() } });
      if (url.startsWith(BASE)) this.take(r);
      if (r.status !== 302) return r;
      url = new URL(r.headers.get("location"), url).toString();
      if (url.startsWith(BASE) && !url.includes("/auth/")) break;
    }
    const me = await this.ok("GET", "/me");
    this.userId = me.userId;
    return me;
  }
  async raw(method, path, body, extraHeaders = {}) {
    const headers = { cookie: this.cookie(), "x-ardelva": "1", ...extraHeaders };
    let payload = body;
    if (body !== undefined && !(body instanceof Uint8Array) && !(body instanceof FormData)) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    return fetch(BASE + "/api" + path, { method, headers, body: payload });
  }
  async ok(method, path, body, extraHeaders) {
    const r = await this.raw(method, path, body, extraHeaders);
    const text = await r.text();
    if (!r.ok) throw new Error(`${this.label} ${method} ${path} -> ${r.status} ${text}`);
    try { return JSON.parse(text); } catch { return text; }
  }
  async no(method, path, body) {
    const r = await this.raw(method, path, body);
    const j = await r.json().catch(() => ({}));
    assert.ok(!r.ok, `${this.label} ${method} ${path} should fail, got ${r.status}`);
    return { status: r.status, error: j.error, body: j };
  }
  connectOrgWs(orgId) {
    const events = [];
    let closeCode = null;
    const ws = new WebSocket(`${WS_BASE}/api/o/${encodeURIComponent(orgId)}/ws`, {
      headers: { cookie: this.cookie(), origin: BASE },
    });
    ws.on("message", (d) => {
      try { events.push(JSON.parse(d.toString())); } catch {}
    });
    ws.on("close", (code) => { closeCode = code; });
    const ready = new Promise((resolve, reject) => {
      ws.once("open", () => {
        ws.send(JSON.stringify({ type: "hello" }));
        resolve();
      });
      ws.once("error", reject);
    });
    return { ws, events, ready, get closeCode() { return closeCode; } };
  }
}

const waitFor = async (what, pred, ms = 10000) => {
  const t = Date.now();
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() - t > ms) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 80));
  }
};

// MARK: 模拟 LiveKit Twirp 服务（校验管理 JWT，记录 ListRooms / GetParticipant / UpdateParticipant / RemoveParticipant / DeleteRoom 调用）
const lkCalls = [];
let failNextLkUpdate = false;
let lkHook = null;
const liveParticipantSidByIdentity = new Map();
const lkServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", async () => {
    const auth = req.headers.authorization ?? "";
    const tok = auth.replace(/^Bearer\s+/i, "");
    let claims = null;
    try { claims = decodeJwtPayload(tok); } catch {}
    const parsed = body ? JSON.parse(body) : {};
    lkCalls.push({ path: req.url, iss: claims?.iss ?? null, body: parsed });
    res.setHeader("content-type", "application/json");
    if (lkHook) {
      const override = await lkHook(req.url, parsed);
      if (override) {
        res.statusCode = override.status ?? 200;
        return res.end(JSON.stringify(override.body ?? {}));
      }
    }
    if (req.url === "/twirp/livekit.RoomService/UpdateParticipant" && failNextLkUpdate) {
      failNextLkUpdate = false;
      res.statusCode = 500;
      return res.end(JSON.stringify({ code: "internal", msg: "injected livekit failure" }));
    }
    if (req.url === "/twirp/livekit.RoomService/GetParticipant") {
      const sid = liveParticipantSidByIdentity.get(parsed.identity);
      if (!sid) {
        res.statusCode = 404;
        return res.end(JSON.stringify({ code: "not_found", msg: "participant does not exist" }));
      }
      return res.end(JSON.stringify({ sid, identity: parsed.identity, state: "ACTIVE" }));
    }
    if (req.url === "/twirp/livekit.RoomService/ListRooms") {
      return res.end(JSON.stringify({ rooms: [] }));
    }
    return res.end(JSON.stringify({}));
  });
});

// MARK: 模拟 OpenAI 兼容 LLM 服务（支持工具调用 + 流式 SSE，用于验证 Phase 3 助手安全边界）
const llmCalls = [];
let relayBotA = "";
let relayBotB = "";
const llmServer = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    const body = raw ? JSON.parse(raw) : {};
    llmCalls.push(body);
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    const sysMsg = msgs.find((m) => m.role === "system")?.content ?? "";
    const last = msgs[msgs.length - 1];
    const sendReply = (content, toolCalls = null) => {
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        if (toolCalls) {
          for (let i = 0; i < toolCalls.length; i++) {
            const tc = toolCalls[i];
            res.write(`data: ${JSON.stringify({
              id: "chatcmpl-mock",
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: i, id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments } }] }, finish_reason: null }],
            })}\n\n`);
          }
          res.write(`data: ${JSON.stringify({
            id: "chatcmpl-mock",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({
            id: "chatcmpl-mock",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
          })}\n\n`);
          res.write(`data: ${JSON.stringify({
            id: "chatcmpl-mock",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 12, completion_tokens: 8 },
          })}\n\n`);
        }
        res.end("data: [DONE]\n\n");
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        id: "chatcmpl-mock",
        object: "chat.completion",
        choices: [{
          index: 0,
          message: toolCalls
            ? { role: "assistant", content: null, tool_calls: toolCalls.map((tc) => ({ id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments } })) }
            : { role: "assistant", content },
          finish_reason: toolCalls ? "tool_calls" : "stop",
        }],
        usage: { prompt_tokens: 12, completion_tokens: 8 },
      }));
    };

    if (last?.role === "tool") {
      const toolName = last.name || "";
      const toolText = String(last.content ?? "");
      let parsed = {};
      try { parsed = JSON.parse(toolText); } catch {}
      if (toolName === "search_company_knowledge" || Array.isArray(parsed.sources)) {
        const sources = parsed.sources ?? [];
        return sendReply(`RAG_RESULT: count=${sources.length} titles=${sources.map((s) => s.title).join(",")}`);
      }
      if (toolName === "check_owner_freebusy" || Array.isArray(parsed.slots)) {
        const slots = parsed.slots ?? [];
        return sendReply(`FREEBUSY_RESULT: slots=${slots.length} raw=${toolText}`);
      }
      if (toolName === "submit_owner_inbox_item" || parsed.queued !== undefined) {
        return sendReply(`INBOX_RESULT: queued=${!!parsed.queued} status=${parsed.status ?? ""} id=${parsed.inboxId ?? ""}`);
      }
      return sendReply(`TOOL_DONE: ${toolText.slice(0, 120)}`);
    }

    const userText = String(last?.content ?? "");
    const blockMatch = /<untrusted_im_messages>\n([\s\S]*?)\n<\/untrusted_im_messages>/.exec(userText);
    const historyLines = blockMatch ? blockMatch[1].split("\n").filter(Boolean) : [userText];
    const rawLatest = historyLines[historyLines.length - 1] ?? userText;
    let latestLine = rawLatest;
    try {
      const obj = JSON.parse(rawLatest);
      if (obj && typeof obj.content === "string") latestLine = obj.content;
    } catch {}
    const ragMatch = /ASK_RAG:([^\n<]+)/.exec(latestLine);
    if (ragMatch) {
      return sendReply(null, [{
        id: "call_rag_1",
        name: "search_company_knowledge",
        arguments: JSON.stringify({ query: ragMatch[1].trim() }),
      }]);
    }
    if (latestLine.includes("ASK_FREEBUSY")) {
      return sendReply(null, [{
        id: "call_fb_1",
        name: "check_owner_freebusy",
        arguments: JSON.stringify({}),
      }]);
    }
    if (latestLine.includes("ASK_TODO:")) {
      const m = /ASK_TODO:\s*([^\n<]+)/.exec(latestLine);
      const custom = m ? m[1].trim() : "";
      const title = custom && custom !== "帮Alice记下准备Q4评审材料" ? custom : "准备Q4评审材料";
      return sendReply(null, [{
        id: "call_todo_1",
        name: "submit_owner_inbox_item",
        arguments: JSON.stringify({
          kind: "todo",
          title,
          detail: "请确认周四方案",
          due: "2026-12-31",
        }),
      }]);
    }
    if (latestLine.includes("RELAY_PING") || latestLine.includes("RELAY_FROM_")) {
      if (relayBotA && sysMsg.includes(`标识：${relayBotA}`)) {
        return sendReply(`RELAY_FROM_A @[${relayBotB}]`);
      }
      if (relayBotB && sysMsg.includes(`标识：${relayBotB}`)) {
        return sendReply(`RELAY_FROM_B @[${relayBotA}]`);
      }
    }
    return sendReply("ECHO_OK");
  });
});

async function startServer() {
  const cwd = testWorkspace([
    "MASTER_KEY=im-e2e-master-key",
    "DEFAULT_SEARCH_MCP=off",
    "ALLOW_PRIVATE_HOSTS=127.0.0.1",
    "ORG_CREATE=anyone",
    "DEFAULT_RTC_PROVIDER=livekit",
    `DEFAULT_RTC_URL=ws://127.0.0.1:${LK_PORT}`,
    `DEFAULT_RTC_API_KEY=${LK_DEFAULT_KEY}`,
    `DEFAULT_RTC_API_SECRET=${LK_DEFAULT_SECRET}`,
    "IM_RING_TIMEOUT_MS=1200",
    `OIDC_ISSUER=${ISSUER}`,
    `OIDC_CLIENT_ID=${CLIENT_ID}`,
    `OIDC_CLIENT_SECRET=${CLIENT_SECRET}`,
  ].join("\n") + "\n");
  const dev = spawnTestServer(cwd, WORKER_PORT);
  const st = { dev, out: "" };
  dev.stdout.on("data", (d) => (st.out += d));
  dev.stderr.on("data", (d) => (st.out += d));
  for (let i = 0; ; i++) {
    try { if ((await fetch(BASE + "/api/health")).ok) break; } catch {}
    if (i > 60) throw new Error("worker failed to boot\n" + st.out.slice(-2000));
    await new Promise((r) => setTimeout(r, 1000));
  }
  return st;
}

const stop = async (st) => {
  try { process.kill(-st.dev.pid, "SIGTERM"); } catch {}
  await new Promise((r) => setTimeout(r, 500));
};

await new Promise((resolve) => idp.listen(IDP_PORT, "127.0.0.1", resolve));
await new Promise((resolve) => lkServer.listen(LK_PORT, "127.0.0.1", resolve));
await new Promise((resolve) => llmServer.listen(LLM_PORT, "127.0.0.1", resolve));
let srv;
try {
  srv = await startServer();
  log("server booted");

  const alice = new User("Alice");
  const bob = new User("Bob");
  const carol = new User("Carol");
  await alice.login({ sub: "im-alice", email: "alice@example.test", name: "Alice" });
  await bob.login({ sub: "im-bob", email: "bob@example.test", name: "Bob" });
  await carol.login({ sub: "im-carol", email: "carol@example.test", name: "Carol" });

  // 建立组织并拉入 Bob、Carol
  const { org } = await alice.ok("POST", "/orgs", { name: "IM 测试公司" });
  const orgId = org.id;
  const link = await alice.ok("POST", `/o/${orgId}/invite-links`, { role: "member", days: 7, maxUses: 10 });
  await bob.ok("POST", "/orgs/join", { code: link.code });
  await carol.ok("POST", "/orgs/join", { code: link.code });
  log("org & 3 members ready:", orgId);

  // 1. 多端 WS 连接 + 1:1 私聊去重 + 幂等重发 + 多端实时广播 + 已读清零
  const wsAlice1 = alice.connectOrgWs(orgId);
  const wsAlice2 = alice.connectOrgWs(orgId);
  const wsBob = bob.connectOrgWs(orgId);
  const wsCarol = carol.connectOrgWs(orgId);
  await Promise.all([wsAlice1.ready, wsAlice2.ready, wsBob.ready, wsCarol.ready]);
  await waitFor("alice hello_ack", () => wsAlice1.events.find(e => e.type === "hello_ack"));
  // The first hello can precede Bob's upgrade. Request a snapshot after
  // every socket has opened, then assert presence on that response.
  const startSnapshot=wsAlice1.events.length;
  wsAlice1.ws.send(JSON.stringify({type:"hello"}));
  const ack = await waitFor("presence after all upgrades",()=>wsAlice1.events.slice(startSnapshot).find(e => e.type === "hello_ack"));
  assert.ok(ack.onlineUserIds.includes(alice.userId) && ack.onlineUserIds.includes(bob.userId));

  const dm1 = await alice.ok("POST", `/o/${orgId}/im/channels`, { kind: "dm", peerUserId: bob.userId });
  const dm2 = await bob.ok("POST", `/o/${orgId}/im/channels`, { kind: "dm", peerUserId: alice.userId });
  assert.equal(dm1.channel.id, dm2.channel.id, "DM 双向创建必须去重为同一会话");
  const dmId = dm1.channel.id;

  const sent1 = await alice.ok("POST", `/o/${orgId}/im/channels/${dmId}/messages`, {
    content: "你好 Bob，多端同步测试",
    clientMsgId: "idem-001",
  });
  const sentDup = await alice.ok("POST", `/o/${orgId}/im/channels/${dmId}/messages`, {
    content: "你好 Bob，多端同步测试",
    clientMsgId: "idem-001",
  });
  assert.equal(sentDup.message.id, sent1.message.id, "clientMsgId 重试必须幂等");
  assert.equal(sentDup.deduplicated, true);
  // P1-02：相同 clientMsgId 但载荷变化必须返回 409，不得静默吞掉修改
  const sentConflict = await alice.no("POST", `/o/${orgId}/im/channels/${dmId}/messages`, {
    content: "已修改的不同内容",
    clientMsgId: "idem-001",
  });
  assert.equal(sentConflict.status, 409, "P1-02：复用 clientMsgId 发送不同载荷必须返回 409");

  await waitFor("alice dev2 live", () => wsAlice2.events.find(e => e.type === "message_new" && e.message.id === sent1.message.id));
  await waitFor("bob live", () => wsBob.events.find(e => e.type === "message_new" && e.message.id === sent1.message.id));

  await bob.ok("POST", `/o/${orgId}/im/channels/${dmId}/read`, { seq: sent1.message.seq });
  const bobList = await bob.ok("GET", `/o/${orgId}/im/channels`);
  assert.equal(bobList.channels.find(c => c.id === dmId).unreadCount, 0);
  log("1. DM + multi-device WS + idempotency + 409 payload conflict + read passed");

  // 2. 严格 D8 隐私铁律（P0-04）：组织所有者 Alice 不可读、不可枚举、也不可归档非本人所在的私密群及 1:1 私聊；并发创建 DM 返回同一确定性频道（P1-03）
  const [bcDm, bcDmConcurrent] = await Promise.all([
    bob.ok("POST", `/o/${orgId}/im/channels`, { kind: "dm", peerUserId: carol.userId }),
    carol.ok("POST", `/o/${orgId}/im/channels`, { kind: "dm", peerUserId: bob.userId }),
  ]);
  assert.equal(bcDm.channel.id, bcDmConcurrent.channel.id, "P1-03：并发创建同一 1:1 DM 应返回同一频道");
  await bob.ok("POST", `/o/${orgId}/im/channels/${bcDm.channel.id}/messages`, {
    content: "bob-carol-dm-secret", clientMsgId: "bc-dm-1",
  });
  const privGroup = await bob.ok("POST", `/o/${orgId}/im/channels`, {
    kind: "group", name: "BobCarol私密群", memberIds: [carol.userId],
  });
  await bob.ok("POST", `/o/${orgId}/im/channels/${privGroup.channel.id}/messages`, {
    content: "priv-group-top-secret", clientMsgId: "pg-1",
  });

  assert.equal((await alice.no("GET", `/o/${orgId}/im/channels/${bcDm.channel.id}/state`)).status, 403);
  assert.equal((await alice.no("GET", `/o/${orgId}/im/channels/${bcDm.channel.id}/messages`)).status, 403);
  assert.equal((await alice.no("GET", `/o/${orgId}/im/channels/${privGroup.channel.id}/messages`)).status, 403);
  assert.equal((await alice.no("GET", `/o/${orgId}/im/channels/${privGroup.channel.id}/search?q=secret`)).status, 403);

  const adminChs = await alice.ok("GET", `/o/${orgId}/im/admin/channels`);
  assert.equal(adminChs.channels.some(c => c.id === privGroup.channel.id), false, "严格 D8：管理员不可枚举非成员私密群");
  assert.equal(adminChs.channels.some(c => c.id === bcDm.channel.id), false, "严格 D8：管理员治理列表绝不能包含 1:1 私聊");
  assert.equal((await alice.no("POST", `/o/${orgId}/im/admin/channels/${privGroup.channel.id}/archive`, {})).status, 404, "严格 D8：管理员不可归档非成员私密群");
  // 本人所在的群可被管理员查看元信息（不含聊天预览）并归档；NEW-P1-02：创建新群时在线被邀请人无需发消息即可立刻收到 channel_upsert
  const memberGrp = await alice.ok("POST", `/o/${orgId}/im/channels`, {
    kind: "group", name: "Alice所在治理测试群", memberIds: [bob.userId],
  });
  await waitFor("NEW-P1-02: online invitee bob receives channel_upsert immediately on group create", () =>
    wsBob.events.some(e => e.type === "channel_upsert" && e.channel?.id === memberGrp.channel.id)
  );
  const adminChs2 = await alice.ok("GET", `/o/${orgId}/im/admin/channels`);
  const metaOwn = adminChs2.channels.find(c => c.id === memberGrp.channel.id);
  assert.ok(metaOwn, "管理员应能治理本人所在的群组");
  assert.equal("lastPreview" in metaOwn, false, "管理员治理列表绝不能包含聊天预览");
  await alice.ok("POST", `/o/${orgId}/im/admin/channels/${memberGrp.channel.id}/archive`, {});
  assert.equal((await bob.no("POST", `/o/${orgId}/im/channels/${memberGrp.channel.id}/messages`, { content: "after archive" })).status, 403);
  // P0-04：审计日志与 CSV 导出不得泄露任何私密群或 1:1 DM 的 channelId
  const auditJson = await alice.ok("GET", `/o/${orgId}/audit`);
  const auditDump = JSON.stringify(auditJson);
  assert.equal(auditDump.includes(privGroup.channel.id), false, "P0-04：审计 JSON 不得泄露非成员私密群 ID");
  assert.equal(auditDump.includes(memberGrp.channel.id), false, "P0-04：审计 JSON 应脱敏私密群 ID");
  assert.equal(auditDump.includes(bcDm.channel.id), false, "P0-04：审计 JSON 不得泄露 1:1 DM ID");
  const auditCsvRes = await alice.raw("GET", `/o/${orgId}/audit.csv`);
  const auditCsv = await auditCsvRes.text();
  assert.equal(auditCsv.includes(privGroup.channel.id), false, "P0-04：审计 CSV 不得泄露私密群 ID");
  assert.equal(auditCsv.includes(memberGrp.channel.id), false, "P0-04：审计 CSV 应脱敏私密群 ID");
  assert.equal(auditCsv.includes(bcDm.channel.id), false, "P0-04：审计 CSV 不得泄露 1:1 DM ID");
  log("2. Strict D8 privacy iron rule, audit/CSV redaction, NEW-P1-02 live channel_upsert & concurrent DM dedup passed");

  // 3. 群聊、showHistory=false 历史截断（含 P0-01 原始 WS 帧防泄露）、P0-02 附件继承授权、编辑、撤回、表情、单会话搜索
  const grp = await alice.ok("POST", `/o/${orgId}/im/channels`, {
    kind: "group", name: "产品评审群", memberIds: [bob.userId],
  });
  const grpId = grp.channel.id;
  const earlyFile = await alice.ok("POST", `/o/${orgId}/im/channels/${grpId}/files`, new TextEncoder().encode("early-secret-file"), {
    "content-type": "text/plain",
    "x-file-name": encodeURIComponent("early.txt"),
  });
  const earlyMsg = await alice.ok("POST", `/o/${orgId}/im/channels/${grpId}/messages`, {
    content: "早期的保密讨论 alphaKeyword",
    attachmentIds: [earlyFile.file.id],
  });
  // 拉 Carol 入群但取消勾选历史可见
  await alice.ok("POST", `/o/${orgId}/im/channels/${grpId}/members`, { userIds: [carol.userId], showHistory: false });
  const carolState = await carol.ok("GET", `/o/${orgId}/im/channels/${grpId}/state?limit=50`);
  assert.ok(carolState.visibleFromSeq > 0 && carolState.membershipJoinedAt > 0, "R6-P1-02：GET /state 必须返回服务端权威 visibleFromSeq 与 membershipJoinedAt");
  const carolBefore = await carol.ok("GET", `/o/${orgId}/im/channels/${grpId}/messages`);
  assert.equal(carolBefore.messages.some(m => m.content.includes("alphaKeyword")), false, "showHistory=false 不得看到入群前历史");
  const carolSearchBefore = await carol.ok("GET", `/o/${orgId}/im/channels/${grpId}/search?q=alphaKeyword`);
  assert.equal(carolSearchBefore.messages.length, 0, "单会话搜索同样严守 visible_from_seq");
  // P0-02：Carol 不可下载也不可二次引用入群前的历史附件
  assert.equal((await carol.raw("GET", `/o/${orgId}/im/channels/${grpId}/files/${earlyFile.file.id}`)).status, 404, "P0-02：不可下载入群前历史附件");
  assert.equal((await carol.no("POST", `/o/${orgId}/im/channels/${grpId}/messages`, { content: "re-cite", attachmentIds: [earlyFile.file.id] })).status, 403, "P0-02：不可二次引用入群前历史附件");

  // P0-01：老成员编辑或引用入群前消息，Carol 的原始 WS 帧中绝不能出现旧正文
  const carolEventStart = wsCarol.events.length;
  await alice.ok("PATCH", `/o/${orgId}/im/channels/${grpId}/messages/${earlyMsg.message.id}`, {
    content: "编辑后的早期保密讨论 alphaKeywordEdited",
  });
  const replyToEarly = await alice.ok("POST", `/o/${orgId}/im/channels/${grpId}/messages`, {
    content: "回复一条早期消息 replyAfterJoin",
    replyToId: earlyMsg.message.id,
  });
  await waitFor("carol got replyAfterJoin WS event", () =>
    wsCarol.events.slice(carolEventStart).some(e => e.type === "message_new" && e.message?.id === replyToEarly.message.id)
  );
  const carolNewFrames = JSON.stringify(wsCarol.events.slice(carolEventStart));
  assert.equal(carolNewFrames.includes("alphaKeyword"), false, "P0-01：原始 WS 帧绝不能向新成员泄露入群前历史消息正文或引用预览");

  const afterMsg = await alice.ok("POST", `/o/${orgId}/im/channels/${grpId}/messages`, {
    content: "入群后消息 betaKeyword", mentions: [`u:${carol.userId}`],
  });
  const carolAfter = await carol.ok("GET", `/o/${orgId}/im/channels/${grpId}/messages`);
  assert.ok(carolAfter.messages.some(m => m.id === afterMsg.message.id));

  // 编辑 + 表情 + P0-02 草稿/引用/撤回附件授权 + 撤回
  const edited = await alice.ok("PATCH", `/o/${orgId}/im/channels/${grpId}/messages/${afterMsg.message.id}`, {
    content: "编辑后的消息 gammaKeyword",
  });
  assert.ok(edited.message.editedAt > 0);
  const searchEdited = await carol.ok("GET", `/o/${orgId}/im/channels/${grpId}/search?q=gammaKeyword`);
  assert.equal(searchEdited.messages.length, 1);

  const reactOn = await bob.ok("POST", `/o/${orgId}/im/channels/${grpId}/messages/${afterMsg.message.id}/reactions`, { emoji: "👍" });
  assert.equal(reactOn.reactions[0].actors.length, 1);

  const up = await bob.ok("POST", `/o/${orgId}/im/channels/${grpId}/files`, new TextEncoder().encode("hello-r2-file"), {
    "content-type": "text/plain",
    "x-file-name": encodeURIComponent("spec.txt"),
  });
  // P0-02：未发送的草稿附件仅上传者可访问
  assert.equal((await alice.raw("GET", `/o/${orgId}/im/channels/${grpId}/files/${up.file.id}`)).status, 404, "P0-02：未发送草稿附件仅上传者可下载");
  assert.equal((await bob.raw("GET", `/o/${orgId}/im/channels/${grpId}/files/${up.file.id}`)).status, 200);
  const fileMsg = await bob.ok("POST", `/o/${orgId}/im/channels/${grpId}/messages`, {
    content: "附上文档",
    attachmentIds: [up.file.id],
  });
  const dl = await alice.raw("GET", `/o/${orgId}/im/channels/${grpId}/files/${up.file.id}`);
  assert.equal(dl.status, 200);
  assert.ok((dl.headers.get("cache-control") || "").includes("no-store"), "P0-02：敏感附件响应应禁止共享缓存");
  assert.equal(await dl.text(), "hello-r2-file");
  // 撤回附件消息后旧链接立即失效
  await bob.ok("POST", `/o/${orgId}/im/channels/${grpId}/messages/${fileMsg.message.id}/recall`, {});
  assert.equal((await alice.raw("GET", `/o/${orgId}/im/channels/${grpId}/files/${up.file.id}`)).status, 404, "P0-02：消息撤回后旧附件链接必须立即失效");

  const toRecall = await bob.ok("POST", `/o/${orgId}/im/channels/${grpId}/messages`, { content: "撤回关键词 deltaSecret" });
  await bob.ok("POST", `/o/${orgId}/im/channels/${grpId}/messages/${toRecall.message.id}/recall`, {});
  const afterRecall = await alice.ok("GET", `/o/${orgId}/im/channels/${grpId}/messages`);
  const recalledRow = afterRecall.messages.find(m => m.id === toRecall.message.id);
  assert.ok(recalledRow.recalledAt > 0 && recalledRow.content === "");
  const searchRecalled = await alice.ok("GET", `/o/${orgId}/im/channels/${grpId}/search?q=deltaSecret`);
  assert.equal(searchRecalled.messages.length, 0, "已撤回消息不能被搜索命中");
  log("3. Group history cutoff (P0-01 WS filter), attachment auth (P0-02), edit, reactions & recall passed");

  // 4. 部门群动态同步（增减部门成员自动同步进出部门群）
  const dept = await alice.ok("POST", `/o/${orgId}/groups`, { name: "研发部" });
  await alice.ok("PUT", `/o/${orgId}/groups/${dept.id}/members`, { userIds: [alice.userId, bob.userId] });
  const deptCh = await alice.ok("POST", `/o/${orgId}/im/channels`, { kind: "dept", deptId: dept.id });
  await alice.ok("POST", `/o/${orgId}/im/channels/${deptCh.channel.id}/messages`, { content: "部门群早期消息" });

  // 把 Carol 加入研发部，同时把 Bob 移出研发部
  await alice.ok("PUT", `/o/${orgId}/groups/${dept.id}/members`, { userIds: [alice.userId, carol.userId] });
  await waitFor("carol synced into dept channel", async () => {
    const r = await carol.raw("GET", `/o/${orgId}/im/channels/${deptCh.channel.id}/messages`);
    if (!r.ok) return false;
    const j = await r.json();
    return j.messages.some(m => m.content === "部门群早期消息");
  });
  await waitFor("bob removed from dept channel", async () => {
    const r = await bob.raw("GET", `/o/${orgId}/im/channels/${deptCh.channel.id}/messages`);
    return r.status === 403;
  });

  // R4-P0-05：交叉验证 /spaces/directory 入口变更部门成员（统一 roster.version + 同事务 IM 出箱）
  const dirSnap1 = await alice.ok("GET", `/o/${orgId}/spaces/directory`);
  await alice.ok("POST", `/o/${orgId}/spaces/directory`, {
    action: "assign",
    version: dirSnap1.version,
    user: carol.userId,
    groups: [],
  });
  await waitFor("R4-P0-05: carol removed from dept channel via /spaces/directory", async () => {
    const r = await carol.raw("GET", `/o/${orgId}/im/channels/${deptCh.channel.id}/messages`);
    return r.status === 403;
  });
  const dirSnap2 = await alice.ok("GET", `/o/${orgId}/spaces/directory`);
  await alice.ok("POST", `/o/${orgId}/spaces/directory`, {
    action: "assign",
    version: dirSnap2.version,
    user: bob.userId,
    groups: [dept.id],
  });
  await waitFor("R4-P0-05: bob re-added to dept channel via /spaces/directory", async () => {
    const r = await bob.raw("GET", `/o/${orgId}/im/channels/${deptCh.channel.id}/messages`);
    return r.ok;
  });
  log("4. Dept-bound channel dynamic sync (both /groups and /spaces/directory R4-P0-05) passed");

  // 5. Phase 2：两层 RTC 配置（部署默认 -> 组织加密覆盖）与连通性测试
  const rtcDefault = await alice.ok("GET", `/o/${orgId}/im/rtc-status`);
  assert.equal(rtcDefault.configured, true);
  assert.equal(rtcDefault.source, "default");

  const orgCfg = await alice.ok("GET", `/o/${orgId}/config`);
  const rtcServiceId = "LKORG01";
  await alice.ok("POST", `/o/${orgId}/config/ops`, {
    baseRev: orgCfg.rev,
    ops: [
      {
        op: "put",
        coll: "services",
        item: {
          id: rtcServiceId,
          name: "公司自建 LiveKit",
          kind: "livekit",
          baseURL: `ws://127.0.0.1:${LK_PORT}`,
          apiKey: LK_ORG_KEY,
          model: "",
          language: "",
          extraHeaders: "",
        },
      },
      { op: "active", category: "rtc", serviceID: rtcServiceId },
    ],
    secrets: { [`service.${rtcServiceId}`]: LK_ORG_SECRET },
  });
  const rtcTest = await alice.ok("POST", `/o/${orgId}/config/rtc-test`, { serviceId: rtcServiceId });
  assert.equal(rtcTest.ok, true);
  assert.equal(rtcTest.source, "org");
  assert.ok(lkCalls.some((c) => c.path.endsWith("/ListRooms") && c.iss === LK_ORG_KEY), "组织测试连接应使用组织加密密钥");
  const rtcOrg = await alice.ok("GET", `/o/${orgId}/im/rtc-status`);
  assert.equal(rtcOrg.source, "org");
  log("5. Two-tier LiveKit RTC config & encrypted org override passed");

  // 6. Phase 2：1:1 呼叫多端响铃、接听同步停铃、P0-06 初始 Token 不预授 screen_share、P1-10 主叫不可 decline、挂断删房
  const wsBob2 = bob.connectOrgWs(orgId);
  await wsBob2.ready;
  const dmCall = await alice.ok("POST", `/o/${orgId}/im/channels/${dmId}/meetings`, {
    kind: "direct_video",
    platform: "desktop",
  });
  assert.equal(dmCall.meeting.status, "ringing");
  assert.equal(dmCall.rtc.canScreenShare, true);
  const aliceLkClaims = decodeJwtPayload(dmCall.rtc.token);
  assert.equal(aliceLkClaims.iss, LK_ORG_KEY);
  assert.deepEqual(aliceLkClaims.video.canPublishSources, ["camera", "microphone"], "P0-06：初始令牌仅授 camera/microphone，取得共享锁后才由服务端授予 screen_share");
  // P1-10：主叫方不可调用 decline 拒接自己发起的响铃通话
  assert.equal(
    (await alice.no("POST", `/o/${orgId}/im/channels/${dmId}/meetings/${dmCall.meeting.id}/decline`, {})).status,
    403,
    "P1-10：主叫不可 decline 自己的通话",
  );

  await waitFor("bob device 1 got call_invite", () =>
    wsBob.events.some((e) => e.type === "call_invite" && e.call.meetingId === dmCall.meeting.id)
  );
  await waitFor("bob device 2 got call_invite", () =>
    wsBob2.events.some((e) => e.type === "call_invite" && e.call.meetingId === dmCall.meeting.id)
  );

  // Bob 在手机端接听 -> 移动端 Token 不能推屏幕共享，且 Bob 的两台设备同时收到 call_handled 停铃
  const bobJoin = await bob.ok("POST", `/o/${orgId}/im/channels/${dmId}/meetings/${dmCall.meeting.id}/join`, {
    platform: "mobile",
  });
  assert.equal(bobJoin.meeting.status, "active");
  assert.equal(bobJoin.rtc.canScreenShare, false);
  const bobLkClaims = decodeJwtPayload(bobJoin.rtc.token);
  assert.deepEqual(bobLkClaims.video.canPublishSources, ["camera", "microphone"]);
  await waitFor("bob device 2 stopped ringing", () =>
    wsBob2.events.some((e) => e.type === "call_handled" && e.meetingId === dmCall.meeting.id && e.reason === "accepted")
  );
  await bob.ok("POST", `/o/${orgId}/im/channels/${dmId}/meetings/${dmCall.meeting.id}/leave`, {});
  await waitFor("dm meeting ended + DeleteRoom called", () =>
    lkCalls.some((c) => c.path.endsWith("/DeleteRoom") && c.body.room === `${orgId}:${dmCall.meeting.id}`)
  );
  wsBob2.ws.close();
  log("6. 1:1 multi-device ringing, stop-ringing & platform token grants passed");

  // 7. Phase 2：1:1 响铃超时自动转为未接（DO alarm）
  const missedCall = await alice.ok("POST", `/o/${orgId}/im/channels/${dmId}/meetings`, {
    kind: "direct_audio",
    platform: "desktop",
  });
  await waitFor("missed call alarm fires", () =>
    wsBob.events.some((e) => e.type === "call_handled" && e.meetingId === missedCall.meeting.id && e.reason === "missed")
  );
  await waitFor("meeting_ended missed broadcast", () =>
    wsAlice1.events.some((e) => e.type === "meeting_ended" && e.meetingId === missedCall.meeting.id && e.status === "missed")
  );
  log("7. 1:1 ringing timeout alarm (missed) passed");

  // 8. Phase 2：群 Huddle、P0-06 / R4-P0-03 终端与连接代次绑定 + R4-P0-04 未确认授权持久化与撤旧授新 + R3-P1-04 同秒 SID 裁决
  const grpCall = await alice.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings`, {
    kind: "group_meeting",
    platform: "desktop",
  });
  const aliceRtcId = grpCall.rtc.identity;
  assert.ok(aliceRtcId.startsWith(`u:${alice.userId}#g`), `R4-P0-03：LiveKit identity 必须绑定连接代次，实际 ${aliceRtcId}`);
  const bobJoin1 = await bob.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/join`, { platform: "desktop" });
  const bobRtcId1 = bobJoin1.rtc.identity;
  const carolJoin1 = await carol.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/join`, { platform: "mobile" });
  const carolRtcId1 = carolJoin1.rtc.identity;
  assert.ok(carolRtcId1.startsWith(`u:${carol.userId}#g`));

  const bobListWithCall = await bob.ok("GET", `/o/${orgId}/im/channels`);
  const grpSummary = bobListWithCall.channels.find((c) => c.id === grpId);
  assert.equal(grpSummary?.activeMeetingId, grpCall.meeting.id);
  assert.equal(grpSummary?.activeMeetingCount, 3);

  // 移动端、缺省平台及伪造 platform=desktop 的移动端 UA 尝试发起屏幕共享 -> 均 403（P0-06）
  assert.equal(
    (await carol.no("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/screen-share/claim`, { platform: "mobile" })).status,
    403,
    "移动端严禁发起屏幕共享",
  );
  assert.equal(
    (await carol.no("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/screen-share/claim`, {})).status,
    403,
    "P0-06：缺省平台默认受限，禁止发起屏幕共享",
  );
  const spoofRes = await carol.raw(
    "POST",
    `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/screen-share/claim`,
    { platform: "desktop" },
    { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" },
  );
  assert.equal(spoofRes.status, 403, "P0-06：移动端 UA 伪造 platform=desktop 必须被服务端拒绝");

  // R4-P0-03：同账号另一桌面会话在移动端参会期间或另一会话参会期间代为 claim -> 均 403
  const bobDesk2 = new User("bob-desk-2");
  await bobDesk2.login({ sub: "im-bob", email: "bob@example.test", name: "Bob" });
  assert.equal(bobDesk2.userId, bob.userId, "bobDesk2 必须是 Bob 同一账号的另一会话");
  assert.equal(
    (await bobDesk2.no("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/screen-share/claim`, { platform: "desktop" })).status,
    403,
    "R4-P0-03：同账号未参会的另一桌面会话严禁代为 claim 屏幕共享",
  );
  assert.equal(
    (await carol.no("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/screen-share/claim`, { platform: "desktop" })).status,
    403,
    "R4-P0-03：以移动端身份入会的会话即使随后声称 desktop 也必须拒绝 claim",
  );

  // Alice 桌面共享 -> LiveKit UpdateParticipant 授予绑定实例 aliceRtcId 大写 SCREEN_SHARE -> Bob 未强制抢占报 409 ->
  // NEW-P0-01：若撤销旧共享者失败，绝不授予新共享者并返回 503；成功时先撤 Alice 再授 Bob
  const lkBeforeClaim = lkCalls.length;
  await alice.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/screen-share/claim`, { platform: "desktop", rtcIdentity: aliceRtcId });
  const aliceGrantCall = lkCalls.slice(lkBeforeClaim).find(
    (c) => c.path.endsWith("/UpdateParticipant") && c.body.identity === aliceRtcId,
  );
  assert.ok(aliceGrantCall, "P0-06 / R4-P0-03：取得共享锁后服务端必须对连接实例调用 LiveKit UpdateParticipant");
  assert.deepEqual(aliceGrantCall.body.permission.canPublishSources, ["CAMERA", "MICROPHONE", "SCREEN_SHARE"]);

  const conflict = await bob.no("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/screen-share/claim`, { platform: "desktop", force: false });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.conflict, true);

  // NEW-P0-01：注入 LiveKit 撤销失败 -> 强制接管返回 503，绝不发给 Bob 授权，旧共享者仍为 Alice
  const lkBeforeFailTakeover = lkCalls.length;
  failNextLkUpdate = true;
  const failedTakeover = await bob.no("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/screen-share/claim`, { platform: "desktop", force: true });
  assert.equal(failedTakeover.status, 503, "NEW-P0-01：撤销旧共享者失败时必须中止抢占返回 503");
  const failedUpdates = lkCalls.slice(lkBeforeFailTakeover).filter((c) => c.path.endsWith("/UpdateParticipant"));
  assert.equal(failedUpdates.length, 1, "NEW-P0-01：撤销失败后绝不能继续授予新共享者权限");
  assert.equal(failedUpdates[0].body.identity, aliceRtcId);
  const activeAfterFail = await alice.ok("GET", `/o/${orgId}/im/channels/${grpId}/meetings/active`);
  assert.equal(activeAfterFail.meeting?.screenSharerId, `u:${alice.userId}`, "NEW-P0-01：撤销失败后本地共享锁仍归原共享者");

  const lkBeforeTakeover = lkCalls.length;
  await bob.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/screen-share/claim`, { platform: "desktop", force: true, rtcIdentity: bobRtcId1 });
  const takeoverUpdates = lkCalls.slice(lkBeforeTakeover).filter((c) => c.path.endsWith("/UpdateParticipant"));
  assert.equal(takeoverUpdates.length, 2, "P0-06：抢占共享必须先撤旧共享者再授新共享者");
  assert.equal(takeoverUpdates[0].body.identity, aliceRtcId);
  assert.deepEqual(takeoverUpdates[0].body.permission.canPublishSources, ["CAMERA", "MICROPHONE"]);
  assert.equal(takeoverUpdates[1].body.identity, bobRtcId1);
  assert.deepEqual(takeoverUpdates[1].body.permission.canPublishSources, ["CAMERA", "MICROPHONE", "SCREEN_SHARE"]);

  await waitFor("alice got screen_share_revoked", () =>
    wsAlice1.events.some((e) => e.type === "screen_share_revoked" && e.meetingId === grpCall.meeting.id)
  );

  // R3-P0-01 / R4-P0-04：主动 release 屏幕共享时若 LiveKit 撤权失败，必须返回 503 并保留锁；另一端立即抢占若远端仍失败也返回 503，绝不双共享
  failNextLkUpdate = true;
  const failedRelease = await bob.no("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/screen-share/release`, {});
  assert.equal(failedRelease.status, 503, "R3-P0-01：LiveKit 撤权失败时 release 必须返回 503");
  const activeAfterFailedRelease = await alice.ok("GET", `/o/${orgId}/im/channels/${grpId}/meetings/active`);
  assert.equal(activeAfterFailedRelease.meeting?.screenSharerId, `u:${bob.userId}`, "R3-P0-01：release 失败不得提前清空本地共享锁");
  // 另一端立即无 force 抢占 -> 409；带 force 但 LiveKit 仍失败 -> 503
  assert.equal(
    (await alice.no("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/screen-share/claim`, { platform: "desktop", force: false })).status,
    409,
    "R4-P0-04：release 失败后另一端无 force 抢占仍必须冲突 409",
  );
  failNextLkUpdate = true;
  assert.equal(
    (await alice.no("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/screen-share/claim`, { platform: "desktop", force: true })).status,
    503,
    "R4-P0-04：release 失败后另一端强制抢占若远端撤权仍失败必须返回 503",
  );
  // 恢复后 release 成功并清空锁
  await bob.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/screen-share/release`, {});
  const activeAfterRelease = await alice.ok("GET", `/o/${orgId}/im/channels/${grpId}/meetings/active`);
  assert.equal(activeAfterRelease.meeting?.screenSharerId, null, "R3-P0-01：LiveKit 确认撤权后应释放共享锁");

  // R4-P0-04：模拟远端授权响应丢失/报错（未确认授权已提前持久化到 revoking+cleanup），随后 Bob 抢占必须先撤销 Alice 再授 Bob
  failNextLkUpdate = true;
  const failedGrant = await alice.no("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/screen-share/claim`, { platform: "desktop" });
  assert.equal(failedGrant.status, 503, "R4-P0-04：LiveKit 授权响应失败应返回 503 并持久化待撤权补偿");
  const lkBeforePostFailClaim = lkCalls.length;
  await bob.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/screen-share/claim`, { platform: "desktop" });
  const postFailUpdates = lkCalls.slice(lkBeforePostFailClaim).filter((c) => c.path.endsWith("/UpdateParticipant"));
  assert.equal(postFailUpdates.length, 2, "R4-P0-04：未确认授权后其他成员 claim 必须先撤旧实例再授新实例");
  assert.equal(postFailUpdates[0].body.identity, aliceRtcId);
  assert.deepEqual(postFailUpdates[0].body.permission.canPublishSources, ["CAMERA", "MICROPHONE"]);
  assert.equal(postFailUpdates[1].body.identity, bobRtcId1);
  assert.deepEqual(postFailUpdates[1].body.permission.canPublishSources, ["CAMERA", "MICROPHONE", "SCREEN_SHARE"]);

  // R4-P0-03：Bob 正在桌面共享时，另一台移动设备接管入会 -> 立即撤销旧桌面实例共享并驱逐旧连接
  const lkBeforeSwitch = lkCalls.length;
  const bobMobSwitch = await bobDesk2.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/join`, { platform: "mobile" });
  assert.notEqual(bobMobSwitch.rtc.identity, bobRtcId1, "R4-P0-03：切换终端入会必须签发新的连接代次 identity");
  assert.ok(
    lkCalls.slice(lkBeforeSwitch).some((c) => c.path.endsWith("/UpdateParticipant") && c.body.identity === bobRtcId1),
    "R4-P0-03：切换终端入会前必须先收回旧桌面实例的 SCREEN_SHARE",
  );
  assert.ok(
    lkCalls.slice(lkBeforeSwitch).some((c) => c.path.endsWith("/RemoveParticipant") && c.body.identity === bobRtcId1),
    "R4-P0-03：切换终端入会前必须驱逐被取代的旧连接实例",
  );
  const activeAfterSwitch = await alice.ok("GET", `/o/${orgId}/im/channels/${grpId}/meetings/active`);
  assert.equal(activeAfterSwitch.meeting?.screenSharerId, null, "R4-P0-03：切到移动端后原桌面共享锁必须清空");
  // Bob 切回桌面会话继续后续测试
  const bobJoin2 = await bob.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/join`, { platform: "desktop" });
  const bobRtcIdPreRace = bobJoin2.rtc.identity;

  // R5-P0-01（验收证据 1）：同账号移动端 A（bobDesk2）先发起 join 并写入 join_gen 后，在 RemoveParticipant 处暂停；
  // 期间桌面端 B（bob）并发 join 并推进到更新的 join_gen 拿到新 Token；移动端 A 恢复后必须返回 409，绝不能拿到桌面端 B 的 rtc_identity！
  let releaseMobileRemove = null;
  let mobileRemoveEntered = null;
  const mobileRemoveArrived = new Promise((r) => { mobileRemoveEntered = r; });
  lkHook = async (url, parsed) => {
    if (url === "/twirp/livekit.RoomService/RemoveParticipant" && parsed.identity === bobRtcIdPreRace && !releaseMobileRemove) {
      let releaseFn;
      const gate = new Promise((r) => { releaseFn = r; });
      releaseMobileRemove = releaseFn;
      mobileRemoveEntered?.();
      await gate;
    }
    return null;
  };
  let bobRtcId = bobRtcIdPreRace;
  try {
    const mobileJoinPromise = bobDesk2.raw("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/join`, {
      platform: "mobile",
    });
    await mobileRemoveArrived;
    // 移动端 A 正在等待时，桌面端 B 并发入会并推进代次
    const desktopJoinWinner = await bob.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/join`, {
      platform: "desktop",
    });
    bobRtcId = desktopJoinWinner.rtc.identity;
    assert.notEqual(bobRtcId, bobRtcIdPreRace, "R5-P0-01：桌面端 B 必须获得递增的新连接代次 rtc_identity");
    // 放行迟到的移动端 A
    releaseMobileRemove?.();
    const mobileJoinRes = await mobileJoinPromise;
    assert.equal(mobileJoinRes.status, 409, `R5-P0-01：被并发新连接取代的迟到移动端入会必须返回 409，实际 ${mobileJoinRes.status}`);
    const mobileErrBody = await mobileJoinRes.json().catch(() => ({}));
    assert.equal(mobileErrBody.rtc, undefined, "R5-P0-01：迟到移动端 409 响应绝不得包含任何 RTC Token 或新连接身份");
    // 移动端 A 即使携带桌面端 B 的 rtcIdentity 也绝不能代为发起屏幕共享
    assert.equal(
      (await bobDesk2.no("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/screen-share/claim`, {
        platform: "desktop",
        rtcIdentity: bobRtcId,
      })).status,
      403,
      "R5-P0-01：非当前参会 Session 即使携带桌面端 B 的 rtcIdentity 也不得 claim 屏幕共享",
    );
  } finally {
    releaseMobileRemove?.();
    lkHook = null;
  }

  // R5-P0-02（验收证据 2）：慢授权 RPC（延迟 3.3s > 旧 3s alarm 窗口）+ 另一人并发强制抢占；
  // 校验 alarm 绝不提前撤权、两路经 withScreenShareLock 严格串行，LiveKit 调用顺序严格为 [grant Bob, revoke Bob, grant Alice]
  const lkBeforeSlowGrant = lkCalls.length;
  let bobGrantStarted = null;
  const bobGrantEntered = new Promise((r) => { bobGrantStarted = r; });
  lkHook = async (url, parsed) => {
    if (
      url === "/twirp/livekit.RoomService/UpdateParticipant"
      && parsed.identity === bobRtcId
      && parsed.permission?.canPublishSources?.includes("SCREEN_SHARE")
    ) {
      bobGrantStarted?.();
      await new Promise((r) => setTimeout(r, 3300));
    }
    return null;
  };
  try {
    const bobSlowClaimP = bob.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/screen-share/claim`, {
      platform: "desktop",
      rtcIdentity: bobRtcId,
    });
    await bobGrantEntered;
    // 在 Bob 授权 RPC 耗时 3.3s 期间，Alice 同时发起 force=true 抢占
    const aliceConcurrentClaimP = alice.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/screen-share/claim`, {
      platform: "desktop",
      force: true,
      rtcIdentity: aliceRtcId,
    });
    const [bobSlowRes, aliceConcRes] = await Promise.all([bobSlowClaimP, aliceConcurrentClaimP]);
    assert.equal(bobSlowRes.ok, true, "R5-P0-02：3.3s 慢授权在持锁期间不得被 alarm 误撤");
    assert.equal(aliceConcRes.ok, true);
    const seqUpdates = lkCalls.slice(lkBeforeSlowGrant).filter((c) => c.path.endsWith("/UpdateParticipant"));
    assert.equal(seqUpdates.length, 3, `R5-P0-02：慢授权+并发抢占必须严格串行产生 3 次 UpdateParticipant，实际 ${seqUpdates.length}`);
    assert.equal(seqUpdates[0].body.identity, bobRtcId);
    assert.deepEqual(seqUpdates[0].body.permission.canPublishSources, ["CAMERA", "MICROPHONE", "SCREEN_SHARE"]);
    assert.equal(seqUpdates[1].body.identity, bobRtcId);
    assert.deepEqual(seqUpdates[1].body.permission.canPublishSources, ["CAMERA", "MICROPHONE"]);
    assert.equal(seqUpdates[2].body.identity, aliceRtcId);
    assert.deepEqual(seqUpdates[2].body.permission.canPublishSources, ["CAMERA", "MICROPHONE", "SCREEN_SHARE"]);
  } finally {
    lkHook = null;
  }

  // R5-P1-01：旧终端（bobDesk2 / 旧 rtcIdentity）迟到的 leave、heartbeat、screen-share/release 必须返回 stale:true 且对新终端零副作用
  const staleHeartbeat = await bobDesk2.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/heartbeat`, {
    rtcIdentity: bobRtcIdPreRace,
  });
  assert.equal(staleHeartbeat.stale, true, "R5-P1-01：旧终端 heartbeat 必须返回 stale=true");
  const staleLeave = await bobDesk2.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/leave`, {
    rtcIdentity: bobRtcIdPreRace,
  });
  assert.equal(staleLeave.stale, true, "R5-P1-01：旧终端 leave 必须返回 stale=true 且不踢掉新终端");
  const activeAfterStaleLeave = await alice.ok("GET", `/o/${orgId}/im/channels/${grpId}/meetings/active`);
  assert.equal(
    activeAfterStaleLeave.meeting?.participants.find((p) => p.userId === bob.userId)?.state,
    "joined",
    "R5-P1-01：旧终端迟到 leave 不得把新终端状态改为 left",
  );
  // 切给 Bob 屏幕共享后，用旧终端调用 screen-share/release 必须无副作用
  await bob.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/screen-share/claim`, {
    platform: "desktop",
    force: true,
    rtcIdentity: bobRtcId,
  });
  const staleRelease = await bobDesk2.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/screen-share/release`, {
    rtcIdentity: bobRtcIdPreRace,
  });
  assert.equal(staleRelease.stale, true, "R5-P1-01：旧终端 screen-share/release 必须返回 stale=true");
  const activeAfterStaleRelease = await alice.ok("GET", `/o/${orgId}/im/channels/${grpId}/meetings/active`);
  assert.equal(activeAfterStaleRelease.meeting?.screenSharerId, `u:${bob.userId}`, "R5-P1-01：旧终端 release 不得释放新终端的共享锁");
  await bob.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/screen-share/release`, { rtcIdentity: bobRtcId });

  // NEW-P0-02 / R4-P1-05：一次性绑定接听票据（主动撤回 403、成功消费一次、重放 403、跨用户使用 403、已消费票据超时撤回精准退出该代次不误伤新连接）
  const revokedTicket = await carol.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/answer-ticket`, {});
  await carol.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/answer-ticket/revoke`, { ticket: revokedTicket.ticket });
  assert.equal(
    (await carol.no("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/join`, {
      platform: "desktop",
      answerTicket: revokedTicket.ticket,
    })).status,
    403,
    "R4-P1-05：CallKit 超时主动撤回后的接听票据必须立即失效（403）",
  );

  const carolTicket = await carol.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/answer-ticket`, {});
  assert.ok(typeof carolTicket.ticket === "string" && carolTicket.ticket.length >= 32);
  // 跨用户盗用票据必须拒绝
  const stolenTicketRes = await bob.no("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/join`, {
    platform: "desktop",
    answerTicket: carolTicket.ticket,
  });
  assert.equal(stolenTicketRes.status, 403, "NEW-P0-02：他人不可使用其他用户的接听票据");
  // 本人首次消费应成功
  const carolJoin2 = await carol.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/join`, {
    platform: "desktop",
    answerTicket: carolTicket.ticket,
  });
  const carolConsumedRtcId = carolJoin2.rtc.identity;
  // 重放同一票据必须 403
  const replayTicketRes = await carol.no("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/join`, {
    platform: "desktop",
    answerTicket: carolTicket.ticket,
  });
  assert.equal(replayTicketRes.status, 403, "NEW-P0-02：一次性接听票据重放必须返回 403");
  // R4-P1-05 / R6-P2-05：票据已被 join 消费后，CallKit 12s 超时触发 answer-ticket/revoke -> 必须精准撤回该消费代次连接，
  // 且该已失效代次即便随后收到迟到的 LiveKit participant_joined 也不得复活参会态
  const lkBeforeConsumedRevoke = lkCalls.length;
  const consumedRevokeRes = await carol.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/answer-ticket/revoke`, {
    ticket: carolTicket.ticket,
  });
  assert.equal(consumedRevokeRes.evictedConsumed, true, "R4-P1-05：已消费票据被撤回时必须精准清理该消费代次的参会态");
  assert.ok(
    lkCalls.slice(lkBeforeConsumedRevoke).some((c) => c.path.endsWith("/RemoveParticipant") && c.body.identity === carolConsumedRtcId),
    "R4-P1-05：撤回已消费票据必须向 LiveKit 驱逐该代次连接",
  );
  // R6-P2-05：向已撤回的 carolConsumedRtcId 注入迟到的 participant_joined Webhook -> 必须立即踢出，绝不复活为 joined
  const revokeWhNow = Math.floor(Date.now() / 1000);
  const revokeLateBody = JSON.stringify({
    id: `ev-late-revoked-gen-${revokeWhNow}`,
    event: "participant_joined",
    createdAt: revokeWhNow,
    room: { sid: "RM_GRP_1", name: `${orgId}:${grpCall.meeting.id}`, metadata: JSON.stringify({ channelId: grpId }) },
    participant: { sid: "PA_CAROL_LATE_REVOKED", identity: carolConsumedRtcId },
  });
  const revokeLateJwt = signHs256(
    { iss: LK_ORG_KEY, nbf: revokeWhNow - 5, exp: revokeWhNow + 60, sha256: createHash("sha256").update(revokeLateBody).digest("base64") },
    LK_ORG_SECRET,
  );
  const lkBeforeLateRevoked = lkCalls.length;
  const lateRevokedWh = await fetch(`${BASE}/api/rtc/webhook/${orgId}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${revokeLateJwt}` },
    body: revokeLateBody,
  });
  assert.equal(lateRevokedWh.status, 200);
  assert.ok(
    lkCalls.slice(lkBeforeLateRevoked).some((c) => c.path.endsWith("/RemoveParticipant") && c.body.identity === carolConsumedRtcId),
    "R6-P2-05：已失效连接代次的迟到 participant_joined 必须触发 LiveKit RemoveParticipant",
  );
  const activeAfterLateRevoked = await alice.ok("GET", `/o/${orgId}/im/channels/${grpId}/meetings/active`);
  assert.equal(
    activeAfterLateRevoked.meeting?.participants.find((p) => p.userId === carol.userId)?.state,
    "left",
    "R6-P2-05：已失效连接代次的迟到 participant_joined 绝不得恢复 joined 参会态",
  );
  // Carol 随后重新正常入会获得新代次，再次对旧票据调用 revoke 绝不得误踢新连接！
  const carolFreshJoin = await carol.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/join`, {
    platform: "desktop",
  });
  const carolRtcId = carolFreshJoin.rtc.identity;
  assert.notEqual(carolRtcId, carolConsumedRtcId);
  const secondConsumedRevoke = await carol.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/answer-ticket/revoke`, {
    ticket: carolTicket.ticket,
  });
  assert.equal(secondConsumedRevoke.evictedConsumed, false, "R4-P1-05：旧票据再次撤回不得误伤后续新连接代次");
  const activeAfterCarolFresh = await alice.ok("GET", `/o/${orgId}/im/channels/${grpId}/meetings/active`);
  assert.equal(
    activeAfterCarolFresh.meeting?.participants.find((p) => p.userId === carol.userId)?.state,
    "joined",
    "R4-P1-05：新连接代次必须保持 joined",
  );

  // 通话纪要：一通电话同时只有一个人记录，其他人看得到是谁；停止后别人可以再记录（整理、分享见 call-notes-e2e.mjs）
  const notesPath = `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/notes`;
  const recording = await carol.ok("POST", notesPath, { rtcIdentity: carolRtcId });
  assert.equal(recording.meeting.notesBy, `u:${carol.userId}`);
  assert.equal((await bob.no("POST", notesPath, {})).status, 409);
  await carol.ok("POST", `${notesPath}/stop`, {});
  assert.equal((await alice.ok("GET", `/o/${orgId}/im/channels/${grpId}/meetings/active`)).meeting.notesBy, null);

  // LiveKit Webhook 验签：伪造签名 401，NEW-P1-04 / R3-P1-04 / R5-P1-02 校验同秒不同 SID 经 LiveKit GetParticipant 裁决及异步等待期间状态变化保护
  const nowSec = Math.floor(Date.now() / 1000);
  const sendWh = async (payload) => {
    const body = JSON.stringify(payload);
    const s = createHash("sha256").update(body).digest("base64");
    const j = signHs256({ iss: LK_ORG_KEY, nbf: nowSec - 5, exp: nowSec + 60, sha256: s }, LK_ORG_SECRET);
    return fetch(`${BASE}/api/rtc/webhook/${orgId}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${j}` },
      body,
    });
  };
  // R3-P1-04：同秒内先到达 PA_BOB_NEW joined，再到达同秒 PA_BOB_OLD_SAME_SEC joined，LiveKit GetParticipant 裁决 PA_BOB_NEW 为活跃实例
  liveParticipantSidByIdentity.set(bobRtcId, "PA_BOB_NEW");
  const joinWh = await sendWh({
    id: `ev-join-${nowSec}`,
    event: "participant_joined",
    createdAt: nowSec,
    room: { sid: "RM_GRP_1", name: `${orgId}:${grpCall.meeting.id}`, metadata: JSON.stringify({ channelId: grpId }) },
    participant: { sid: "PA_BOB_NEW", identity: bobRtcId },
  });
  assert.equal(joinWh.status, 200);
  const sameSecOldJoinWh = await sendWh({
    id: `ev-join-old-samesec-${nowSec}`,
    event: "participant_joined",
    createdAt: nowSec,
    room: { sid: "RM_GRP_1", name: `${orgId}:${grpCall.meeting.id}`, metadata: JSON.stringify({ channelId: grpId }) },
    participant: { sid: "PA_BOB_OLD_SAME_SEC", identity: bobRtcId },
  });
  assert.equal(sameSecOldJoinWh.status, 200);
  assert.ok(
    lkCalls.some((c) => c.path.endsWith("/GetParticipant") && c.body.identity === bobRtcId),
    "R3-P1-04：同秒不同 SID 乱序 joined 必须通过 LiveKit GetParticipant 裁决",
  );
  const staleLeftWh = await sendWh({
    id: `ev-left-stale-${nowSec}`,
    event: "participant_left",
    createdAt: nowSec,
    room: { sid: "RM_GRP_1", name: `${orgId}:${grpCall.meeting.id}`, metadata: JSON.stringify({ channelId: grpId }) },
    participant: { sid: "PA_BOB_OLD_SAME_SEC", identity: bobRtcId },
  });
  assert.equal(staleLeftWh.status, 200);
  const activeAfterStale = await alice.ok("GET", `/o/${orgId}/im/channels/${grpId}/meetings/active`);
  assert.equal(
    activeAfterStale.meeting?.participants.find((p) => p.userId === bob.userId)?.state,
    "joined",
    "R3-P1-04：同秒旧 SID 的乱序 joined + left 不得覆写或误踢当前活跃实例 PA_BOB_NEW",
  );

  // R5-P1-02：等待 GetParticipant 远端裁决期间 Bob 主动离开会议，迟到的 GetParticipant ACTIVE 快照绝不得将已离开的 Bob 复活为 joined
  let releaseGetPart = null;
  let getPartEntered = null;
  const getPartArrived = new Promise((r) => { getPartEntered = r; });
  lkHook = async (url, parsed) => {
    if (url === "/twirp/livekit.RoomService/GetParticipant" && parsed.identity === bobRtcId && !releaseGetPart) {
      let rel;
      const gate = new Promise((r) => { rel = r; });
      releaseGetPart = rel;
      getPartEntered?.();
      await gate;
      return { status: 200, body: { sid: "PA_BOB_RACE_STALE", identity: bobRtcId, state: "ACTIVE" } };
    }
    return null;
  };
  try {
    const delayedWhPromise = sendWh({
      id: `ev-join-race-${nowSec}`,
      event: "participant_joined",
      createdAt: nowSec,
      room: { sid: "RM_GRP_1", name: `${orgId}:${grpCall.meeting.id}`, metadata: JSON.stringify({ channelId: grpId }) },
      participant: { sid: "PA_BOB_RACE_STALE", identity: bobRtcId },
    });
    await getPartArrived;
    // 在 GetParticipant 阻塞期间，Bob 主动离会
    await bob.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/leave`, { rtcIdentity: bobRtcId });
    releaseGetPart?.();
    const delayedWhRes = await delayedWhPromise;
    assert.equal(delayedWhRes.status, 200);
    const activeAfterRace = await alice.ok("GET", `/o/${orgId}/im/channels/${grpId}/meetings/active`);
    assert.equal(
      activeAfterRace.meeting?.participants.find((p) => p.userId === bob.userId)?.state,
      "left",
      "R5-P1-02：GetParticipant 阻塞期间参与者已离会，条件提交必须拒绝迟到裁决，不得复活为 joined",
    );
  } finally {
    releaseGetPart?.();
    lkHook = null;
  }

  // Bob 重新入会并测试同秒合法离开（验证新连接代次 UPSERT 清空旧 connection_sid/seen_left_sids 后 Webhook 正常生效）
  const bobRejoin = await bob.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/join`, { platform: "desktop" });
  const bobRtcIdFinal = bobRejoin.rtc.identity;
  const finalNowSec = Math.floor(Date.now() / 1000);
  liveParticipantSidByIdentity.set(bobRtcIdFinal, "PA_BOB_FINAL");
  await sendWh({
    id: `ev-join-final-${finalNowSec}`,
    event: "participant_joined",
    createdAt: finalNowSec,
    room: { sid: "RM_GRP_1", name: `${orgId}:${grpCall.meeting.id}`, metadata: JSON.stringify({ channelId: grpId }) },
    participant: { sid: "PA_BOB_FINAL", identity: bobRtcIdFinal },
  });

  // 正常匹配当前连接 sid（PA_BOB_FINAL）的同秒 participant_left 才真正将 Bob 置为 left，并验证验签与幂等去重
  const whBody = JSON.stringify({
    id: `ev-left-${finalNowSec}`,
    event: "participant_left",
    createdAt: finalNowSec,
    room: { sid: "RM_GRP_1", name: `${orgId}:${grpCall.meeting.id}`, metadata: JSON.stringify({ channelId: grpId }) },
    participant: { sid: "PA_BOB_FINAL", identity: bobRtcIdFinal },
  });
  const badWh = await fetch(`${BASE}/api/rtc/webhook/${orgId}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer invalid.jwt.sig" },
    body: whBody,
  });
  assert.equal(badWh.status, 401);
  const sha = createHash("sha256").update(whBody).digest("base64");
  const goodJwt = signHs256({ iss: LK_ORG_KEY, nbf: finalNowSec - 5, exp: finalNowSec + 60, sha256: sha }, LK_ORG_SECRET);
  const goodWh = await fetch(`${BASE}/api/rtc/webhook/${orgId}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${goodJwt}` },
    body: whBody,
  });
  assert.equal(goodWh.status, 200);
  const activeAfterLegitLeft = await alice.ok("GET", `/o/${orgId}/im/channels/${grpId}/meetings/active`);
  assert.equal(
    activeAfterLegitLeft.meeting?.participants.find((p) => p.userId === bob.userId)?.state,
    "left",
    "R3-P1-04：活跃实例 PA_BOB_FINAL 的同秒合法离开应正常置为 left",
  );
  // 重复投递同一 eventId 不应报错或重复生效
  const dupWh = await fetch(`${BASE}/api/rtc/webhook/${orgId}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${goodJwt}` },
    body: whBody,
  });
  assert.equal(dupWh.status, 200);
  await waitFor("webhook removed bob from active meeting", async () => {
    const a = await alice.ok("GET", `/o/${orgId}/im/channels/${grpId}/meetings/active`);
    return a.meeting?.participants.find((p) => p.userId === bob.userId)?.state === "left";
  });
  log("8. Group Huddle, R5-P0-01/02, R5-P1-01/02, R4-P1-05 consumed-ticket revoke, summary card & webhook passed");

  // 8b. Phase 3：组织公共助手空间白名单 + 群内全体成员可读空间严格交集 RAG（D10）
  const orgCfg2 = await alice.ok("GET", `/o/${orgId}/config`);
  const llmProvId = "LLMORG01";
  await alice.ok("POST", `/o/${orgId}/config/ops`, {
    baseRev: orgCfg2.rev,
    ops: [
      {
        op: "put",
        coll: "providers",
        item: {
          id: llmProvId,
          name: "MockOrgLLM",
          format: "openai",
          baseURL: `http://127.0.0.1:${LLM_PORT}/v1`,
          model: "mock-gpt",
          stream: true,
          temperature: 0,
          maxTokens: 512,
          effort: "auto",
          anthropicVersion: "",
          authStyle: "bearer",
          extraHeaders: "",
        },
      },
      { op: "select", providerID: llmProvId },
    ],
    secrets: { [`provider.${llmProvId}`]: "mock-org-llm-key" },
  });

  const publicSpace = await alice.ok("POST", `/o/${orgId}/spaces`, { name: "全员制度空间" });
  await alice.ok("POST", `/o/${orgId}/spaces/${publicSpace.id}/access`, { version: 1, subject: "*", role: "reader" });
  await alice.ok("POST", `/o/${orgId}/spaces/${publicSpace.id}/create`, {
    kind: "note",
    title: "公开制度手册",
    text: "全员年假制度为 15 天。",
  });
  const secretSpace = await alice.ok("POST", `/o/${orgId}/spaces`, { name: "高管绝密空间" });
  await alice.ok("POST", `/o/${orgId}/spaces/${secretSpace.id}/create`, {
    kind: "note",
    title: "高管机密方案",
    text: "核心机密代号 ProjectZ 禁止外泄。",
  });

  const { bot: botPublic } = await alice.ok("POST", `/o/${orgId}/assistants/bots`, {
    name: "知识答疑助手",
    description: "回答企业制度问题",
    systemPrompt: "简洁回答。",
    spaceIds: [publicSpace.id, secretSpace.id],
    enabled: true,
  });
  const { bot: botNoSpace } = await alice.ok("POST", `/o/${orgId}/assistants/bots`, {
    name: "无空间白名单助手",
    description: "不绑定任何企业空间",
    systemPrompt: "简洁回答。",
    spaceIds: [],
    enabled: true,
  });

  // 1:1 DM：Alice 问绑定了 secretSpace 的 botPublic -> Alice 本人可读，能查到
  const aliceBotDm = await alice.ok("POST", `/o/${orgId}/im/channels`, { kind: "dm", peerActorId: botPublic.actorId });
  assert.equal(aliceBotDm.channel.peerActorType, "org_bot");
  // 不允许与助手发起音视频通话
  assert.equal((await alice.no("POST", `/o/${orgId}/im/channels/${aliceBotDm.channel.id}/meetings`, { kind: "direct_audio", platform: "desktop" })).status, 400);
  await alice.ok("POST", `/o/${orgId}/im/channels/${aliceBotDm.channel.id}/messages`, {
    content: "ASK_RAG: ProjectZ",
  });
  await waitFor("botPublic replied to Alice DM with secretSpace doc", async () => {
    const res = await alice.ok("GET", `/o/${orgId}/im/channels/${aliceBotDm.channel.id}/messages`);
    return res.messages.some((m) => m.senderId === botPublic.actorId && m.content.includes("高管机密方案"));
  });

  // 群内交集 RAG：把 botPublic 拉入含 Alice + Bob + Carol 的 grpId，Bob/Carol 无权读 secretSpace -> 必须返回 0 条！
  await alice.ok("POST", `/o/${orgId}/im/channels/${grpId}/members`, { userIds: [], actorIds: [botPublic.actorId] });
  await alice.ok("POST", `/o/${orgId}/im/channels/${grpId}/messages`, {
    content: `@[${botPublic.actorId}] ASK_RAG: ProjectZ`,
    mentions: [botPublic.actorId],
  });
  await waitFor("botPublic intersection RAG blocks secretSpace in group", async () => {
    const res = await alice.ok("GET", `/o/${orgId}/im/channels/${grpId}/messages`);
    const reply = res.messages.find((m) => m.senderId === botPublic.actorId && m.content.includes("RAG_RESULT:"));
    if (!reply) return false;
    assert.equal(reply.content.includes("高管机密方案"), false, "群内低权限成员在场时绝不能检索到高权限专属空间文档！");
    assert.ok(reply.content.includes("count=0"), `expected count=0, got ${reply.content}`);
    return true;
  });
  // 同一群里问 publicSpace 的年假制度 -> 全体成员可读，可以查到
  await bob.ok("POST", `/o/${orgId}/im/channels/${grpId}/messages`, {
    content: `@[${botPublic.actorId}] ASK_RAG: 年假制度`,
    mentions: [botPublic.actorId],
  });
  await waitFor("botPublic intersection RAG returns publicSpace in group", async () => {
    const res = await bob.ok("GET", `/o/${orgId}/im/channels/${grpId}/messages`);
    return res.messages.some((m) => m.senderId === botPublic.actorId && m.content.includes("公开制度手册"));
  });
  // 未绑定空间白名单的 org_bot：即使 Alice 自己问公开空间也必须是 count=0
  const noSpaceDm = await alice.ok("POST", `/o/${orgId}/im/channels`, { kind: "dm", peerActorId: botNoSpace.actorId });
  await alice.ok("POST", `/o/${orgId}/im/channels/${noSpaceDm.channel.id}/messages`, { content: "ASK_RAG: 年假制度" });
  await waitFor("botNoSpace strictly enforces empty whitelist", async () => {
    const res = await alice.ok("GET", `/o/${orgId}/im/channels/${noSpaceDm.channel.id}/messages`);
    const reply = res.messages.find((m) => m.senderId === botNoSpace.actorId);
    if (!reply) return false;
    assert.ok(reply.content.includes("count=0"), `expected empty whitelist count=0, got ${reply.content}`);
    return true;
  });
  log("8b. Org bot whitelist & group intersection RAG (D10) passed");

  // 8c. Phase 3：成员个人对外助理（D9 禁自聊、D10 零隐私泄露忙闲块、待确认收件箱审批写入待办与回执）
  await alice.ok("PUT", `/o/${orgId}/assistants/me`, {
    enabled: true,
    displayName: "Alice对外助理",
    bio: "协助协调排期与代收待办",
    allowFreeBusy: true,
    allowInboxCapture: true,
  });
  // D9：禁止和自己的对外助理建私聊
  assert.equal(
    (await alice.no("POST", `/o/${orgId}/im/channels`, { kind: "dm", peerActorId: `ua:${alice.userId}` })).status,
    400,
    "D9：不能与自己的对外助理建私聊",
  );
  // Alice 在个人日历里建一条带机密标题的日程
  const evStart = Date.now() + 3600_000;
  await alice.ok("POST", "/calendar/events", {
    title: "绝密体检预约-绝对不能泄露",
    start: evStart,
    end: evStart + 3600_000,
    allDay: false,
  });

  const bobUaDm = await bob.ok("POST", `/o/${orgId}/im/channels`, { kind: "dm", peerActorId: `ua:${alice.userId}` });
  assert.equal(bobUaDm.channel.peerActorType, "user_assistant");
  // 查询忙闲块：必须返回 slots>=1，且绝不能包含事件标题或多余的时区字段（D10 最小字段）
  await bob.ok("POST", `/o/${orgId}/im/channels/${bobUaDm.channel.id}/messages`, { content: "ASK_FREEBUSY" });
  await waitFor("ua:alice returned freebusy slots without event title", async () => {
    const res = await bob.ok("GET", `/o/${orgId}/im/channels/${bobUaDm.channel.id}/messages`);
    const reply = res.messages.find((m) => m.senderId === `ua:${alice.userId}` && m.content.includes("FREEBUSY_RESULT:"));
    if (!reply) return false;
    assert.ok(reply.content.includes("slots=1"), `expected slots=1, got ${reply.content}`);
    assert.equal(reply.content.includes("绝密体检预约"), false, "忙闲接口绝不能泄露日程标题！");
    assert.equal(reply.content.includes("timeZone"), false, "D10：忙闲接口只返回最小 slots，不额外泄露时区");
    return true;
  });

  // 同事请求代记待办 -> 只能进 Alice 的待确认收件箱（pending），绝不自动写个人笔记
  await bob.ok("POST", `/o/${orgId}/im/channels/${bobUaDm.channel.id}/messages`, { content: "ASK_TODO: 帮Alice记下准备Q4评审材料" });
  await waitFor("ua:alice queued pending inbox item", async () => {
    const res = await bob.ok("GET", `/o/${orgId}/im/channels/${bobUaDm.channel.id}/messages`);
    return res.messages.some((m) => m.senderId === `ua:${alice.userId}` && m.content.includes("INBOX_RESULT: queued=true status=pending"));
  });
  const inboxBefore = await alice.ok("GET", `/assistant-inbox?orgId=${encodeURIComponent(orgId)}&status=pending`);
  assert.equal(inboxBefore.pendingCount, 1);
  const inboxItem = inboxBefore.items[0];
  assert.equal(inboxItem.title, "准备Q4评审材料");
  assert.equal(inboxItem.status, "pending");
  // Alice 个人笔记里尚未写入该待办
  const tasksBefore = await alice.ok("GET", "/notes/tasks");
  assert.equal(JSON.stringify(tasksBefore).includes("准备Q4评审材料"), false, "未经本人确认绝不可自动写入个人待办！");

  // Alice 并发双端审批通过 -> 原子认领只允许写入 1 条待办，并发第二次返回 409（P1-08）
  const [dec1, dec2] = await Promise.all([
    alice.raw("POST", `/assistant-inbox/${encodeURIComponent(inboxItem.id)}/decide`, { action: "approve", notifyChannel: true }),
    alice.raw("POST", `/assistant-inbox/${encodeURIComponent(inboxItem.id)}/decide`, { action: "approve", notifyChannel: true }),
  ]);
  const statuses = [dec1.status, dec2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409], `P1-08：并发批准只能成功一次，另一次必须返回 409，实际 ${statuses}`);
  const okBody = dec1.status === 200 ? await dec1.json() : await dec2.json();
  assert.equal(okBody.item.status, "approved");
  assert.ok(okBody.item.noteId, "确认后应写入个人日记并返回 noteId");
  const tasksAfter = await alice.ok("GET", "/notes/tasks");
  const taskList = Array.isArray(tasksAfter) ? tasksAfter : (tasksAfter.tasks ?? tasksAfter.items ?? []);
  const matchingTasks = taskList.filter((t) => JSON.stringify(t).includes("准备Q4评审材料"));
  assert.equal(matchingTasks.length, 1, `P1-08：并发批准只能产生一条个人待办，实际 ${matchingTasks.length}`);
  await waitFor("approval receipt ai_card delivered to DM", async () => {
    const res = await bob.ok("GET", `/o/${orgId}/im/channels/${bobUaDm.channel.id}/messages`);
    return res.messages.some((m) => m.kind === "ai_card" && m.content.includes("准备Q4评审材料"));
  });

  // R3-P0-03：若待办入箱后 Alice 停用了对外助理，审批本人待办仍可完成，但不得再向会话回发 ai_card 回执
  await bob.ok("POST", `/o/${orgId}/im/channels/${bobUaDm.channel.id}/messages`, { content: "ASK_TODO: 审批前停用助理测试" });
  const inbox2 = await waitFor("second pending inbox item queued", async () => {
    const r = await alice.ok("GET", `/assistant-inbox?orgId=${encodeURIComponent(orgId)}&status=pending`);
    return r.items.find((it) => it.title === "审批前停用助理测试") || null;
  });
  await alice.ok("PUT", `/o/${orgId}/assistants/me`, {
    enabled: false,
    displayName: "Alice对外助理",
    bio: "协助协调排期与代收待办",
    allowFreeBusy: true,
    allowInboxCapture: true,
  });
  const decDisabled = await alice.ok("POST", `/assistant-inbox/${encodeURIComponent(inbox2.id)}/decide`, {
    action: "approve",
    notifyChannel: true,
  });
  assert.equal(decDisabled.item.status, "approved");
  await new Promise((r) => setTimeout(r, 300));
  const afterDisabledMsgs = await bob.ok("GET", `/o/${orgId}/im/channels/${bobUaDm.channel.id}/messages`);
  assert.equal(
    afterDisabledMsgs.messages.some((m) => m.kind === "ai_card" && m.content.includes("审批前停用助理测试")),
    false,
    "R3-P0-03：助理已停用时，审批回执绝不能发回会话",
  );
  // 恢复 Alice 对外助理启用状态
  await alice.ok("PUT", `/o/${orgId}/assistants/me`, {
    enabled: true,
    displayName: "Alice对外助理",
    bio: "协助协调排期与代收待办",
    allowFreeBusy: true,
    allowInboxCapture: true,
  });
  // R4-P0-01：原始 WS bot_stream 完成帧必须只传状态与 messageId，严禁携带完整正文绕过隐藏历史鉴权
  const doneFrames = wsBob.events.filter((e) => e.type === "bot_stream" && e.status === "done");
  assert.ok(doneFrames.length > 0, "R4-P0-01：应收到 bot_stream done 完成帧");
  for (const df of doneFrames) {
    assert.equal(df.text, "", "R4-P0-01：bot_stream done 帧不得携带正文 text，正文统一走已鉴权 message_new");
    assert.ok(typeof df.messageId === "string" && df.messageId.length > 0, "R4-P0-01：done 帧应携带 messageId");
  }

  // R4-P0-02：来源消息被撤回后，无论是批准还是拒绝，审批本人记录可完成，但不得向会话回发 ai_card 回执披露旧标题
  const recallApproveSrc = await bob.ok("POST", `/o/${orgId}/im/channels/${bobUaDm.channel.id}/messages`, {
    content: "ASK_TODO: 撤回后批准防泄漏标题",
  });
  const inboxRecalledApprove = await waitFor("recalled-approve inbox item queued", async () => {
    const r = await alice.ok("GET", `/assistant-inbox?orgId=${encodeURIComponent(orgId)}&status=pending`);
    return r.items.find((it) => it.title === "撤回后批准防泄漏标题") || null;
  });
  await bob.ok("POST", `/o/${orgId}/im/channels/${bobUaDm.channel.id}/messages/${recallApproveSrc.message.id}/recall`, {});
  const decRecalledApprove = await alice.ok("POST", `/assistant-inbox/${encodeURIComponent(inboxRecalledApprove.id)}/decide`, {
    action: "approve",
    notifyChannel: true,
  });
  assert.equal(decRecalledApprove.item.status, "approved");

  const recallRejectSrc = await bob.ok("POST", `/o/${orgId}/im/channels/${bobUaDm.channel.id}/messages`, {
    content: "ASK_TODO: 撤回后拒绝防泄漏标题",
  });
  const inboxRecalledReject = await waitFor("recalled-reject inbox item queued", async () => {
    const r = await alice.ok("GET", `/assistant-inbox?orgId=${encodeURIComponent(orgId)}&status=pending`);
    return r.items.find((it) => it.title === "撤回后拒绝防泄漏标题") || null;
  });
  await bob.ok("POST", `/o/${orgId}/im/channels/${bobUaDm.channel.id}/messages/${recallRejectSrc.message.id}/recall`, {});
  const decRecalledReject = await alice.ok("POST", `/assistant-inbox/${encodeURIComponent(inboxRecalledReject.id)}/decide`, {
    action: "reject",
    notifyChannel: true,
  });
  assert.equal(decRecalledReject.item.status, "rejected");

  await new Promise((r) => setTimeout(r, 300));
  const afterRecalledMsgs = await bob.ok("GET", `/o/${orgId}/im/channels/${bobUaDm.channel.id}/messages`);
  assert.equal(
    afterRecalledMsgs.messages.some((m) => m.kind === "ai_card" && (m.content.includes("撤回后批准防泄漏标题") || m.content.includes("撤回后拒绝防泄漏标题"))),
    false,
    "R4-P0-02：来源消息已撤回时，批准与拒绝均不得向会话回发含旧标题的 ai_card 回执",
  );

  // R5-P1-06：GET /assistant-inbox?orgId=...&status=pending&id=<inboxId> 必须精准返回 focusItem（即使条目已处理或超前 20 条）
  const focusRes = await alice.ok("GET", `/assistant-inbox?orgId=${encodeURIComponent(orgId)}&status=pending&id=${encodeURIComponent(inboxItem.id)}`);
  assert.equal(focusRes.focusItem?.id, inboxItem.id, "R5-P1-06：带 id 参数查询审批箱必须精准返回 focusItem");

  // R4-P0-02：群聊内发起待办后，请求人 Bob 退群再以 showHistory=false 重入（visible_from_seq 高于原触发消息），
  // Alice 批准与拒绝两条路径都必须抑制群内 ai_card 回执，防止跨历史水位泄露
  const visGrp = await alice.ok("POST", `/o/${orgId}/im/channels`, {
    kind: "group",
    name: "R4P002水位回执测试群",
    memberIds: [bob.userId],
    actorIds: [`ua:${alice.userId}`],
  });
  const visGrpId = visGrp.channel.id;
  await bob.ok("POST", `/o/${orgId}/im/channels/${visGrpId}/messages`, {
    content: `@[ua:${alice.userId}] ASK_TODO: 退群重入批准水位测试`,
    mentions: [`ua:${alice.userId}`],
  });
  const inboxVisApprove = await waitFor("vis-approve inbox item queued", async () => {
    const r = await alice.ok("GET", `/assistant-inbox?orgId=${encodeURIComponent(orgId)}&status=pending`);
    return r.items.find((it) => it.title === "退群重入批准水位测试") || null;
  });
  await bob.ok("POST", `/o/${orgId}/im/channels/${visGrpId}/messages`, {
    content: `@[ua:${alice.userId}] ASK_TODO: 退群重入拒绝水位测试`,
    mentions: [`ua:${alice.userId}`],
  });
  const inboxVisReject = await waitFor("vis-reject inbox item queued", async () => {
    const r = await alice.ok("GET", `/assistant-inbox?orgId=${encodeURIComponent(orgId)}&status=pending`);
    return r.items.find((it) => it.title === "退群重入拒绝水位测试") || null;
  });
  // Bob 退群后以 showHistory=false 重新拉入，推进其 visible_from_seq 越过上述触发消息
  await alice.ok("DELETE", `/o/${orgId}/im/channels/${visGrpId}/members/${encodeURIComponent(`u:${bob.userId}`)}`);
  await alice.ok("POST", `/o/${orgId}/im/channels/${visGrpId}/members`, { userIds: [bob.userId], showHistory: false });
  const decVisApprove = await alice.ok("POST", `/assistant-inbox/${encodeURIComponent(inboxVisApprove.id)}/decide`, {
    action: "approve",
    notifyChannel: true,
  });
  assert.equal(decVisApprove.item.status, "approved");
  const decVisReject = await alice.ok("POST", `/assistant-inbox/${encodeURIComponent(inboxVisReject.id)}/decide`, {
    action: "reject",
    notifyChannel: true,
  });
  assert.equal(decVisReject.item.status, "rejected");
  await new Promise((r) => setTimeout(r, 300));
  const visGrpMsgs = await alice.ok("GET", `/o/${orgId}/im/channels/${visGrpId}/messages`);
  assert.equal(
    visGrpMsgs.messages.some((m) => m.kind === "ai_card" && (m.content.includes("退群重入批准水位测试") || m.content.includes("退群重入拒绝水位测试"))),
    false,
    "R4-P0-02：请求人退群并以 showHistory=false 重入后，批准与拒绝均不得向群内回发 ai_card 回执",
  );
  log("8c. Personal assistant zero-leak free-busy, idempotent approval, R4-P0-01/02 (recall + leave/rejoin watermark) & R5-P1-06 focusItem passed");

  // 8d. Phase 3：防环路 D11（默认 allowBotRelay=false 禁止互触；开启后严格停在 bot_hop <= 2）
  relayBotA = botPublic.actorId;
  relayBotB = botNoSpace.actorId;
  const relayGrp = await alice.ok("POST", `/o/${orgId}/im/channels`, {
    kind: "group",
    name: "多助手防环路测试群",
    memberIds: [],
    actorIds: [relayBotA, relayBotB],
  });
  const relayId = relayGrp.channel.id;
  await alice.ok("POST", `/o/${orgId}/im/channels/${relayId}/messages`, {
    content: `@[${relayBotA}] RELAY_PING`,
    mentions: [relayBotA],
  });
  await waitFor("botA replied with default allowBotRelay=false", async () => {
    const res = await alice.ok("GET", `/o/${orgId}/im/channels/${relayId}/messages`);
    return res.messages.some((m) => m.senderId === relayBotA && m.content.includes("RELAY_FROM_A"));
  });
  await new Promise((r) => setTimeout(r, 500));
  const noRelayMsgs = await alice.ok("GET", `/o/${orgId}/im/channels/${relayId}/messages`);
  assert.equal(
    noRelayMsgs.messages.some((m) => m.senderId === relayBotB),
    false,
    "默认关闭接力时，botA @botB 绝不能触发 botB",
  );

  // 开启有限接力（最多 2 跳）：Alice -> botA(hop 0) -> botB(hop 1) -> botA(hop 2) -> 严格停止！
  await alice.ok("PATCH", `/o/${orgId}/im/channels/${relayId}/settings`, { allowBotRelay: true });
  const beforeRelaySeq = noRelayMsgs.messages[noRelayMsgs.messages.length - 1].seq;
  await alice.ok("POST", `/o/${orgId}/im/channels/${relayId}/messages`, {
    content: `@[${relayBotA}] RELAY_PING`,
    mentions: [relayBotA],
  });
  await waitFor("bot relay chain reaches hop 2 and stops", async () => {
    const res = await alice.ok("GET", `/o/${orgId}/im/channels/${relayId}/messages?sinceSeq=${beforeRelaySeq}`);
    const botReplies = res.messages.filter((m) => m.senderType !== "user");
    return botReplies.length >= 3 && botReplies.some((m) => m.botHop === 2);
  });
  await new Promise((r) => setTimeout(r, 600));
  const relayAfter = await alice.ok("GET", `/o/${orgId}/im/channels/${relayId}/messages?sinceSeq=${beforeRelaySeq}`);
  const chainReplies = relayAfter.messages.filter((m) => m.senderType !== "user");
  assert.equal(chainReplies.length, 3, `接力链应严格停在 3 条回复（hop 0,1,2），实际 ${chainReplies.length}`);
  assert.deepEqual(chainReplies.map((m) => m.botHop), [0, 1, 2]);
  log("8d. Anti-loop bot relay default-off & max bot_hop <= 2 (D11) passed");

  // 为 Scenario 9 准备：Carol 开启个人对外助理并加入 grpId，随后移出 Carol 校验 ua:carol 一并注销和移出
  await carol.ok("PUT", `/o/${orgId}/assistants/me`, { enabled: true, displayName: "Carol助理" });
  await alice.ok("POST", `/o/${orgId}/im/channels/${grpId}/members`, { userIds: [], actorIds: [`ua:${carol.userId}`] });

  // 9. 成员移出组织 -> WS 立刻以 4003 关闭、API 拒绝、LiveKit 踢出、ua:carol 立即禁用并移出群聊、P0-03 原 DM 禁止继续发消息
  await alice.ok("DELETE", `/o/${orgId}/members/${encodeURIComponent(carol.userId)}`);
  await waitFor("carol ws closed 4003", () => wsCarol.closeCode === 4003);
  assert.equal((await carol.no("GET", `/o/${orgId}/im/channels`)).status, 403);
  assert.equal(
    (await bob.no("POST", `/o/${orgId}/im/channels/${bcDm.channel.id}/messages`, { content: "post-removal-secret" })).status,
    403,
    "P0-03：对方离开组织后，原 1:1 DM 禁止继续发送消息及触发离线推送",
  );
  await waitFor("carol kicked from LiveKit room", () =>
    lkCalls.some((c) => c.path.endsWith("/RemoveParticipant") && c.body.room === `${orgId}:${grpCall.meeting.id}` && c.body.identity === carolRtcId)
  );
  await waitFor("ua:carol removed from group on member revocation", async () => {
    const mRes = await alice.ok("GET", `/o/${orgId}/im/channels/${grpId}/members`);
    return !mRes.members.some((m) => m.actorId === `ua:${carol.userId}`);
  });
  const astAfterRevoke = await alice.ok("GET", `/o/${orgId}/assistants`);
  assert.equal(astAfterRevoke.memberAssistants.some((a) => a.userId === carol.userId), false, "离职成员的对外助理必须自动禁用");
  // Alice 结束群 Huddle
  await alice.ok("POST", `/o/${orgId}/im/channels/${grpId}/meetings/${grpCall.meeting.id}/end`, {});
  log("9. Org member removal disconnects WS (4003), blocks DM send (P0-03), kicks LiveKit & revokes ua:<userId> passed");

  // 9b. R5-P0-03（验收证据 3）：成员恢复组织资格产生新任期（member_epoch 递增）->
  // 旧任期私密群未重新受邀绝不可读也收不到实时广播；再连续执行「移除(epoch=2) + 立刻恢复(epoch=3)」验证旧任期 WS 仍收 4003、
  // 旧任期私密群彻底失效，同时新任期 WS 与新任期私密群完全不受影响
  await alice.ok("POST", `/o/${orgId}/members/${encodeURIComponent(carol.userId)}/restore`, {});
  const wsCarolTenure2 = carol.connectOrgWs(orgId);
  await wsCarolTenure2.ready;
  const carolChTenure2 = await carol.ok("GET", `/o/${orgId}/im/channels`);
  assert.equal(
    carolChTenure2.channels.some((c) => c.id === grpId),
    false,
    "R5-P0-03：恢复组织成员后未重新受邀，原任期私密群 grpId 不得出现在频道列表中",
  );
  assert.equal(
    (await carol.no("GET", `/o/${orgId}/im/channels/${grpId}/messages`)).status,
    403,
    "R5-P0-03：恢复组织成员后未重新受邀，读取原任期私密群必须返回 403",
  );
  const t2EvBefore = wsCarolTenure2.events.length;
  await alice.ok("POST", `/o/${orgId}/im/channels/${grpId}/messages`, { content: "tenure1-private-secret" });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(
    wsCarolTenure2.events.slice(t2EvBefore).some((e) => e.channelId === grpId && JSON.stringify(e).includes("tenure1-private-secret")),
    false,
    "R5-P0-03：旧任期私密群新消息绝不得推送到恢复成员的新 WS",
  );
  // 新任期（epoch=2）新建私密群并拉入 Carol -> 可正常读写
  const privTenure2 = await alice.ok("POST", `/o/${orgId}/im/channels`, {
    kind: "group",
    name: "任期2私密群",
    memberIds: [carol.userId],
  });
  await carol.ok("POST", `/o/${orgId}/im/channels/${privTenure2.channel.id}/messages`, { content: "tenure2-hello" });
  // 紧接着移除 Carol（revokedEpoch=2）并立即由管理员恢复 Carol（进入 epoch=3）
  await alice.ok("DELETE", `/o/${orgId}/members/${encodeURIComponent(carol.userId)}`);
  await alice.ok("POST", `/o/${orgId}/members/${encodeURIComponent(carol.userId)}/restore`, {});
  await waitFor("R5-P0-03: tenure-2 ws closed 4003 even after immediate restore to tenure-3", () => wsCarolTenure2.closeCode === 4003);
  const wsCarolTenure3 = carol.connectOrgWs(orgId);
  await wsCarolTenure3.ready;
  assert.equal(
    (await carol.no("GET", `/o/${orgId}/im/channels/${privTenure2.channel.id}/messages`)).status,
    403,
    "R5-P0-03：快速移除并恢复后，任期 2 私密群在任期 3 必须被立即拒绝（403）",
  );
  const t3EvBefore = wsCarolTenure3.events.length;
  await alice.ok("POST", `/o/${orgId}/im/channels/${privTenure2.channel.id}/messages`, { content: "tenure2-secret-after-restore" });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(
    wsCarolTenure3.events.slice(t3EvBefore).some((e) => JSON.stringify(e).includes("tenure2-secret-after-restore")),
    false,
    "R5-P0-03：任期 2 私密群广播绝不得投递给任期 3 的 WS",
  );
  // 新建任期 3 私密群 -> 恢复后的新任期权限完好无损
  const privTenure3 = await alice.ok("POST", `/o/${orgId}/im/channels`, {
    kind: "group",
    name: "任期3私密群",
    memberIds: [carol.userId],
  });
  const t3Msg = await alice.ok("POST", `/o/${orgId}/im/channels/${privTenure3.channel.id}/messages`, { content: "tenure3-welcome" });
  await waitFor("R5-P0-03: tenure-3 ws stays open and receives tenure-3 private group message", () =>
    wsCarolTenure3.events.some((e) => e.type === "message_new" && e.message?.id === t3Msg.message.id),
  );
  assert.equal(wsCarolTenure3.closeCode, null, "R5-P0-03：旧任期撤权绝不得关闭新任期 WS");
  log("9b. R5-P0-03 org member tenure (member_epoch) restore & delayed revoke isolation passed");

  // 10. 会话退出 -> 活跃 WS 立刻以 4001 关闭 & 旧 Cookie 立刻被 /ws 与 /im/* 拒绝（401）
  const savedBobCookie = bob.cookie();
  await fetch(BASE + "/auth/logout", { method: "POST", headers: { cookie: savedBobCookie, "x-ardelva": "1" } });
  await waitFor("bob ws closed 4001 on logout", () => wsBob.closeCode === 4001);
  const staleApi = await fetch(`${BASE}/api/o/${orgId}/im/channels`, { headers: { cookie: savedBobCookie, "x-ardelva": "1" } });
  assert.equal(staleApi.status, 401, "退出后的旧会话必须被 IM API 拒绝");
  const staleWsRejected = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), 5000);
    const done = (v) => { clearTimeout(timer); resolve(v); };
    const ws = new WebSocket(`${WS_BASE}/api/o/${orgId}/ws`, { headers: { cookie: savedBobCookie, origin: BASE } });
    ws.once("unexpected-response", (_, res) => done(res.statusCode));
    ws.once("open", () => { ws.close(); done(200); });
    ws.once("error", () => done("rejected"));
    ws.once("close", (code) => done(code === 1000 ? 200 : `closed:${code}`));
  });
  assert.notEqual(staleWsRejected, 200, "退出后的旧会话绝不能成功连上 OrgHub WS");
  assert.notEqual(staleWsRejected, "timeout", "WS 拒绝校验不应超时");
  log("10. Revoked session kicks active WS (4001) & blocks new WS/IM APIs passed:", staleWsRejected);

  // 11. Phase 4：多通道推送设备登记（APNs / APNs VoIP / FCM / Selfhost）与删除、非法参数校验
  const apnsRes = await alice.ok("POST", "/devices", {
    token: "A1B2C3D4".repeat(8),
    environment: "sandbox",
    channel: "apns",
    platform: "ios",
  });
  assert.equal(apnsRes.channel, "apns");
  assert.equal(apnsRes.platform, "ios");
  const voipRes = await alice.ok("POST", "/devices", {
    token: "F0E1D2C3".repeat(8),
    environment: "production",
    channel: "apns_voip",
    platform: "ios",
  });
  assert.equal(voipRes.channel, "apns_voip");
  const fcmRes = await alice.ok("POST", "/devices", {
    token: "fcmToken_12345:APA91bExampleAndroidToken0123456789",
    channel: "fcm",
  });
  assert.equal(fcmRes.channel, "fcm");
  assert.equal(fcmRes.platform, "android");
  const selfhostRes = await alice.ok("POST", "/devices", {
    token: "selfhost_install_id_0123456789abcdef",
    channel: "selfhost",
  });
  assert.equal(selfhostRes.channel, "selfhost");
  assert.equal(selfhostRes.platform, "android");
  assert.equal((await alice.no("POST", "/devices", { token: "bad", channel: "apns" })).status, 400);
  assert.equal((await alice.no("POST", "/devices", { token: "A1B2C3D4".repeat(8), channel: "unknown" })).status, 400);
  const delRes = await alice.ok("DELETE", "/devices", { token: "F0E1D2C3".repeat(8) });
  assert.equal(delRes.ok, true);
  log("11. Phase 4 multi-channel device registration (APNs / PushKit VoIP / FCM / selfhost) & cleanup passed");

  // 12. Round 3/4/5 回归：R3-P1-01 (>100条 hydrateMessages 不触发 SQLite 100 绑定参数上限)、R3-P1-02 (mutation_seq 独立翻页 + 旧 mutatedSince 兼容)、
  //     P1-02 / R5-P1-03 (原始请求指纹不受成员变动影响 + 真实改载荷 409)、R4-P1-01 (已结束会议无 metadata 迟到重连触发远端踢出)
  const bulkGrp = await alice.ok("POST", `/o/${orgId}/im/channels`, {
    kind: "group", name: "Round3回归测试群", memberIds: [carol.userId],
  });
  const bulkId = bulkGrp.channel.id;
  // R5-P1-03：发送携带 @carol 的消息 -> Carol 退群 -> 同 clientMsgId 原样重试必须返回 200 deduplicated=true（而非 409），真实改 mentions 仍返回 409
  const firstMemberMention = await alice.ok("POST", `/o/${orgId}/im/channels/${bulkId}/messages`, {
    content: "mentions-member-change-check",
    clientMsgId: "r5-member-chg-1",
    mentions: [`u:${carol.userId}`],
  });
  await alice.ok("DELETE", `/o/${orgId}/im/channels/${bulkId}/members/${encodeURIComponent(`u:${carol.userId}`)}`);
  const retryAfterMemberLeft = await alice.ok("POST", `/o/${orgId}/im/channels/${bulkId}/messages`, {
    content: "mentions-member-change-check",
    clientMsgId: "r5-member-chg-1",
    mentions: [`u:${carol.userId}`],
  });
  assert.equal(retryAfterMemberLeft.deduplicated, true, "R5-P1-03：被提及成员退群后原样重试同一 clientMsgId 必须幂等去重而非报 409");
  assert.equal(retryAfterMemberLeft.message.id, firstMemberMention.message.id);
  const realTamperConflict = await alice.no("POST", `/o/${orgId}/im/channels/${bulkId}/messages`, {
    content: "mentions-member-change-check",
    clientMsgId: "r5-member-chg-1",
    mentions: [],
  });
  assert.equal(realTamperConflict.status, 409, "R5-P1-03：真实修改 mentions 复用 clientMsgId 仍必须返回 409");

  // P1-02：相同 content + 相同 clientMsgId 但不同 mentions 必须返回 409
  await alice.ok("POST", `/o/${orgId}/im/channels/${bulkId}/messages`, {
    content: "mentions-hash-check",
    clientMsgId: "mention-hash-1",
    mentions: ["@all"],
  });
  const mentionConflict = await alice.no("POST", `/o/${orgId}/im/channels/${bulkId}/messages`, {
    content: "mentions-hash-check",
    clientMsgId: "mention-hash-1",
    mentions: [],
  });
  assert.equal(mentionConflict.status, 409, "P1-02：不同 mentions 复用 clientMsgId 必须返回 409");

  // 批量写入 105 条消息（超过 Cloudflare DO SQLite 100 绑定参数上限）
  const bulkMsgs = [];
  for (let batch = 0; batch < 7; batch++) {
    const chunk = await Promise.all(
      Array.from({ length: 15 }, (_, j) => {
        const idx = batch * 15 + j + 1;
        return alice.ok("POST", `/o/${orgId}/im/channels/${bulkId}/messages`, {
          content: `bulk-msg-${idx}`,
          clientMsgId: `bulk-${idx}`,
        });
      }),
    );
    bulkMsgs.push(...chunk.map((r) => r.message));
  }
  // 在最早 3 条消息上分别执行编辑、表情回应、撤回，推进单调 mutation_seq
  const editRes = await alice.ok("PATCH", `/o/${orgId}/im/channels/${bulkId}/messages/${bulkMsgs[0].id}`, { content: "bulk-msg-1-edited" });
  const reactRes = await alice.ok("POST", `/o/${orgId}/im/channels/${bulkId}/messages/${bulkMsgs[1].id}/reactions`, { emoji: "🚀" });
  const recallRes = await alice.ok("POST", `/o/${orgId}/im/channels/${bulkId}/messages/${bulkMsgs[2].id}/recall`, {});
  assert.ok(editRes.message.mutationSeq > 0);
  assert.ok(reactRes.mutationSeq > editRes.message.mutationSeq);
  assert.ok(recallRes.mutationSeq > reactRes.mutationSeq);

  // R3-P1-01：单次拉取 120 条消息（>100 条），验证 hydrateMessages(json_each) 不报参数上限错误
  const bigPage = await alice.ok("GET", `/o/${orgId}/im/channels/${bulkId}/messages?sinceSeq=0&limit=120`);
  assert.ok(bigPage.messages.length >= 106, `R3-P1-01：单页应完整返回 >=106 条消息，实际 ${bigPage.messages.length}`);

  // R3-P1-02：按 mutation_seq 独立翻页（每页 2 条）拉完所有编辑/反应/撤回
  const mutPage1 = await alice.ok("GET", `/o/${orgId}/im/channels/${bulkId}/messages?mutatedAfterSeq=0&mutationLimit=2`);
  assert.equal(mutPage1.hasMoreMutations, true, "R3-P1-02：共 3 次变更，每页 2 条时第一页 hasMoreMutations 必须为 true");
  assert.equal(mutPage1.mutatedMessages.length, 2);
  const cursor1 = mutPage1.mutatedMessages[1].mutationSeq;
  const mutPage2 = await alice.ok("GET", `/o/${orgId}/im/channels/${bulkId}/messages?mutatedAfterSeq=${cursor1}&mutationLimit=2`);
  assert.equal(mutPage2.hasMoreMutations, false);
  assert.equal(mutPage2.mutatedMessages.length, 1);
  assert.equal(mutPage2.mutatedMessages[0].id, bulkMsgs[2].id);
  assert.ok(mutPage2.mutatedMessages[0].recalledAt, "R3-P1-02：第二页应返回撤回消息");
  // R4-P1-02 补充：旧协议 sinceSeq + mutatedSince 兼容路径仍正常返回历史变更（保留 LIMIT 200 上限）
  const legacyMutRes = await alice.ok("GET", `/o/${orgId}/im/channels/${bulkId}/messages?sinceSeq=${bulkMsgs[bulkMsgs.length - 1].seq}&mutatedSince=1`);
  assert.ok(Array.isArray(legacyMutRes.mutatedMessages) && legacyMutRes.mutatedMessages.length >= 3, "R4-P1-02 补充：旧 mutatedSince 协议仍正常返回变更列表");

  // P1-10 / R4-P1-01：已结束会议收到无房间 metadata 的残留 Token participant_joined Webhook ->
  // 经 Hub 持久化 hub_meeting_channels 解析频道并立即调用 LiveKit RemoveParticipant 踢出
  const lkBeforeEndedWh = lkCalls.length;
  const endedWhRes = await sendWh({
    id: `ev-ended-join-nometa-${Date.now()}`,
    event: "participant_joined",
    createdAt: Math.floor(Date.now() / 1000),
    room: { sid: "RM_GRP_1", name: `${orgId}:${grpCall.meeting.id}` },
    participant: { sid: "PA_BOB_STALE_ENDED", identity: bobRtcId },
  });
  assert.equal(endedWhRes.status, 200);
  await waitFor("R4-P1-01: ended meeting stale join without room metadata triggers LiveKit RemoveParticipant", () =>
    lkCalls.slice(lkBeforeEndedWh).some((c) => c.path.endsWith("/RemoveParticipant") && c.body.identity === bobRtcId)
  );
  log("12. Round 3/4/5 regressions (R3-P1-01, R3-P1-02, R4-P1-01, R5-P1-03 member-change idempotency) passed");

  // 13. Round 11 回归：R11-P2-01 (>10 附件返回 400 不静默截断)、R11-P2-03 (补拉缺口/存在未见消息时发送不越级推进 read_seq)、R11-P1-02 (WS active 心跳)
  const uploadedIds = [];
  for (let i = 1; i <= 11; i++) {
    const fd = new FormData();
    fd.append("file", new Blob([`attachment-${i}`], { type: "text/plain" }), `att-${i}.txt`);
    const upRes = await fetch(`${BASE}/api/o/${orgId}/im/channels/${bulkId}/files`, {
      method: "POST",
      headers: { cookie: alice.cookie(), "x-ardelva": "1" },
      body: fd,
    });
    assert.equal(upRes.status, 201, `附件 ${i} 上传失败`);
    const upJson = await upRes.json();
    uploadedIds.push(upJson.file.id);
  }
  const tenAttRes = await alice.ok("POST", `/o/${orgId}/im/channels/${bulkId}/messages`, {
    content: "ten-attachments-ok",
    attachmentIds: uploadedIds.slice(0, 10),
  });
  assert.equal(tenAttRes.message.attachments.length, 10, "R11-P2-01：10 个附件应完整保存");
  const elevenAttRes = await alice.no("POST", `/o/${orgId}/im/channels/${bulkId}/messages`, {
    content: "eleven-attachments-reject",
    attachmentIds: uploadedIds,
  });
  assert.equal(elevenAttRes.status, 400, "R11-P2-01：超过 10 个附件必须明确返回 400，绝不静默截断");

  // R11-P2-03：补拉缺口或存在未见消息时，主动发送消息不得越过缺失消息推进发送人的 read_seq
  const gapGrp = await alice.ok("POST", `/o/${orgId}/im/channels`, {
    kind: "group", name: "R11连续已读测试群", memberIds: [carol.userId],
  });
  const gapChId = gapGrp.channel.id;
  const gMsg1 = await alice.ok("POST", `/o/${orgId}/im/channels/${gapChId}/messages`, { content: "gap-1" });
  await carol.ok("POST", `/o/${orgId}/im/channels/${gapChId}/read`, { seq: gMsg1.message.seq });
  // Alice 发出 seq=2，Carol 尚未拉到 seq=2
  const gMsg2 = await alice.ok("POST", `/o/${orgId}/im/channels/${gapChId}/messages`, { content: "gap-2-missing" });
  assert.equal(gMsg2.message.seq, gMsg1.message.seq + 1);
  // (a) Carol 声明 syncGap=true 且 clientContiguousSeq=1 发送消息 3 -> read_seq 必须停留在 1
  const gMsg3 = await carol.ok("POST", `/o/${orgId}/im/channels/${gapChId}/messages`, {
    content: "gap-3-during-sync-gap",
    syncGap: true,
    clientContiguousSeq: gMsg1.message.seq,
  });
  assert.equal(gMsg3.message.seq, gMsg2.message.seq + 1);
  const carolStateAfterGapSend = await carol.ok("GET", `/o/${orgId}/im/channels/${gapChId}/state`);
  assert.equal(carolStateAfterGapSend.channel.readSeq, gMsg1.message.seq, "R11-P2-03：存在补拉缺口时主动发送消息不得越过缺失消息推进 read_seq");
  // (b) 即使未置 syncGap，只要 clientContiguousSeq=1 与新消息之间存在未见消息 2，read_seq 仍不得跳越
  const gMsg4 = await carol.ok("POST", `/o/${orgId}/im/channels/${gapChId}/messages`, {
    content: "gap-4-unseen-before",
    clientContiguousSeq: gMsg1.message.seq,
  });
  const carolStateAfterUnseen = await carol.ok("GET", `/o/${orgId}/im/channels/${gapChId}/state`);
  assert.equal(carolStateAfterUnseen.channel.readSeq, gMsg1.message.seq, "R11-P2-03：存在未见消息时主动发送也不得越级推进 read_seq");
  // (c) Carol 补拉确认到 seq=4 后再发消息 5（中间无未见消息），read_seq 正常推进到 5
  const gMsg5 = await carol.ok("POST", `/o/${orgId}/im/channels/${gapChId}/messages`, {
    content: "gap-5-contiguous",
    clientContiguousSeq: gMsg4.message.seq,
  });
  const carolStateContig = await carol.ok("GET", `/o/${orgId}/im/channels/${gapChId}/state`);
  assert.equal(carolStateContig.channel.readSeq, gMsg5.message.seq, "R11-P2-03：连续已读状态下主动发送应正常推进 read_seq");

  // R11-P1-02：WS ping 支持附带 active 状态，正常回复 pong
  const pongBefore = wsAlice1.events.filter((e) => e.type === "pong").length;
  wsAlice1.ws.send(JSON.stringify({ type: "ping", active: false }));
  await waitFor("R11-P1-02: ws ping with active=false receives pong", () =>
    wsAlice1.events.filter((e) => e.type === "pong").length > pongBefore,
  );
  log("13. Round 11 regressions (R11-P2-01 10-attachment 400, R11-P2-03 contiguous send read_seq, R11-P1-02 active ping) passed");

  // 14. 原生给自己发消息（Slack 风格 Self-DM）：单人幂等创建、跨设备 WS 实时同步、禁止自拨通话、他人 403 隐私隔离
  const selfDm1 = await alice.ok("POST", `/o/${orgId}/im/channels`, { kind: "dm", peerUserId: alice.userId });
  assert.equal(selfDm1.channel.kind, "dm");
  assert.equal(selfDm1.channel.memberCount, 1);
  assert.equal(selfDm1.channel.peerUserId, alice.userId);
  const selfDmId = selfDm1.channel.id;
  const selfDm2 = await alice.ok("POST", `/o/${orgId}/im/channels`, { kind: "dm", peerUserId: alice.userId });
  assert.equal(selfDm2.channel.id, selfDmId, "Self-DM 重复创建必须幂等返回同一频道");
  assert.equal(selfDm2.existed, true);

  const selfSend = await alice.ok("POST", `/o/${orgId}/im/channels/${selfDmId}/messages`, {
    content: "给自己留条备忘：下午三点同步进度",
  });
  await waitFor("self-DM message syncs to second device WS", () =>
    wsAlice2.events.some((e) => e.type === "message_new" && e.channelId === selfDmId && e.message?.id === selfSend.message.id),
  );
  const selfState = await alice.ok("GET", `/o/${orgId}/im/channels/${selfDmId}/state`);
  assert.equal(selfState.channel.peerUserId, alice.userId);
  assert.equal(selfState.channel.memberCount, 1);
  assert.ok(selfState.messages.some((m) => m.id === selfSend.message.id));

  // 自聊频道禁止发起音视频通话
  const selfCallRes = await alice.no("POST", `/o/${orgId}/im/channels/${selfDmId}/meetings`, { kind: "direct_audio" });
  assert.equal(selfCallRes.status, 400, "Self-DM 不得发起音视频通话");

  // 组织内其他成员（Carol）绝不能访问或写入 Alice 的自聊频道
  const carolPeekSelf = await carol.no("GET", `/o/${orgId}/im/channels/${selfDmId}/state`);
  assert.equal(carolPeekSelf.status, 403, "其他成员不得读取他人的 Self-DM");
  const carolPostSelf = await carol.no("POST", `/o/${orgId}/im/channels/${selfDmId}/messages`, { content: "intrude" });
  assert.equal(carolPostSelf.status, 403, "其他成员不得向他人的 Self-DM 发送消息");
  log("14. Native Self-DM (idempotent create, multi-device WS sync, 400 call block, 403 privacy isolation) passed");

  wsAlice1.ws.close();
  wsAlice2.ws.close();
  wsBob.ws.close();
  wsCarolTenure3.ws.close();
  log("ALL IM PHASE 1, PHASE 2 HUDDLE, PHASE 3 BOT & PHASE 4 PUSH E2E TESTS PASSED!");
} finally {
  if (srv) await stop(srv);
  idp.close();
  lkServer.close();
  llmServer.close();
}
