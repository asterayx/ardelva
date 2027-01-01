// 私有化部署的端到端测试：在私有化部署镜像（selfhost/Dockerfile，客户机器上同一个镜像）里运行同一份构建产物，
// 验证：令牌登录、对话、run_python 沙盒（本机 Docker）生成 SVG、文件下载、WebSocket、
// 调试接口不对外、默认组织（DEFAULT_ORG）、系统日历（CalDAV）读写、重启后数据仍在。
// 用法（Linux，需要 Docker）：docker build -f selfhost/Dockerfile -t ardelva-server . && node test/selfhost-e2e.mjs
//   ARDELVA_IMAGE：要测的镜像，默认 ardelva-server
//   SANDBOX_PLATFORM：沙盒镜像的架构（linux/amd64、linux/arm64），默认和本机 Docker 一样
//   SANDBOX=off：不挂 docker.sock，跳过沙盒部分，并在 wrangler / miniflare 两种运行方式之间切换重启
import { makeNoisePNG, makePDF } from "./fixtures.mjs";
import { makeMail } from "./imap-fake.mjs";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const LLM_PORT = 18941;
const PORT = 18810;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = "selfhost-token-1";
const withSandbox = process.env.SANDBOX !== "off";
const log = (...a) => console.log("[selfhost-e2e]", ...a);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// MARK: 模拟模型：「画图」时调用 run_python 画一张 SVG，工具结果回来后给出最终回复

