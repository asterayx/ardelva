// 组织的初步压测：在本机用 selfhost/server.mjs（和客户机器上相同的启动方式）跑 200 个用户的默认组织，
// 模拟模型按真实速度流式输出，测：
//   1) 200 人同时第一次登录（建账号、自动加入默认组织）
//   2) 管理员改组织配置后推送到 200 人（每人的 UserAgent 刷新覆盖层）
//   3) 200 个 WebSocket 在线，并发 50 / 100 / 200 个对话：首字延迟和扣除模拟输出时间的完成耗时
//   4) 压测后管理页面的查询（成员、用量、审计日志）
//   5) workerd 的内存（RSS）和数据目录大小
// 不需要 Cloudflare 账号，不花钱。用法（在 server/ 下）：
//   npm run build && SANDBOX=off node selfhost/prepare.mjs && node test/loadtest-org.mjs
//   USERS=200 CHUNKS=20 CHUNK_MS=100 可以调整；KEEP_DATA=1 跑完保留数据目录（分析存储占用）
//   PERF_CHECK=1 USERS=10：同时 10 个对话的首字 p95 超过 300 ms 时失败（CI 用，.github/workflows/performance.yml）
import http from "node:http";
import { spawn, execSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LLM_PORT = 18951;
const PORT = 18820;
const BASE = `http://127.0.0.1:${PORT}`;
const USERS = Number(process.env.USERS ?? 200);
const CHUNKS = Number(process.env.CHUNKS ?? 20);
const CHUNK_MS = Number(process.env.CHUNK_MS ?? 100);
assert.ok(Number.isInteger(USERS) && USERS >= 1 && USERS <= 200, "USERS must be 1..200");
assert.ok(Number.isSafeInteger(CHUNKS) && CHUNKS > 0 && Number.isSafeInteger(CHUNK_MS) && CHUNK_MS >= 0);
const levels = [...new Set([50, 100, USERS].map(n => Math.min(n, USERS)))];
const MODEL_MS = CHUNKS * CHUNK_MS;
const log = (...a) => console.log("[loadtest]", ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// MARK: 模拟模型：CHUNKS 段，每段间隔 CHUNK_MS，模拟真实模型的流式速度

let llmCalls = 0, chatCalls = 0;
const arrived = new Map();
const llm = http.createServer((req, res) => {
  let body = "";
  req.setEncoding("utf8");
  req.on("data", (d) => (body += d));
  req.on("end", async () => {
    llmCalls++;
    const j = JSON.parse(body);
    if (!j.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "{\"operations\": []}" }, finish_reason: "stop" }] }));
      return;
    }
    chatCalls++;
    // 用题目里的轮次和编号将模拟模型收到请求的时间与同一台机器的客户端时间对齐。
    const tag = body.match(/并发 \d+ 的第 \d+ 个问题/g)?.at(-1);
    if (tag) arrived.set(tag, Date.now());
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (let i = 0; i < CHUNKS; i++) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `第${i}段。` } }] })}\n\n`);
      await sleep(CHUNK_MS);
    }
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 500, completion_tokens: 100 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
});

// MARK: 工具

const token = (i) => `load-token-${String(i).padStart(3, "0")}`;
const userId = (i) => `u${String(i).padStart(3, "0")}`;
async function api(i, method, path, body) {
  const r = await fetch(BASE + path, {
    method, headers: { authorization: `Bearer ${token(i)}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const t = await r.text();
  let data; try { data = JSON.parse(t); } catch { data = t; }
  return { status: r.status, data };
}
const uuid = () => crypto.randomUUID().toUpperCase();
const userMsg = (t) => ({ id: uuid(), role: "user", text: t, toolCalls: [], isError: false, isNote: false, createdAt: Date.now() });
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.ceil((p / 100) * s.length) - 1] : NaN; };
const stats = (xs) => !xs.length ? "无样本" : `p50 ${pct(xs, 50)} ms，p95 ${pct(xs, 95)} ms，最大 ${Math.max(...xs)} ms`;

