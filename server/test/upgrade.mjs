// Both builds must be prepared with SANDBOX=off. No production account or data directory is used.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, cpSync, writeFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import http from "node:http";

const root = fileURLToPath(new URL("../", import.meta.url));
if (!process.env.PREVIOUS_SERVER) throw new Error("Set PREVIOUS_SERVER to the previous built server directory");
const old = resolve(process.env.PREVIOUS_SERVER);
assert.notEqual(old, resolve(root));
for (const dir of [old, root]) {
  const cfg = JSON.parse(readFileSync(join(dir, "dist/selfhost/wrangler.json")));
  assert.equal(cfg.dev.enable_containers, false);
}
const parent = mkdtempSync(join(tmpdir(), "ardelva-upgrade-"));
const data = join(parent, "stateful");
const snapshot = join(parent, "snapshot");
const port = 19474;
const base = "http://127.0.0.1:" + port;
const key = crypto.randomUUID();
const model = http.createServer((req, res) => {
  req.resume();
  if (req.headers.authorization !== "Bearer " + key) return res.writeHead(401).end();
  if (!req.url.includes("chat/completions")) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(
    'data: {"choices":[{"delta":{"content":"verified response"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
  );
});
let current;
async function stop() {
  if (!current || current.exitCode !== null || current.signalCode) return;
  const closed = once(current, "exit");
  current.kill("SIGTERM");
  await closed;
  current = undefined;
  await wait(600);
}
async function start(dir, folder, disabled = false) {
  await stop();
  writeFileSync(join(folder, "ardelva.env"), env + "TEAM_SPACES=" + (disabled ? "off" : "on") + "\n", {
    mode: 0o600,
  });
  let out = "";
  current = spawn(process.execPath, [join(dir, "selfhost/server.mjs")], {
    cwd: dir,
    env: {
      ...process.env,
      DATA_DIR: folder,
      ENV_FILE: join(folder, "ardelva.env"),
      PORT: String(port),
      INTERNAL_PORT: String(port + 1),
      HOST: "127.0.0.1",
      SELFHOST_RUNTIME: "wrangler",
      WRANGLER_SEND_METRICS: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const s of [current.stdout, current.stderr])
    s.on("data", (c) => {
      out = (out + c).slice(-2000);
    });
  for (let i = 0; i < 100; i++) {
    await wait(300);
    if (current.exitCode !== null) break;
    if (
      await fetch(base + "/api/health")
        .then((r) => r.ok)
        .catch(() => false)
    )
      return;
  }
  throw new Error("startup failed " + out);
}
const token = crypto.randomUUID();
const headers = { authorization: "Bearer " + token };
async function api(method, path, body, status = 200, auth = headers) {
  const r = await fetch(base + "/api" + path, {
    method,
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(r.status, status, path + " HTTP " + r.status);
  return r.json();
}
const get = (path) => api("GET", path);
const post = (path, body) => api("POST", path, body);
const cid = crypto.randomUUID().toUpperCase();
async function chat(message) {
  await post("/conversations/" + cid + "/send", {
    message: { id: crypto.randomUUID().toUpperCase(), text: message, role: "user", createdAt: Date.now() },
  });
  for (let i = 0; i < 100; i++) {
    await wait(250);
    const c = await get("/conversations/" + cid);
    if (!c.run && c.messages.at(-1)?.text === "verified response" && c.messages.some((m) => m.text === message))
      return;
  }
  throw new Error("Conversation failed after " + message);
}
let env;
try {
  mkdirSync(data);
  await new Promise((r) => model.listen(0, "127.0.0.1", r));
  const legacyGateway = "http://127.0.0.1:" + model.address().port + "/legacy/v1";
  const newGateway = "http://127.0.0.1:" + model.address().port + "/current/v1";
  env =
    "DEFAULT_LLM_BASE_URL=" + legacyGateway + "\nAUTH_TOKENS=" +
    JSON.stringify({ [token]: "tester" }) +
    "\nMASTER_KEY=" +
    crypto.randomUUID() +
    "\nPUBLIC_URL=https://agent.example.test:8443\nALLOW_PRIVATE_HOSTS=127.0.0.1\nORG_CREATE=allowlist\nORG_CREATORS=tester\nORG_SERVICE_MODE=separate\n";
  await start(old, data);
  const id = crypto.randomUUID().toUpperCase();
  const provider = {
    id,
    name: "Account",
    model: "test-only",
    format: "openai",
    baseURL: "http://127.0.0.1:" + model.address().port + "/v1",
    maxTokens: 2048,
    stream: true,
    extraHeaders: "",
    anthropicVersion: "",
    authStyle: "bearer",
    thinkingSummary: false,
    effort: "",
    refusalFallback: false,
    serverWebSearch: false,
  };
  const before = await post("/config/ops", {
    ops: [
      { op: "put", coll: "providers", item: provider },
      { op: "select", providerID: id },
    ],
    secrets: { ["provider." + id]: key },
  });
  assert.ok(before.config.providers.some(p => p.baseURL === legacyGateway));
  assert.equal(before.config.services.filter(s => s.baseURL === legacyGateway).length, 3);
  await post("/conversations", { id: cid });
  await chat("before");
  const note = (await api("PUT", "/notes/file", { path: "private.md", baseRev: 0, content: "old note" })).note;
  const buf = crypto.getRandomValues(new Uint8Array(32000));
  const upload = await fetch(base + "/api/notes/blob?path=test.png", {
    method: "PUT",
    headers: { ...headers, "content-type": "image/png" },
    body: buf,
  });
  assert.equal(upload.status, 200);
  const file = (await upload.json()).note;
  const table = await post("/tables", { name: "跟进", columns: [{ name: "订单", type: "text" }] });
  await post("/tables/" + table.id + "/rows", { rows: [{ 订单: "A001" }] });
  await post("/memory", { content: "出行偏好高铁", category: "偏好" });
  const feed = (await post("/notes/tasks/feed", {})).url;
  assert.equal(new URL(feed).origin, "https://agent.example.test:8443");
  // The current build prioritizes Parallel. Only the two default search slots
  // change order. Verify all fields, including the user's flags and headers.
  const original = before.config.mcpServers;
  const upgraded = [...original];
  const exa = original.findIndex(s => s.defaultSearch && new URL(s.url).hostname === "mcp.exa.ai");
  const parallel = original.findIndex(s => s.defaultSearch && new URL(s.url).hostname === "search.parallel.ai");
  assert.ok(exa >= 0 && parallel > exa, "expected Exa-first search defaults in the legacy fixture");
  [upgraded[exa], upgraded[parallel]] = [original[parallel], original[exa]];
  async function check(expectedServers) {
    assert.equal((await get("/me")).userId, "tester");
    const config = await get("/config");
    assert.deepEqual(config.config.providers, before.config.providers);
    assert.deepEqual(config.config.services, before.config.services);
    assert.equal(config.config.selectedProviderID, id);
    assert.deepEqual(config.secretKeys, before.secretKeys);
    assert.deepEqual(config.config.mcpServers, expectedServers);
    const saved = await get("/notes/file?path=private.md");
    assert.equal(saved.content, "old note");
    assert.equal(saved.note.id, note.id);
    assert.equal((await get("/notes/tasks/feed")).url, feed);
    // Calendar clients keep their original URL and do not send a session cookie.
    const subscription = await fetch(base + new URL(feed).pathname, { redirect: "manual" });
    assert.equal(subscription.status, 200);
    assert.match(await subscription.text(), /BEGIN:VCALENDAR/);
    const raw = await fetch(base + "/api/notes/raw?id=" + file.id, { headers });
    assert.equal(raw.status, 200);
    assert.deepEqual(new Uint8Array(await raw.arrayBuffer()), buf);
    assert.match(JSON.stringify(await get("/memory")), /出行偏好高铁/);
    assert.match(JSON.stringify(await post("/tables/" + table.id + "/query", {})), /A001/);
    assert.ok((await get("/conversations/" + cid)).messages.some((m) => m.text === "before"));
  }
  await check(original);
  await stop();
  cpSync(data, snapshot, { recursive: true });
  console.log("PASS old data seeded and stopped snapshot created");
  const previousEnv = env;
  env = env.replace(legacyGateway, newGateway);
  await start(root, data);
  const report = execFileSync(process.execPath, ["selfhost/check.mjs", "--health"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, DATA_DIR: data, ENV_FILE: join(data, "ardelva.env"), PORT: String(port) },
  });
  assert.match(report, /本机服务可用/);
  assert.ok(!report.includes(token));
  await check(upgraded);
  await chat("after");
  const { org } = await post("/orgs", { name: "升级演练" });
  const spaces = "/o/" + org.id + "/spaces";
  const room = await post(spaces, { name: "测试空间" });
  const bytes = btoa("shared attachment");
  const sharedFile = await post(spaces + "/" + room.id + "/create", { kind: "file", title: "record", bytes });
  const download = spaces + "/" + room.id + "/file/" + sharedFile.id;
  await check(upgraded);
  console.log(
    "PASS in-place personal account, encrypted API key, model, MCP, note, calendar feed, file, table, memory and conversation",
  );
  await start(root, data, true);
  await api("GET", spaces, undefined, 404);
  await api("GET", download, undefined, 404);
  await check(upgraded);
  await start(root, data);
  assert.equal((await get(spaces)).spaces[0].id, room.id);
  assert.equal((await get(download)).bytes, bytes);
  await check(upgraded);
  console.log("PASS team spaces disabled and re-enabled without losing data");
  env = previousEnv;
  await start(old, snapshot);
  await check(original);
  await chat("restored");
  console.log("PASS old build on restored pre-upgrade snapshot");

  // A new enterprise may mandate membership without taking over personal services.
  const clean = join(parent, "first-install");
  mkdirSync(clean);
  const employee = crypto.randomUUID();
  const gateway = "https://gateway.example.test/v1";
  env = [
    "AUTH_TOKENS=" + JSON.stringify({ [token]: "owner", [employee]: "employee" }),
    "MASTER_KEY=" + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"),
    "PUBLIC_URL=https://private.example.test",
    "ORG_SERVICE_MODE=separate",
    "ORG_CREATE=allowlist",
    "ORG_CREATORS=owner",
    "DEFAULT_ORG=云杉工作室",
    "DEFAULT_ORG_OWNER=owner",
    "DEFAULT_LLM_BASE_URL=" + gateway,
    "",
  ].join("\n");
  await start(root, clean);
  const staff = (path, status = 200) =>
    api("GET", path, undefined, status, { authorization: "Bearer " + employee });
  const first = await staff("/orgs");
  assert.equal(first.orgs.length, 1);
  assert.equal(first.orgs[0].role, "member");
  assert.equal(first.canCreate, false);
  const team = "/o/" + first.orgs[0].id;
  await staff(team + "/config", 403);
  const owner = await get("/orgs");
  assert.equal(owner.orgs[0].role, "owner");
  assert.equal(owner.orgs[0].id, first.orgs[0].id);
  assert.equal(owner.canCreate, true);
  const freshFeed = (await post("/notes/tasks/feed", {})).url;
  assert.equal(new URL(freshFeed).origin, "https://private.example.test");
  assert.equal((await get(team)).managedServices, false);
  const personal = await staff("/config");
  assert.equal(personal.org, null);
  assert.ok(personal.config.providers.some((p) => p.baseURL === gateway));
  assert.equal(personal.config.mcpServers.filter((m) => m.defaultSearch).length, 2);
  const shared = team + "/spaces/" + (await post(team + "/spaces", { name: "成员项目" })).id;
  await post(shared + "/access", { subject: "*", role: "reader", version: 1 });
  const item = await post(shared + "/create", { title: "内部.txt", kind: "file", bytes: btoa("ok") });
  const resource = shared + "/file/" + item.id;
  assert.equal((await staff(resource)).bytes, btoa("ok"));
  await api("DELETE", team + "/members/employee");
  await staff(resource, 404);
  assert.equal((await staff("/orgs")).orgs.length, 0);
  assert.deepEqual((await staff("/config")).config.providers, personal.config.providers);
  console.log("PASS designated owner joins second, removal revokes attachment without touching personal services");
} finally {
  await stop();
  model.close();
  rmSync(parent, { recursive: true, force: true, maxRetries: 3 });
}