const sse = (res, chunks) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 5 } })}\n\n`);
  res.end("data: [DONE]\n\n");
};
const text = (t) => [{ choices: [{ delta: { content: t } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }];
const PLOT = [
  "import matplotlib.pyplot as plt",
  "plt.plot([1, 2, 3], [2, 4, 1])",
  "plt.title('selfhost')",
  "plt.savefig('output/chart.svg')",
  "print('saved')",
].join("\n");

const llm = http.createServer((req, res) => {
  let body = "";
  req.setEncoding("utf8");
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    if (req.headers.authorization !== "Bearer sk-local") {
      res.writeHead(401).end();
      return;
    }
    const j = JSON.parse(body);
    const sys = JSON.stringify(j.messages.filter((m) => m.role === "system"));
    if (sys.includes("帮用户筛选")) {
      // 邮件判断：含「报价」的跟踪，其余不跟踪
      const user = JSON.stringify(j.messages.at(-1).content);
      const emails = [...user.matchAll(/<email i=\\"(\d+)\\">([\s\S]*?)<\/email>/g)];
      const out = JSON.stringify(emails.map(([, i, t]) => t.includes("报价")
        ? { i: Number(i), track: true, category: "报价要求", priority: "high", title: "回复王经理：50 套报价", due: null,
            summary: "王经理要 50 套设备的报价。", reply: "王经理您好，报价单稍后发您。", actions: null, reason: "客户询价" }
        : { i: Number(i), track: false, category: "其他", reason: "通知" }));
      if (!j.stream) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: out }, finish_reason: "stop" }] }));
        return;
      }
      return sse(res, text(out));
    }
    if (!j.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "{\"operations\": []}" }, finish_reason: "stop" }] }));
      return;
    }
    const msgs = j.messages.filter((m) => m.role !== "system");
    const last = msgs.at(-1);
    const hasPython = (j.tools ?? []).some((t) => t.function?.name === "run_python");
    if (last.role === "user" && JSON.stringify(last.content).includes("画图") && hasPython) {
      return sse(res, [
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_py", function: { name: "run_python", arguments: JSON.stringify({ code: PLOT, timeout_seconds: 120 }) } }] } }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    }
    if (last.role === "tool") return sse(res, text(`画好了：${last.content.slice(0, 40)}`));
    return sse(res, text("你好，这里是私有化部署。"));
  });
});

// MARK: 辅助

const api = async (method, path, body) => {
  const r = await fetch(BASE + path, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const t = await r.text();
  let data; try { data = JSON.parse(t); } catch { data = t; }
  return { status: r.status, data };
};
const uuid = () => crypto.randomUUID().toUpperCase();
const userMsg = (t) => ({ id: uuid(), role: "user", text: t, toolCalls: [], isError: false, isNote: false, createdAt: Date.now() });

async function waitRunDone(convId, ms) {
  const end = Date.now() + ms;
  let c = null, lastStatus = "";
  while (Date.now() < end) {
    c = (await api("GET", `/api/conversations/${convId}`)).data;
    if (c?.conversation && !c.run && c.messages.some((m) => m.role === "assistant" && !m.isNote && m.text)) return c;
    const status = c?.run ? `${c.run.state ?? ""} ${c.run.status ?? ""}` : "无运行";
    if (status !== lastStatus) { log(`  [${convId.slice(0, 8)}] ${status}`); lastStatus = status; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  // 超时：把运行状态和消息打出来，方便看卡在哪一步
  console.error(JSON.stringify({ run: c?.run, messages: c?.messages?.map((m) => [m.role, m.isError, (m.text ?? "").slice(0, 300), m.toolCalls?.map((t) => t.name)]) }, null, 1));
  throw new Error("等待回复超时");
}

// 服务器跑在私有化部署镜像里（selfhost/Dockerfile），和客户机器上的启动方式相同：
// 数据目录挂到 /data，沙盒通过挂进去的 docker.sock 在宿主机的 Docker 里另起容器。
// --network host：workerd 按 127.0.0.1 上映射的端口连沙盒容器，模拟模型、IMAP 也在本机
const IMAGE = process.env.ARDELVA_IMAGE || "ardelva-server";
const CONTAINER = "ardelva-selfhost-e2e";
const imapFixture = fileURLToPath(new URL("./imap-fake.mjs", import.meta.url));
const docker = (args) => spawnSync("docker", args, { encoding: "utf8" });

// 仅测试容器里的进程监听标准邮件端口。宿主机的 runner 不需要低端口权限。
// stdin 随测试退出而关闭，容器停止时也会清理模拟服务。
async function startContainerImap(box) {
  const port = 993;
  const p = spawn("docker", ["exec", "-i", CONTAINER, "node", "--input-type=module", "-e", `
    import { startImapServer } from "/tmp/imap-fake.mjs";
    const server = await startImapServer(JSON.parse(process.argv[1]), Number(process.argv[2]));
    process.stdin.on("end", server.close).resume();
    process.stdout.write("1");
  `, JSON.stringify(box), String(port)]);
  let stderr = "";
  p.stderr.on("data", (chunk) => (stderr += chunk));
  const closed = once(p, "close");
  try {
    const [ready] = await Promise.race([
      once(p.stdout, "data", { signal: AbortSignal.timeout(15000) }),
      closed.then(([code]) => { throw new Error(`模拟 IMAP 启动失败 (${code}): ${stderr}`); }),
    ]);
    assert.equal(ready.toString(), "1");
  } catch (error) {
    p.stdin.end();
    throw error;
  }
  return { port, async close() {
    p.stdin.end();
    const [code] = await closed;
    assert.equal(code, 0, stderr);
  } };
}

function startServer(dataDir, runtime = "") {
  docker(["rm", "-f", CONTAINER]);
  let out = "";
  const args = ["run", "--rm", "--name", CONTAINER, "--network", "host", "-v", `${dataDir}:/data`,
    "-v", `${imapFixture}:/tmp/imap-fake.mjs:ro`,
    "-e", `PORT=${PORT}`, "-e", "X_LOCAL_OBSERVABILITY=false", "-e", `SANDBOX=${withSandbox ? "on" : "off"}`];
  if (runtime) args.push("-e", `SELFHOST_RUNTIME=${runtime}`);
  if (process.env.SANDBOX_PLATFORM) args.push("-e", `SANDBOX_PLATFORM=${process.env.SANDBOX_PLATFORM}`);
  if (withSandbox) args.push("-v", "/var/run/docker.sock:/var/run/docker.sock");
  // 测试机走 TLS 检查代理时（SSL_CERT_FILE 指向代理的根证书），容器里构建沙盒镜像的 docker 命令行也要用它
  if (process.env.SSL_CERT_FILE) args.push("-v", `${process.env.SSL_CERT_FILE}:/etc/ssl/extra-ca.pem:ro`, "-e", "SSL_CERT_FILE=/etc/ssl/extra-ca.pem", "-e", "NODE_EXTRA_CA_CERTS=/etc/ssl/extra-ca.pem");
  const p = spawn("docker", [...args, IMAGE], { stdio: ["ignore", "pipe", "pipe"] });
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  return { p, output: () => out };
}
const stopServer = async (s) => {
  docker(["stop", "-t", "20", CONTAINER]);
  await new Promise((r) => (s.p.exitCode === null ? s.p.once("exit", r) : r()));
};
async function waitUp(s) {
  for (let i = 0; i < 300; i++) {
    try { if ((await fetch(BASE + "/api/health")).ok) return; } catch { /* 还没启动 */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("服务没有启动：\n" + s.output().slice(-3000));
}

async function configureModel() {
  // 默认配置 + 换成模拟模型
  const cfg = (await api("GET", "/api/config")).data;
  // 私有化部署没配 DEFAULT_LLM_BASE_URL：新账号不带默认模型（不会把对话发到我们的服务）
  assert.equal(cfg.config.providers.length, 0, "新账号不带默认模型");
  const pid = uuid();
  const provider = { id: pid, name: "Mock", format: "openai", baseURL: `http://127.0.0.1:${LLM_PORT}/v1`, model: "mock",
    maxTokens: 1000, stream: true, extraHeaders: "", anthropicVersion: "", authStyle: "xApiKey", thinkingSummary: false,
    effort: "", refusalFallback: false, serverWebSearch: false };
  const put = await api("PUT", "/api/config", {
    config: { ...cfg.config, providers: [provider], selectedProviderID: pid }, secrets: { [`provider.${pid}`]: "sk-local" },
  });
  assert.equal(put.status, 200, JSON.stringify(put.data));
  return pid;
}