let server;
function startServer(dataDir) {
  let out = "";
  const p = spawn("node", [join(root, "selfhost/server.mjs")], {
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT), HOST: "127.0.0.1" }, stdio: ["ignore", "pipe", "pipe"], detached: true,
  });
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  return { p, output: () => out };
}
async function waitUp() {
  for (let i = 0; i < 300; i++) {
    try { if ((await fetch(BASE + "/api/health")).ok) return; } catch { /* 还没启动 */ }
    await sleep(1000);
  }
  throw new Error("服务没有启动：\n" + server.output().slice(-3000));
}
// workerd 进程的内存（MB）和累计 CPU 秒数
function workerd() {
  const rows = execSync("ps -eo pid=,ppid=,rss=,times=,comm=").toString().trim().split("\n").map(l => l.trim().split(/\s+/));
  const descendants = new Set([String(server.p.pid)]);
  for (;;) {
    const prev = descendants.size;
    for (const [pid, parent] of rows) if (descendants.has(parent)) descendants.add(pid);
    if (prev === descendants.size) break;
  }
  let rss = 0, cpu = 0;
  for (const [pid, , r, t, name] of rows) {
    if (!descendants.has(pid) || name !== "workerd") continue;
    rss += Number(r);
    cpu += Number(t);
  }
  assert.ok(rss > 0, "No workerd process found in the test server process tree");
  return { rssMB: Math.round(rss / 1024), cpuS: cpu };
}

// MARK: 压测

