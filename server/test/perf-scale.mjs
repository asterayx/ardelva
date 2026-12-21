// 性能测量（测试计划第 3 阶段）：在本机另起一台私有化部署服务器（selfhost/server.mjs，和客户机器一样的启动方式），
// 通过公开的 HTTP 接口造一组数据，再测清单「性能指标」里服务器一侧的操作，输出 p50 / p95。
// 不需要 Cloudflare 账号、不调用真实模型，数据目录跑完删除（KEEP_DATA=1 保留）。
//
//   npm run build && SANDBOX=off node selfhost/prepare.mjs && node test/perf-scale.mjs
//
//   PERF_CHECK=1 超过门槛（清单「性能指标」的建议目标；没有目标的项是挡退化的宽松上限）时失败，CI 用（.github/workflows/performance.yml）
//   SCALE=large（默认）单人 1 万篇笔记、组织 5 千篇文档、表格 1 万行；SCALE=small 13 人规模的十分之一左右，对照用
//   NOTES / ORG_DOCS / ROWS 单独覆盖数量；SAMPLES 每项采样次数（默认 60）；OUT=文件 把结果写成 JSON
//
// 只测服务器自身（本机回环，不含公网和浏览器渲染）；网页首屏、滚动见 web-performance.mjs，App 冷启动在 Mac 上测。
import { spawn, execSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir, cpus, totalmem } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.PORT ?? 18830);
const BASE = `http://127.0.0.1:${PORT}`;
const LARGE = (process.env.SCALE ?? "large") !== "small";
const NOTES = Number(process.env.NOTES ?? (LARGE ? 10000 : 300));
const ORG_DOCS = Number(process.env.ORG_DOCS ?? (LARGE ? 5000 : 200));
const ROWS = Number(process.env.ROWS ?? (LARGE ? 10000 : 300));
const SAMPLES = Number(process.env.SAMPLES ?? 60);
const USERS = 10; // 并发 10 用的账号数
const log = (...a) => console.log("[perf]", ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// MARK: 工具

const token = (i) => `perf-token-${i}`;
const userId = (i) => `p${i}`;
async function api(i, method, path, body, headers = {}) {
  const r = await fetch(BASE + path, {
    method, headers: { authorization: `Bearer ${token(i)}`, "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const t = await r.text();
  let data; try { data = JSON.parse(t); } catch { data = t; }
  if (r.status >= 400) throw new Error(`${method} ${path} → ${r.status} ${t.slice(0, 300)}`);
  return data;
}
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.ceil((p / 100) * s.length) - 1] : NaN; };
const r1 = (x) => Math.round(x * 10) / 10;
async function timed(fn) { const t = performance.now(); const v = await fn(); return [performance.now() - t, v]; }
/// 跑 n 次（并发 c），返回耗时数组
async function sample(n, c, fn) {
  const out = [];
  let next = 0;
  await Promise.all(Array.from({ length: c }, async (_, w) => {
    for (let k; (k = next++) < n;) out.push((await timed(() => fn(k, w)))[0]);
  }));
  return out;
}
/// 并发 c 个 worker 把 n 件事做完（造数据用）
async function pool(n, c, fn) {
  let next = 0, done = 0;
  const t0 = Date.now();
  await Promise.all(Array.from({ length: c }, async () => {
    for (let k; (k = next++) < n;) {
      await fn(k);
      if (++done % 1000 === 0) log(`  ${done}/${n}（${Math.round((Date.now() - t0) / 1000)} s）`);
    }
  }));
  return Date.now() - t0;
}

// 拟真的中文正文：每篇有自己的编号和几个主题词，检索时能用编号精确命中、用主题词模糊命中
const TOPICS = ["报价审批", "客户回访", "合同续签", "供应商评估", "季度预算", "招聘计划", "产品路线图", "安全审计", "发票报销", "数据迁移",
  "上线检查", "培训安排", "库存盘点", "渠道合作", "用户访谈", "竞品分析", "服务器扩容", "隐私合规", "售后工单", "年度总结"];
const CITIES = ["杭州", "上海", "深圳", "成都", "北京", "苏州", "武汉", "西安"];
const PEOPLE = ["林夏", "周岚", "钟言", "叶航", "沈之", "陆明", "许晴", "顾川"];
const pick = (a, i) => a[i % a.length];
function body(i, prefix) {
  const t1 = pick(TOPICS, i), t2 = pick(TOPICS, i * 7 + 3), who = pick(PEOPLE, i * 3), city = pick(CITIES, i * 5);
  const lines = [`# ${t1} · ${prefix}${i}`, "", `编号 ${prefix}-${String(i).padStart(5, "0")}，负责人 ${who}，地点 ${city}。`, ""];
  for (let p = 0; p < 6; p++) {
    lines.push(`## ${pick(["背景", "进展", "风险", "下一步", "决定", "附注"], p)}`,
      `${who}和${pick(PEOPLE, i + p)}在${city}讨论了${t1}，涉及${t2}。约定第 ${(i % 12) + 1} 周前给出方案，预算 ${(i * 37) % 900 + 100} 万元。` +
      `如果${t2}延期，先通知${pick(PEOPLE, i + p + 1)}，并在周会上复盘。`, "");
  }
  lines.push(`- [ ] 跟进${t1}（${who}）`, `- [x] 整理${t2}纪要`);
  return lines.join("\n");
}
const notePath = (i) => `资料/${pick(TOPICS, i)}/${pick(TOPICS, i)}-${String(i).padStart(5, "0")}.md`;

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
function workerdRSS() {
  const rows = execSync("ps -eo pid=,ppid=,rss=,comm=").toString().trim().split("\n").map((l) => l.trim().split(/\s+/));
  const tree = new Set([String(server.p.pid)]);
  for (let prev = 0; prev !== tree.size;) { prev = tree.size; for (const [pid, parent] of rows) if (tree.has(parent)) tree.add(pid); }
  return Math.round(rows.filter(([pid, , , n]) => tree.has(pid) && n === "workerd").reduce((s, r) => s + Number(r[2]), 0) / 1024);
}

// MARK: 测量

const results = [];
/// target：清单里的建议目标；没有目标的项传 { limit }，只挡明显的退化
function report(name, xs, target, extra = "") {
  const limit = typeof target === "object" ? target.limit : target;
  target = typeof target === "object" ? undefined : target;
  const row = { name, n: xs.length, p50: r1(pct(xs, 50)), p95: r1(pct(xs, 95)), max: r1(Math.max(...xs)), target, limit, ...(extra ? { note: extra } : {}) };
  results.push(row);
  const over = limit && row.p95 > limit ? `  ✗ 超过 ${limit} ms` : limit ? `  ✓ ≤${limit} ms` : "";
  log(`${name}：p50 ${row.p50} ms，p95 ${row.p95} ms，最大 ${row.max} ms（${xs.length} 次）${over}${extra ? "  " + extra : ""}`);
}

async function main() {
  const dataDir = mkdtempSync(join(tmpdir(), "ardelva-perf-"));
  const tokens = Object.fromEntries(Array.from({ length: USERS }, (_, i) => [token(i), userId(i)]));
  writeFileSync(join(dataDir, "ardelva.env"),
    `MASTER_KEY=${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}\n` +
    `PUBLIC_URL=https://agent.example.test\nAUTH_TOKENS=${JSON.stringify(tokens)}\nDEFAULT_SEARCH_MCP=off\nPERSONAL_STORAGE=server\n` +
    `DEFAULT_ORG=性能测试公司\nDEFAULT_ORG_OWNER=${userId(0)}\nORG_SINGLE=on\n`);
  server = startServer(dataDir);
  const meta = { scale: LARGE ? "large" : "small", notes: NOTES, orgDocs: ORG_DOCS, rows: ROWS, cpus: cpus().length, memGB: Math.round(totalmem() / 2 ** 30), date: new Date().toISOString() };
  try {
    await waitUp();
    log("服务已启动", JSON.stringify(meta));
    for (let i = 0; i < USERS; i++) await api(i, "GET", "/api/me");
    const org = (await api(0, "GET", "/api/orgs")).orgs[0];
    assert.ok(org, "默认组织");
    const o = `/api/o/${org.id}`;

    // 造数据 ① 个人笔记
    const revs = new Map();
    let ms = await pool(NOTES, 16, async (i) => {
      const r = await api(0, "PUT", "/api/notes/file", { path: notePath(i), content: body(i, "N"), baseRev: 0 });
      revs.set(i, r.note?.rev ?? r.rev);
    });
    log(`造个人笔记 ${NOTES} 篇：${Math.round(ms / 1000)} s（${r1(ms / NOTES)} ms/篇，并发 16）`);
    meta.seedNotesMs = ms;

    // ② 组织文档：一个空间，ORG_DOCS 篇笔记
    const space = await api(0, "POST", `${o}/spaces`, { name: "资料库" });
    const sp = `${o}/spaces/${space.id}`;
    for (let i = 1; i < USERS; i++) await api(0, "POST", `${sp}/access`, { version: i, subject: "u:" + userId(i), role: "reader" });
    ms = await pool(ORG_DOCS, 16, (i) => api(0, "POST", `${sp}/create`, { kind: "note", title: `${pick(TOPICS, i)} · D${i}`, text: body(i, "D") }));
    log(`造组织文档 ${ORG_DOCS} 篇：${Math.round(ms / 1000)} s`);
    meta.seedOrgMs = ms;

    // ③ 表格 ROWS 行
    const table = await api(0, "POST", `${sp}/create`, { kind: "table", title: "客户总表", fields: ["客户", "城市", "阶段", "负责人", { name: "金额", type: "number" }] });
    const fields = (await api(0, "POST", `${sp}/page/${table.id}`, {})).fields.map((f) => f.id);
    const t0 = Date.now();
    for (let k = 0; k < ROWS; k += 500) {
      const rows = Array.from({ length: Math.min(500, ROWS - k) }, (_, j) => {
        const i = k + j;
        return Object.fromEntries([`客户${i}`, pick(CITIES, i), pick(["线索", "商机", "签约", "流失"], i), pick(PEOPLE, i), String((i * 37) % 900)].map((v, x) => [fields[x], v]));
      });
      await api(0, "POST", `${sp}/append/${table.id}`, { rows });
    }
    log(`造表格 ${ROWS} 行：${Math.round((Date.now() - t0) / 1000)} s`);
    meta.seedRowsMs = Date.now() - t0;

    // ④ 日程：一个月 120 条
    const month0 = Date.UTC(2027, 0, 1);
    for (let i = 0; i < 120; i++) {
      const start = month0 + (i % 28) * 86400000 + (1 + (i % 9)) * 3600000;
      await api(0, "POST", "/api/calendar/events", { title: `${pick(TOPICS, i)}会`, start, end: start + 3600000 }).catch((e) => { if (i === 0) log("日程写入失败（跳过日程造数）：", e.message); });
    }

    // 等个人检索把最后一篇编进索引
    const lastCode = `N-${String(NOTES - 1).padStart(5, "0")}`;
    const ti = Date.now();
    for (let k = 0; ; k++) {
      const r = await api(0, "POST", "/api/memory/search", { query: lastCode, scope: "knowledge", limit: 5 });
      if (JSON.stringify(r).includes(lastCode)) break;
      if (Date.now() - ti > 15 * 60_000) { log("15 分钟内个人检索没找到最后一篇，按当前索引继续"); break; }
      await sleep(2000);
    }
    meta.indexWaitMs = Date.now() - ti;
    log(`个人检索索引就绪：等了 ${Math.round(meta.indexWaitMs / 1000)} s；workerd 内存 ${workerdRSS()} MB`);

    // MARK: 操作
    const rnd = (k) => (k * 7919) % NOTES;
    report("打开笔记", await sample(SAMPLES, 1, (k) => api(0, "GET", "/api/notes/file?path=" + encodeURIComponent(notePath(rnd(k))))), 300);
    report("保存笔记", await sample(SAMPLES, 1, async (k) => {
      const i = rnd(k + 1);
      const r = await api(0, "PUT", "/api/notes/file", { path: notePath(i), content: body(i, "N") + `\n\n修改 ${k}`, baseRev: revs.get(i) });
      revs.set(i, r.note?.rev ?? r.rev);
    }), 500);
    report("笔记列表全量（首次同步元数据）", await sample(5, 1, async () => {
      let n = 0;
      for (let since = 0, more = true; more;) { const p = await api(0, "GET", `/api/notes?since=${since}&limit=1000`); n += p.changes.length; since = p.seq; more = !!p.more; }
      assert.ok(n >= NOTES, `列表只有 ${n} 项`);
    }), { limit: 1000 });
    // 同步：设备 A 保存后，设备 B 增量拉取看到这次改动（B 每 20 ms 轮询，真实 App 由 WebSocket 通知后拉取）
    let cursor = 0;
    for (let more = true; more;) { const p = await api(0, "GET", `/api/notes?since=${cursor}&limit=1000`); cursor = p.seq; more = !!p.more; }
    report("同步：一处保存到另一台设备拉到", await sample(20, 1, async (k) => {
      const i = rnd(k + 101);
      const mark = `同步标记 ${k}-${Date.now()}`;
      const r = await api(0, "PUT", "/api/notes/file", { path: notePath(i), content: body(i, "N") + "\n" + mark, baseRev: revs.get(i) });
      revs.set(i, r.note?.rev ?? r.rev);
      for (;;) {
        const p = await api(0, "GET", `/api/notes?since=${cursor}&limit=100`, undefined, { "x-ardelva-device": "B" });
        cursor = p.seq;
        if (p.changes.some((n) => n.path === notePath(i))) return;
        await sleep(20);
      }
    }), 3000);
    report("笔记标题搜索（/api/notes/search）", await sample(SAMPLES, 1, (k) => api(0, "GET", "/api/notes/search?q=" + encodeURIComponent(pick(TOPICS, k)) + "&limit=20")), { limit: 300 });
    const q = (k) => k % 2 ? `N-${String(rnd(k)).padStart(5, "0")}` : `${pick(TOPICS, k)} ${pick(CITIES, k)} 预算`;
    report("个人检索 并发 1", await sample(SAMPLES, 1, (k) => api(0, "POST", "/api/memory/search", { query: q(k), scope: "all", limit: 20 })), 150);
    report("个人检索 并发 10", await sample(SAMPLES * 2, 10, (k) => api(0, "POST", "/api/memory/search", { query: q(k), scope: "all", limit: 20 })), 150, "同一用户 10 个请求同时进来");
    const oq = (k) => k % 2 ? `D${rnd(k) % ORG_DOCS}` : pick(TOPICS, k);
    report("企业检索 并发 1", await sample(SAMPLES, 1, (k) => api(0, "POST", `${o}/spaces/search`, { query: oq(k) })), 500);
    report("企业检索 并发 10", await sample(SAMPLES * 2, 10, (k, w) => api(w, "POST", `${o}/spaces/search`, { query: oq(k) })), 500, "10 个成员同时检索");
    report("表格翻页（每页 50 行）", await sample(SAMPLES, 1, (k) => api(0, "POST", `${sp}/page/${table.id}`, { offset: ((k * 997) % Math.max(1, ROWS - 50)), limit: 50 })), 500);
    report("表格翻页 并发 10", await sample(SAMPLES * 2, 10, (k, w) => api(w, "POST", `${sp}/page/${table.id}`, { offset: ((k * 997) % Math.max(1, ROWS - 50)), limit: 50 })), 500);
    report("表格筛选（关键词）", await sample(SAMPLES, 1, (k) => api(0, "POST", `${sp}/page/${table.id}`, { query: pick(CITIES, k), limit: 50 })), 500);
    report("日历月视图", await sample(SAMPLES, 1, (k) => {
      const from = Date.UTC(2027, k % 2, 1) - 7 * 86400000;
      return api(0, "GET", `/api/calendar/events?from=${from}&to=${from + 42 * 86400000}&tz=Asia%2FShanghai`);
    }), 200);

    // CalDAV：系统日历一次同步（PROPFIND 日历集合 + REPORT 拿全部日程）
    const dev = await api(0, "POST", "/api/calendar/devices", { name: "性能测试 iPhone" });
    const davURL = new URL(dev.url);
    const auth = "Basic " + Buffer.from(davURL.pathname.split("/")[3] + ":" + dev.password).toString("base64");
    const dav = async (path, method, depth, xml) => {
      const r = await fetch(BASE + path, { method, headers: { authorization: auth, depth, "content-type": "application/xml" }, body: xml });
      await r.text();
      assert.equal(r.status, 207, `${method} ${path}`);
    };
    const report_xml = `<?xml version="1.0"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"/></c:comp-filter></c:filter></c:calendar-query>`;
    report("CalDAV 同步一次", await sample(20, 1, async () => {
      await dav(davURL.pathname, "PROPFIND", "1");
      await dav(davURL.pathname + "ardelva/", "REPORT", "1", report_xml);
    }), 1000);

    meta.rssMB = workerdRSS();
    log(`workerd 内存 ${meta.rssMB} MB`);
    console.log("\n" + JSON.stringify({ meta, results }, null, 1));
    if (process.env.OUT) writeFileSync(process.env.OUT, JSON.stringify({ meta, results }, null, 1));
    if (process.env.PERF_CHECK) {
      const over = results.filter((r) => r.limit && r.p95 > r.limit);
      assert.deepEqual(over.map((r) => `${r.name}：p95 ${r.p95} ms > ${r.limit} ms`), [], "超过性能门槛");
      log("性能门槛全部通过");
    }
  } catch (e) {
    console.error(server.output().slice(-3000));
    throw e;
  } finally {
    try { process.kill(-server.p.pid, "SIGTERM"); } catch { /* 已退出 */ }
    await sleep(1500);
    if (!process.env.KEEP_DATA) rmSync(dataDir, { recursive: true, force: true });
    else log("数据目录保留：", dataDir);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