async function verifySandbox(repeats = 8) {
  const conv2 = uuid();
  await api("POST", `/api/conversations/${conv2}/send`, { message: userMsg("帮我画图") });
  const c2 = await waitRunDone(conv2, 600_000);
  const tool = c2.messages.find((m) => m.role === "tool");
  assert.ok(tool, "应有工具结果：" + JSON.stringify(c2.messages.map((m) => [m.role, m.text?.slice(0, 200)])));
  assert.ok(!tool.isError, "run_python 出错：" + tool.text);
  assert.match(tool.text, /退出码：0/);
  assert.ok(c2.messages.slice(0, -1).every((m) => !m.files?.length));
  const reply = c2.messages.at(-1);
  assert.equal(reply.role, "assistant");
  assert.deepEqual(reply.files?.map((x) => x.filename), ["chart.svg"], "应交付 chart.svg：" + tool.text);
  const [f] = reply.files;
  const svgKey = f.remoteKey;
  const blob = await fetch(`${BASE}/api/blobs/${svgKey.split("/").map(encodeURIComponent).join("/")}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(blob.status, 200);
  assert.match(await blob.text(), /<svg[\s\S]*selfhost/);
  const sb = (await api("GET", "/api/sandbox-stats?days=1")).data;
  assert.equal(sb.runs, 1);
  assert.equal(sb.coldStarts, 1);
  assert.ok(sb.totalMs > 0);
  log("sandbox ok:", f.filename, `${sb.totalMs} ms（冷启动等待 ${sb.avgColdStartMs} ms）`);

  // 附件处理：扫描页在沙盒里渲染 + OCR；大图片在沙盒里缩小成 JPEG
  // 每次上传给 2 分钟：沙盒卡住时尽快失败，而不是等 fetch 默认的 300 秒
  const attach = async (data, name, type) => {
    const r = await fetch(`${BASE}/api/attachments?filename=${encodeURIComponent(name)}`, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": type }, body: data,
      signal: AbortSignal.timeout(120_000),
    });
    const j = await r.json();
    assert.equal(r.status, 200, JSON.stringify(j));
    return j;
  };
  const scan = await attach(makePDF(["The first page has a normal text layer in it", ""]), "scan.pdf", "application/pdf");
  if (scan.summary !== "PDF · 2 页 · 1 页扫描件已 OCR") {
    console.error("沙盒记录：", JSON.stringify((await api("GET", "/api/sandbox-stats?days=1")).data.recent));
  }
  assert.equal(scan.summary, "PDF · 2 页 · 1 页扫描件已 OCR", JSON.stringify(scan));
  assert.equal(scan.imageKeys?.length, 1);
  const page = await fetch(`${BASE}/api/blobs/${scan.imageKeys[0].split("/").map(encodeURIComponent).join("/")}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const jpeg = new Uint8Array(await page.arrayBuffer());
  assert.ok(jpeg[0] === 0xff && jpeg[1] === 0xd8, "扫描页应渲染成 JPEG");
  const png = makeNoisePNG(1300);
  assert.ok(png.byteLength > 4_000_000);
  const big = await attach(png, "big.png", "image/png");
  assert.equal(big.mimeType, "image/jpeg");
  assert.equal(big.filename, "big.jpg");
  const sb2 = (await api("GET", "/api/sandbox-stats?days=1")).data;
  assert.equal(sb2.recent.filter((r) => r.purpose === "attachment" && r.ok).length, 2, JSON.stringify(sb2.recent));
  log("attachments in sandbox ok:", scan.summary, "| big png →", big.filename);

  // 连续处理附件：本机容器读回约 1 MB 的结果文件时曾经卡死，之后同一个沙盒的所有调用都跟着挂住
  //（x86 上连续 3～8 次出现一次，arm64 上第一张大图就出现）
  const scanPdf = makePDF(["The first page has a normal text layer in it", ""]);
  const loopStart = Date.now();
  for (let i = 0; i < repeats; i++) {
    const a = await attach(scanPdf, `scan-${i}.pdf`, "application/pdf");
    assert.equal(a.summary, "PDF · 2 页 · 1 页扫描件已 OCR", `第 ${i + 1} 次 PDF：${JSON.stringify(a)}`);
    const b = await attach(png, `big-${i}.png`, "image/png");
    assert.equal(b.mimeType, "image/jpeg", `第 ${i + 1} 次大图：${JSON.stringify(b)}`);
  }
  log("repeated attachments ok:", `${repeats} × (PDF + 大图) ${Date.now() - loopStart} ms`);

  // 导出 PDF：容器里的 Chromium 打开网页端的排版页（镜像里的 /opt/print-web），A4 分页，图片附件、公式、Mermaid 都排进去
  const putFile = async (path, body) => {
    const r = await fetch(`${BASE}/api/notes/blob?path=${encodeURIComponent(path)}`, { method: "PUT", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "image/png" }, body });
    assert.equal(r.status, 200, await r.text());
  };
  await putFile("附件/图.png", makeNoisePNG(40));
  const md = "# 导出测试\n\n" + Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 段：私有化部署导出 PDF。`).join("\n\n")
    + "\n\n![[图.png]]\n\n| a | b |\n| - | - |\n| 1 | =A2*2 |\n\n$$E=mc^2$$\n\n```mermaid\ngraph LR\n  A-->B\n```\n";
  const note = (await api("PUT", "/api/notes/file", { path: "测试/导出.md", baseRev: 0, content: md })).data.note;
  const t0 = Date.now();
  // 后台任务：提交马上返回，查到完成后下载；内容没变时再导出直接给同一份
  const submitted = (await api("POST", "/api/notes/pdf-export", { id: note.id })).data.job;
  assert.ok(["pending", "running"].includes(submitted.status), JSON.stringify(submitted));
  let job = submitted;
  while (job.status === "pending" || job.status === "running") {
    assert.ok(Date.now() - t0 < 240_000, "导出 PDF 超时");
    await new Promise((r) => setTimeout(r, 1000));
    job = (await api("GET", `/api/notes/pdf-export?id=${note.id}`)).data.job;
  }
  assert.equal(job.status, "done", JSON.stringify(job));
  assert.equal(job.stale, false);
  const again = (await api("POST", "/api/notes/pdf-export", { id: note.id })).data.job;
  assert.equal(again.id, job.id, "内容没变应复用");
  const pdf = await fetch(`${BASE}/api/notes/pdf-export/${job.id}/file`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const bytes = new Uint8Array(await pdf.arrayBuffer());
  assert.equal(pdf.status, 200, new TextDecoder().decode(bytes.slice(0, 500)));
  assert.equal(pdf.headers.get("content-type"), "application/pdf");
  assert.match(pdf.headers.get("content-disposition") ?? "", /filename\*=UTF-8''%E5%AF%BC%E5%87%BA%E6%B5%8B%E8%AF%95\.pdf/);
  const raw = new TextDecoder("latin1").decode(bytes);
  assert.ok(raw.startsWith("%PDF"), "应是 PDF");
  const pages = (raw.match(/\/Type\s*\/Page[^s]/g) ?? []).length;
  assert.ok(pages >= 2, `应有至少 2 页，实际 ${pages}`);
  assert.match(raw, /\/MediaBox\s*\[\s*0 0 59[45](\.\d+)? 84[12]/, "A4");
  assert.match(raw, /\/Subtype\s*\/Image/, "图片附件应排进去");
  log("note pdf ok:", `${pages} 页，${bytes.byteLength} 字节，${Date.now() - t0} ms`);
  return svgKey;
}

// Reuse the same model, public APIs and output checks with the native server.
export async function verifyNodeSandbox(socket) {
  assert.ok(socket);
  const dir = mkdtempSync(join(tmpdir(),"ardelva-native-sandbox-"));
  const envFile = join(dir,"ardelva.env");
  writeFileSync(envFile, [
    "MASTER_KEY="+Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"),
    "PUBLIC_URL="+BASE,"AUTH_TOKENS="+JSON.stringify({[TOKEN]:"owner"}),
    "DEFAULT_SEARCH_MCP=off","ALLOW_PRIVATE_HOSTS=127.0.0.1"
  ].join("\n"));
  await new Promise(resolve=>llm.listen(LLM_PORT,"127.0.0.1",resolve));
  const proc=spawn(process.execPath,["dist/vps/server.mjs"],{
    env:{...process.env,PORT:String(PORT),HOST:"127.0.0.1",DATA_DIR:dir,ENV_FILE:envFile,SANDBOX_SOCKET:socket},
    stdio:["ignore","pipe","pipe"]
  });
  const stopped=new Promise(resolve=>proc.once("exit",resolve));
  let output="";
  for(const stream of [proc.stdout,proc.stderr]) stream.on("data",data=>{output=(output+data).slice(-2000);});
  try {
    await waitUp({output:()=>output});
    await configureModel();
    await verifySandbox(1);
  } finally {
    proc.kill("SIGTERM");
    await stopped;
    llm.close();
    rmSync(dir,{recursive:true,force:true});
  }
}

// MARK: 测试

async function main() {
  await new Promise((r) => llm.listen(LLM_PORT, "127.0.0.1", r));
  const dataDir = mkdtempSync(join(tmpdir(), "ardelva-selfhost-"));
  writeFileSync(join(dataDir, "ardelva.env"),
    `MASTER_KEY=${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}\n` +
    `PUBLIC_URL=https://agent.example.test\nAUTH_TOKENS={"${TOKEN}":"owner"}\nDEFAULT_SEARCH_MCP=off\nALLOW_PRIVATE_HOSTS=127.0.0.1\nDEFAULT_ORG=示例公司\nORG_SINGLE=on\n`);
  const sessionsBefore = new Set(docker(["ps", "-a", "--filter", "label=dev.workerd.session", "--format", "{{.Label \"dev.workerd.session\"}}"]).stdout.split("\n"));
  let s = startServer(dataDir);
  try {
    await waitUp(s);
    log("server up");

    // 登录、调试接口
    assert.equal((await api("GET", "/api/me")).data.userId, "owner");
    assert.equal((await fetch(BASE + "/api/me")).status, 401);
    for (const p of ["/cdn-cgi/local/explorer/api/r2/buckets", "/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces"]) {
      assert.equal((await fetch(BASE + p)).status, 404, `${p} 不能对外`);
    }
    assert.equal((await fetch(BASE + "/api/health", { headers: { "MF-Route-Override": "test" } })).status, 404);
    // 网页
    assert.match(await (await fetch(BASE + "/")).text(), /<div id="root">/);
    assert.equal((await api("GET", "/api/links")).data.publicAllowed, false);
    log("auth + web + debug endpoints blocked ok");

    // 对外地址验证：/api/health?probe 给出本机的 proof；PUBLIC_URL 的 .test 域名访问不到，自检和启动日志都应如实说「访问不到」
    const probe = await (await fetch(BASE + "/api/health?probe=selfhost-e2e-probe-0123")).json();
    assert.match(probe.proof, /^[0-9a-f]{32}$/);
    assert.equal((await (await fetch(BASE + "/api/health?probe=short")).json()).proof, undefined);
    assert.equal((await fetch(BASE + "/api/origin-check")).status, 401);
    const oc = (await api("POST", "/api/origin-check")).data;
    assert.equal(oc.configured, "https://agent.example.test");
    assert.equal(oc.result, "unreachable", JSON.stringify(oc));
    for (let i = 0; i < 30 && !/对外地址 \S+ /.test(s.output()); i++) await wait(1000);
    assert.match(s.output(), /从这台机器访问不到对外地址 https:\/\/agent\.example\.test/);
    log("origin check ok");

    // 默认组织：第一个登录的人自动加入并成为所有者；设了 DEFAULT_ORG 时不能另建组织
    const mine = (await api("GET", "/api/orgs")).data;
    assert.equal(mine.orgs.length, 1, JSON.stringify(mine));
    assert.equal(mine.orgs[0].name, "示例公司");
    assert.equal(mine.orgs[0].role, "owner");
    assert.equal(mine.canCreate, false);
    const orgId = mine.orgs[0].id;
    const g = await api("POST", `/api/o/${orgId}/groups`, { name: "销售部" });
    assert.equal(g.status, 200, JSON.stringify(g.data));
    // 默认组织默认只能用组织配置的模型（个人模型被隐藏）；下面要用自己的模拟模型，先放开
    assert.equal((await api("GET", "/api/config")).data.org?.restricted, true, "默认组织默认只用组织配置");
    assert.equal((await api("PUT", `/api/o/${orgId}/policies`, { membersOwnProviders: "on" })).status, 200);
    log("default org ok:", orgId);
    const spaces = "/api/o/" + orgId + "/spaces";
    assert.equal(mine.single,true);
    assert.equal((await api("GET",spaces)).data.spaces.filter(s=>s.category==="common").length,1);
    assert.equal((await api("GET","/api/o/"+orgId+"/dashboard")).status,200);
    const savedSpace = (await api("POST", spaces, { name: "交付" })).data;
    const room = spaces + "/" + savedSpace.id;
    const attachment = btoa("team file on local disk");
    const stored = await api("POST", room + "/create", { kind: "file", title: "交付记录", bytes: attachment });
    assert.equal(stored.status, 200);
    const readFile = async () => (await api("GET", room + "/file/" + stored.data.id)).data.bytes;
    assert.equal(await readFile(), attachment);
    const table = (await api("POST", room + "/create", { title: "进度", kind: "table", fields: ["进度"] })).data;
    assert.equal((await api("POST", room + "/addRow/" + table.id, {})).status, 200);
    const getTable = async () => (await api("GET", room + "/item/" + table.id)).data.sheet;
    const { fields, rows } = await getTable();
    const cell = { row: rows[0].id, field: fields[0].id };
    assert.equal((await api("POST", room + "/cell/" + table.id, { ...cell, value: "待提交", version: 0 })).status, 200);
    const version = (await getTable()).rows[0].versions[cell.field];
    const change = (await api("POST", room + "/review/" + table.id, { ...cell, version, rev: 1, action: "change", text: "请补充验收单" })).data;
    assert.ok(change.id);
    const child = (await api("POST",spaces,{name:"验收"})).data;
    assert.equal((await api("POST", spaces+"/"+child.id+"/parent",{parent:savedSpace.id,version:1,inherit:true})).status,200);
    assert.equal((await api("POST", room + "/cell/" + table.id, { ...cell, value: "完成", version })).status, 200);
    const personal = (await api("PUT", "/api/notes/file", { path: "policy.md", content: "成员资料", baseRev: 0 })).data.note;
    const ref = { kind: "note", source: personal.id };
    const { revision } = (await api("POST", "/api/links/preview", ref)).data;
    const password = "test-password";
    const issued = (await api("POST", "/api/links", { ...ref, revision, mode: "fixed", org: orgId, password })).data;
    const key = new URL(issued.url).hash.slice(1);
    assert.equal((await api("POST", "/api/links/read", { key })).status, 423);

    // 系统日历（CalDAV）：添加设备拿到的地址用 PUBLIC_URL，经启动器转到 Durable Object；写进来的日程网页能读到
    const davSetup = await api("POST", "/api/calendar/devices", { name: "测试 iPhone" });
    assert.equal(davSetup.status, 200, JSON.stringify(davSetup.data));
    const davURL = new URL(davSetup.data.url);
    assert.equal(davURL.origin, "https://agent.example.test", "CalDAV 地址用 PUBLIC_URL");
    const davUser = davURL.pathname.split("/")[3];
    const davAuth = "Basic " + Buffer.from(davUser + ":" + davSetup.data.password).toString("base64");
    const dav = (path, init = {}) => fetch(BASE + path, { redirect: "manual", ...init, headers: { authorization: davAuth, ...init.headers } });
    const known = await dav("/.well-known/caldav", { method: "PROPFIND" });
    assert.equal(known.status, 301);
    assert.equal(known.headers.get("location"), davURL.pathname);
    assert.equal((await dav(davURL.pathname, { method: "PROPFIND", headers: { depth: "1" } })).status, 207);
    const davUID = uuid();
    const davItem = davURL.pathname + "ardelva/" + davUID + ".ics";
    const davICS = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Apple Inc.//iOS 18.0//EN", "BEGIN:VEVENT", "UID:" + davUID, "DTSTAMP:20261220T010000Z",
      "DTSTART;TZID=Asia/Shanghai:20270115T150000", "DTEND;TZID=Asia/Shanghai:20270115T160000", "SUMMARY:私有化日程",
      "BEGIN:VALARM", "TRIGGER:-PT15M", "ACTION:DISPLAY", "DESCRIPTION:Reminder", "END:VALARM", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
    const davPut = await dav(davItem, { method: "PUT", headers: { "if-none-match": "*", "content-type": "text/calendar" }, body: davICS });
    assert.equal(davPut.status, 201, await davPut.text());
    const calQuery = `?from=${Date.UTC(2027, 0, 14)}&to=${Date.UTC(2027, 0, 17)}&tz=Asia%2FShanghai`;
    const calEvents = async () => (await api("GET", "/api/calendar/events" + calQuery)).data.events ?? [];
    assert.ok((await calEvents()).some((e) => e.title === "私有化日程" && e.uid === davUID), "网页日历读到系统日历写的日程");
    assert.equal((await fetch(BASE + davURL.pathname, { method: "PROPFIND", headers: { authorization: "Basic " + Buffer.from(davUser + ":wrong").toString("base64") } })).status, 401);
    log("caldav ok");

    const pid = await configureModel();

    // WebSocket（经过启动器的转发）
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/ws?token=${TOKEN}`);
    const events = [];
    ws.onmessage = (e) => events.push(JSON.parse(e.data));
    await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; });
    ws.send(JSON.stringify({ type: "hello", lastSeq: 0 }));

    // 普通对话
    const conv1 = uuid();
    await api("POST", `/api/conversations/${conv1}/send`, { message: userMsg("你好") });
    const c1 = await waitRunDone(conv1, 30_000);
    assert.match(c1.messages.at(-1).text, /私有化/);
    for (let i = 0; i < 20 && !events.some((e) => e.type === "delta"); i++) await new Promise((r) => setTimeout(r, 250));
    assert.ok(events.some((e) => e.type === "hello_ack"), "WebSocket 握手");
    assert.ok(events.some((e) => e.type === "delta" && e.convId === conv1), "WebSocket 收到流式输出");
    ws.close();
    log("chat + websocket ok");

    // 邮件：连上本机的模拟 IMAP，检查后生成待办和详情笔记
    const box = { users: { "me@example.com": "secret" }, messages: [
      { uid: 1, date: Date.now(), raw: makeMail({ from: "王经理 <wang@client.example>", subject: "询价", body: "请给 50 套设备报价，谢谢。", messageId: "<q1@client.example>" }) },
      { uid: 2, date: Date.now(), raw: makeMail({ from: "news@shop.example", subject: "本周特惠", body: "全场五折", messageId: "<n1@shop.example>", headers: "List-Unsubscribe: <mailto:u@shop.example>" }) },
    ] };
    const imap = await startContainerImap(box);
    try {
      const bad = await api("POST", "/api/mail/accounts", { host: "127.0.0.1", port: imap.port, username: "me@example.com", password: "wrong" });
      assert.equal(bad.status, 400, JSON.stringify(bad.data));
      const add = await api("POST", "/api/mail/accounts", { host: "127.0.0.1", port: imap.port, username: "me@example.com", password: "secret" });
      assert.equal(add.status, 200, JSON.stringify(add.data));
      const chk = await api("POST", "/api/mail/check");
      assert.equal(chk.status, 200, JSON.stringify(chk.data));
      const todo = await api("GET", `/api/notes/file?path=${encodeURIComponent("邮件/邮件待办.md")}`);
      assert.equal(todo.status, 200, JSON.stringify((await api("GET", "/api/mail")).data));
      assert.match(todo.data.content, /- \[ \] 回复王经理：50 套报价 \[\[邮件\/.+\|详情\]\] 📅 \d{4}-\d{2}-\d{2}/);
      assert.doesNotMatch(todo.data.content, /特惠/);
      const setup = (await api("GET", "/api/mail")).data;
      assert.equal(setup.accounts.length, 1);
      assert.equal(setup.accounts[0].error, null);
      log("mail ok:", setup.log.map((l) => `${l.subject}→${l.verdict}`).join("，"));
    } finally { await imap.close(); }

    const svgKey = withSandbox ? await verifySandbox() : null;

    // 无沙盒时在同一份临时数据上双向切换启动器，验证 SQLite、R2 和密钥解密。
    const image = makeNoisePNG(40);
    const auth = { authorization: `Bearer ${TOKEN}` };
    const uploaded = await fetch(`${BASE}/api/notes/blob?path=restart.png`, {
      method: "PUT", headers: { ...auth, "content-type": "image/png" }, body: image,
    });
    assert.equal(uploaded.status, 200);
    const noteId = (await uploaded.json()).note.id;
    let previous = conv1;
    for (const runtime of withSandbox ? ["wrangler"] : ["wrangler", "miniflare"]) {
      await stopServer(s);
      s = startServer(dataDir, runtime);
      await waitUp(s);
      const again = (await api("GET", `/api/conversations/${previous}`)).data;
      assert.match(again.messages.at(-1).text, /私有化/, "重启后对话仍在");
      assert.equal((await api("GET", "/api/config")).data.config.providers[0].name, "Mock", "重启后配置仍在");
      const keys = (await api("GET", "/api/config")).data.secretKeys;
      assert.ok(keys.includes(`provider.${pid}`) && keys.some((k) => k.startsWith("mail.")), "重启后密钥仍在：" + JSON.stringify(keys));
      if (svgKey) {
        const blob = await fetch(`${BASE}/api/blobs/${svgKey.split("/").map(encodeURIComponent).join("/")}`, { headers: { authorization: `Bearer ${TOKEN}` } });
        assert.equal(blob.status, 200, "重启后文件仍在");
      }
      const orgAgain = (await api("GET", "/api/orgs")).data.orgs;
      assert.equal(orgAgain[0]?.id, orgId, "重启后组织仍在");
      assert.ok((await api("GET", `/api/o/${orgId}/groups`)).data.some((x) => x.name === "销售部"), "重启后分组仍在");
      const file = await fetch(`${BASE}/api/notes/raw?id=${noteId}`, { headers: auth });
      assert.equal(file.status, 200);
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), Buffer.from(image));
      previous = uuid();
      const sent = await api("POST", `/api/conversations/${previous}/send`, { message: userMsg("重启后测试") });
      assert.equal(sent.status, 200);
      assert.match((await waitRunDone(previous, 30_000)).messages.at(-1).text, /私有化/);
      assert.equal((await getTable()).rows[0].cells[cell.field], "完成");
      const logEvents = (await api("POST",room+"/activity/"+table.id,cell)).data.events;
      assert.ok(logEvents.some(e=>e.id===change.id && e.stale && e.body==="请补充验收单"));
      assert.equal((await api("GET",spaces+"/"+child.id)).data.parent,savedSpace.id);
      const opened = await api("POST", "/api/links/read", { key, password });
      assert.equal(opened.data.content.blocks[0].text, "成员资料");
      assert.equal(await readFile(), attachment);
      const davAgain = await dav(davItem);
      assert.equal(davAgain.status, 200, "重启后设备密码和日程仍在");
      assert.match(await davAgain.text(), /SUMMARY:私有化日程[\s\S]*TRIGGER:-PT15M/);
      log("restart persistence ok", runtime);
    }
    if (withSandbox) {
      // 停服务器时要连带删掉它启动的沙盒容器（Miniflare 按 dev.workerd.session 标记删）
      await stopServer(s);
      const left = docker(["ps", "-a", "--filter", "label=dev.workerd.session", "--format", "{{.Label \"dev.workerd.session\"}}"]).stdout.split("\n").filter((x) => x && !sessionsBefore.has(x));
      assert.deepEqual(left, [], "停止后不能留下沙盒容器");
      log("sandbox containers removed on stop");
    }
    log("ALL PASSED");
  } catch (e) {
    console.error(s.output().slice(-4000));
    throw e;
  } finally {
    await stopServer(s);
    llm.close();
    // 容器里以 root 写的文件，用同一个镜像删掉
    docker(["run", "--rm", "-v", `${dataDir}:/data`, "--entrypoint", "sh", IMAGE, "-c", "rm -rf /data/* /data/.[!.]*"]);
    rmSync(dataDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