async function main() {
  await new Promise((r) => llm.listen(LLM_PORT, "127.0.0.1", r));
  const dataDir = mkdtempSync(join(tmpdir(), "ardelva-load-"));
  const tokens = Object.fromEntries(Array.from({ length: USERS + 1 }, (_, i) => [token(i), userId(i)]));
  writeFileSync(join(dataDir, "ardelva.env"),
    `MASTER_KEY=${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}\n` +
    `ORG_SERVICE_MODE=managed\nORG_INTERNAL_AI_URLS=http://127.0.0.1:${LLM_PORT}/v1\nPUBLIC_URL=https://agent.example.test\nAUTH_TOKENS=${JSON.stringify(tokens)}\nDEFAULT_SEARCH_MCP=off\nALLOW_PRIVATE_HOSTS=127.0.0.1\n` +
    `DEFAULT_ORG=压测公司\nDEFAULT_ORG_OWNER=${userId(0)}\n`);
  server = startServer(dataDir);
  const report = [];
  try {
    await waitUp();
    // OWNER_LAST=1 tests the reserved seat without changing the normal benchmark.
    const ownerLast = process.env.OWNER_LAST === "1" && USERS === 200;
    const first = (await api(ownerLast ? 1 : 0, "GET", "/api/orgs")).data;
    const orgId = first.orgs[0].id;
    log(`server up，组织 ${orgId}，空载内存 ${workerd().rssMB} MB`);

    // 1) 其余的人同时第一次登录
    let t0 = Date.now();
    const lat = await Promise.all(Array.from({ length: USERS - 1 }, async (_, k) => {
      const s = Date.now();
      const r = await api(k + (ownerLast ? 2 : 1), "GET", "/api/orgs");
      if (ownerLast && r.status === 409) return null;
      assert.equal(r.data.orgs?.[0]?.id, orgId, JSON.stringify(r.data));
      return Date.now() - s;
    }));
    const joinedMs = Date.now() - t0;
    if (ownerLast) {
      assert.equal(lat.filter(ms => ms === null).length, 1);
      const owner = await api(0, "GET", "/api/orgs");
      assert.equal(owner.data.orgs[0].role, "owner");
      assert.equal((await api(0, "GET", `/api/o/${orgId}/members`)).data.length, USERS);
      log("199 staff admitted, last seat reserved for configured owner OK");
      return;
    }
    const members = (await api(0, "GET", `/api/o/${orgId}/members`)).data;
    assert.equal(members.length, USERS);
    if (USERS === 200) {
      const path = "/api/o/" + orgId + "/members/" + userId(199);
      for (const route of ["/api/me", "/api/orgs"]) {
        const denied = await api(200, "GET", route);
        assert.equal(denied.status, 409);
        assert.match(denied.data.error, /200/);
      }
      assert.equal((await api(0, "DELETE", path)).status, 200);
      assert.equal((await api(200, "GET", "/api/orgs")).status, 200);
      assert.equal((await api(0, "POST", path + "/restore")).status, 409);
      assert.equal((await api(0, "DELETE", "/api/o/" + orgId + "/members/" + userId(200))).status, 200);
      assert.equal((await api(0, "POST", path + "/restore")).status, 200);
      log("200 active members, admission and restore limits OK");
    }
    report.push(["首次登录并加入组织", `${USERS - 1} 人同时：${stats(lat)}；全部完成 ${joinedMs} ms`]);
    log(report.at(-1).join("："), `| 内存 ${workerd().rssMB} MB`);

    // 2) 组织配置模型（密钥由组织保管），推送到所有人
    const PID = uuid();
    const provider = { id: PID, name: "压测模型", format: "openai", baseURL: `http://127.0.0.1:${LLM_PORT}/v1`, model: "mock",
      maxTokens: 1000, stream: true, extraHeaders: "", anthropicVersion: "", authStyle: "xApiKey", thinkingSummary: false,
      effort: "", refusalFallback: false, serverWebSearch: false };
    t0 = Date.now();
    const ops = await api(0, "POST", `/api/o/${orgId}/config/ops`, {
      baseRev: 0, ops: [{ op: "put", coll: "providers", item: provider }, { op: "select", providerID: PID }], secrets: { [`provider.${PID}`]: "org-key" },
    });
    assert.equal(ops.status, 200, JSON.stringify(ops.data));
    const saveMs = Date.now() - t0;
    // 推送完成：每个人的配置里都有了组织的模型
    const seen = new Set();
    while (seen.size < USERS && Date.now() - t0 < 120_000) {
      await Promise.all(Array.from({ length: USERS }, async (_, i) => {
        if (seen.has(i)) return;
        const c = (await api(i, "GET", "/api/config")).data;
        if (c.config?.selectedProviderID === PID) seen.add(i);
      }));
    }
    assert.equal(seen.size, USERS, "配置没有推送到所有人");
    report.push(["组织改配置推送到所有人", `保存 ${saveMs} ms；${USERS} 人都生效 ${Date.now() - t0} ms（含轮询）`]);
    log(report.at(-1).join("："));

    // 3) 200 个 WebSocket 在线
    const firstDelta = new Map(); // convId → 时间
    const done = new Map();
    const sockets = await Promise.all(Array.from({ length: USERS }, async (_, i) => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/ws?token=${token(i)}`);
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data);
        if (m.type === "delta" && m.text && !firstDelta.has(m.convId)) firstDelta.set(m.convId, Date.now());
        if (m.type === "run" && m.run === null) done.set(m.convId, Date.now());
      };
      await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; });
      ws.send(JSON.stringify({ type: "hello", lastSeq: 0 }));
      return ws;
    }));
    await sleep(1000);
    log(`${USERS} 个 WebSocket 在线，内存 ${workerd().rssMB} MB`);

    for (const n of levels) {
      const start = new Map(), ack = new Map(), model = new Map();
      const cpu0 = workerd().cpuS;
      t0 = Date.now();
      const convs = await Promise.all(Array.from({ length: n }, async (_, i) => {
        const id = uuid();
        start.set(id, Date.now());
        const prompt = `并发 ${n} 的第 ${i} 个问题`;
        model.set(id, prompt);
        const r = await api(i, "POST", `/api/conversations/${id}/send`, { message: userMsg(prompt) });
        ack.set(id, Date.now());
        assert.equal(r.status, 200, JSON.stringify(r.data));
        return id;
      }));
      while (convs.some((id) => !done.has(id)) && Date.now() - t0 < 180_000) await sleep(200);
      const missing = convs.filter((id) => !done.has(id));
      assert.equal(missing.length, 0, `${missing.length} 个对话没有完成`);
      assert.ok(convs.every(id => firstDelta.has(id) && firstDelta.get(id) <= done.get(id)), "部分对话没有收到首字");
      const ttft = convs.map((id) => firstDelta.get(id) - start.get(id));
      const overhead = convs.map((id) => done.get(id) - start.get(id) - MODEL_MS);
      const w = workerd();
      report.push([`并发 ${n} 个对话`, `首字 ${stats(ttft)}；除模型外的耗时 ${stats(overhead)}；内存 ${w.rssMB} MB，CPU ${w.cpuS - cpu0} 秒`]);
      log(report.at(-1).join("："));
      // 清单目标：助理首字的服务器自身开销 ≤300 ms。并发越高排队越久（一个 workerd 进程），门槛只管同时 10 个以内
      if (process.env.PERF_CHECK && n <= 10) assert.ok(pct(ttft, 95) <= 300, `并发 ${n} 首字 p95 ${pct(ttft, 95)} ms，超过 300 ms`);
      const toModel = convs.map(id => arrived.get(model.get(id)) - start.get(id));
      assert.ok(toModel.every(Number.isFinite), "缺少模型到达时间");
      log(`并发 ${n} 分段 P95(ms) 请求确认 ${pct(convs.map(id => ack.get(id) - start.get(id)), 95)}，发出到模型 ${pct(toModel, 95)}，模型到首字 ${pct(convs.map((id, i) => ttft[i] - toModel[i]), 95)}`);
      // 结果核对在计时和采样之后进行。
      const timings = await Promise.all(convs.map(async (id, i) => {
        const r = await api(i, "GET", `/api/runs?convId=${id}`);
        assert.equal(r.data[0]?.status, "ok", `run ${id} failed`);
        const detail = await api(i, "GET", `/api/runs/${r.data[0].id}`);
        assert.equal(detail.status, 200);
        const run = detail.data;
        const queued = run.phases?.find(p => p.name === "排队");
        const prep = run.phases?.find(p => p.name === "准备");
        const provider = run.phases?.find(p => p.name === "第 1 步：模型");
        if (!queued || !prep || !provider) return null;
        // workerd 的时钟随 I/O 更新，以下各段为近似值。分位数不能相加。
        const startMs = run.startedAt - start.get(id);
        return [startMs, queued.ms, prep.at - queued.ms, prep.ms, provider.at - prep.at - prep.ms,
          toModel[i] - startMs - provider.at];
      }));
      const samples = timings.filter(Boolean);
      assert.ok(samples.length, "未采集到运行分段");
      log(`并发 ${n} 服务端分段 P95(ms)，样本 ${samples.length}/${n}`,
        ["发送至创建运行记录", "排队", "进入准备前", "准备", "组装", "模型调用至到达"]
          .map((label, i) => label + " " + pct(samples.map(row => row[i]), 95)).join("，"));
      await sleep(2000);
    }
    for (const ws of sockets) ws.close();

    // 4) 管理页面的查询
    for (const [name, path] of [["成员列表", "/members"], ["用量", "/usage"], ["审计日志", "/audit"]]) {
      t0 = Date.now();
      const r = await api(0, "GET", `/api/o/${orgId}${path}`);
      assert.equal(r.status, 200);
      report.push([`管理页：${name}`, `${Date.now() - t0} ms`]);
    }
    const usage = (await api(0, "GET", `/api/o/${orgId}/usage`)).data;
    const runs = levels.reduce((sum, n) => sum + n, 0);
    assert.deepEqual(usage.total, { runs, inputTokens: runs * 500, outputTokens: runs * 100 });
    log("用量：", JSON.stringify(usage).slice(0, 300));

    const w = workerd();
    const du = execSync(`du -sm ${join(dataDir, "state")} 2>/dev/null || du -sm ${dataDir}`).toString().split(/\s/)[0];
    report.push(["压测结束", `workerd 内存 ${w.rssMB} MB，累计 CPU ${w.cpuS} 秒，数据目录 ${du} MB，流式请求 ${chatCalls} 次，非流式请求 ${llmCalls - chatCalls} 次`]);
    console.log("\n| 项目 | 结果 |\n|---|---|\n" + report.map(([a, b]) => `| ${a} | ${b} |`).join("\n"));
  } catch (e) {
    console.error(server.output().slice(-4000));
    throw e;
  } finally {
    try { process.kill(-server.p.pid, "SIGTERM"); } catch { /* 已退出 */ }
    await sleep(3000);
    llm.close();
    if (process.env.KEEP_DATA) log("数据目录保留在", dataDir);
    else rmSync(dataDir, { recursive: true, force: true });
  }
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
