// Isolated app-only Compose projects. The sandbox service has no access to
// snapshots and is deliberately not required by this test.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { once } from "node:events";
import { chmodSync, closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { retailAcceptance } from "../../../selfhost/analytics/acceptance.mjs";
import { retailBrowser } from "../../../test/analytics-retail-browser.mjs";
import { launchBrowser } from "../../../test/embed/host.mjs";

const image = process.env.ARDELVA_IMAGE;
assert(image?.startsWith("ardelva-vps:"));
const socket = createServer().listen(0, "127.0.0.1");
await once(socket, "listening");
const port = socket.address().port;
socket.close();
const base = "http://127.0.0.1:" + port;
const cwd = mkdtempSync(join(tmpdir(), "vps-analytics-"));
const project = "analytics-" + randomBytes(8).toString("hex");
const token = randomBytes(32).toString("hex");
const env = { ...process.env, COMPOSE_PROJECT_NAME: project, ARDELVA_PORT: String(port),
  ARDELVA_TOOLS_IMAGE: image.replace("ardelva-vps:", "ardelva-tools:") };
delete env.COMPOSE_FILE;
const run = (cmd, args, stdin = "ignore") => execFileSync(cmd, args, {
  cwd, env, encoding: "utf8", stdio: [stdin, "pipe", "inherit"], timeout: 900000,
}).trim();
const compose = (...args) => run("docker", ["compose", ...args]);
const inside = (...args) => compose("exec", "-T", "app", ...args);
const start = () => compose("up", "-d", "--no-deps", "--pull", "never", "app");
async function ready() {
  for (let i = 0; i < 90; ++i) {
    try {
      const r = await fetch(base + "/api/health", { signal: AbortSignal.timeout(2000) });
      if ((await r.json()).origin === base) return;
    } catch {}
    await sleep(500);
  }
  throw Error("VPS app did not become ready");
}
const api = async (path, body) => {
  const r = await fetch(base + "/api" + path, {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(r.status, 200, path + " " + (r.ok ? "" : await r.text()));
  return r.json();
};
try {
  for (const file of ["compose.yaml", "backup.sh"])
    copyFileSync(new URL("../" + file, import.meta.url), join(cwd, file));
  // The package backup script uses compose start after stopping the app.
  // Omit the tools dependency only in this isolated app-only project.
  writeFileSync(join(cwd, "compose.override.yaml"), "services:\n  app:\n    depends_on: !reset {}\n");
  mkdirSync(join(cwd, "private"), { mode: 0o700 });
  const config = join(cwd, "private/ardelva.env");
  writeFileSync(config, [
    "PUBLIC_URL=" + base, "MASTER_KEY=" + randomBytes(32).toString("base64"),
    "AUTH_TOKENS=" + JSON.stringify({ [token]: "owner" }), "ANALYTICAL_TABLES=on",
  ].join("\n"));
  chmodSync(config, 0o444);
  start();
  await ready();
  assert.notEqual(inside("id", "-u"), "0");
  console.log("VPS image", (await (await fetch(base + "/version.json")).json()).hash,
    inside("python3", "-c", "import sqlite3; print(sqlite3.sqlite_version)"));
  const { org } = await api("/orgs", { name: "Analytics" });
  const { id: space } = await api("/o/" + org.id + "/spaces", { name: "Sales" });
  const post = (op, body) => api("/o/" + org.id + "/spaces/" + space + "/" + op, body);
  // Keep the event loop available while importing. Idle HTTP connections
  // must be allowed to expire before publishing the new revision.
  const stage = async (file, ...args) => {
    const { stdout, stderr } = await promisify(execFile)("docker", [
      "compose", "exec", "-T", "app", "python3", "-B", "/app/analytics/" + file, "/data/node-v1", org.id, space, ...args,
    ], { cwd, env, timeout: 900000 });
    console.log(stderr.trim());
    return stdout.trim();
  };
  const revision = await stage("synthetic.py", "1200000");
  const { id } = await post("create", { kind: "table", title: "Synthetic", revision });
  let retail;
  const check = async () => {
    const page = await post("page/" + id, { offset: 1199950 });
    assert.equal(page.total, 1200000);
    assert.equal(page.rows.at(-1).id, "1200000");
    const result = await post("analytics/" + id, { kind: "aggregate", metrics: [
      { fn: "count", id: "n" }, { fn: "sum", id: "sales", columnId: "amount" },
    ] });
    assert.equal(result.revision, revision);
    assert.deepEqual(result.rows, [{ n: "1200000", sales: "5879400000.00" }]);
    console.log("Verified", result.rows, "database ms", result.executionMs);
    if (retail) {
      const actual = await post("analytics/" + retail, { kind: "aggregate", metrics: [
        { fn: "count", id: "n" }, { fn: "sum", id: "sales", columnId: "revenue" },
      ] });
      assert.deepEqual(actual.rows, [{ n: "1067371", sales: "19287250.5680" }]);
      console.log("Verified restored retail", actual.rows);
    }
  };
  await check();
  if (process.env.ANALYTICS_BROWSER) {
    const browser = await launchBrowser();
    try {
      const tab = await browser.newPage({ locale: "zh-CN" });
      const url = base + "/spaces?" + new URLSearchParams({ org: org.id, space, item: id });
      await tab.goto(url);
      await tab.getByPlaceholder("访问令牌").fill(token);
      await tab.getByRole("button", { name: "进入", exact: true }).click();
      await tab.locator(".team-scope,.network-grid").first().waitFor();
      await tab.goto(url);
      const grid = tab.locator(".network-grid");
      const first = grid.locator("tbody td").first();
      await first.filter({ hasText: /^1$/ }).waitFor();
      await grid.getByRole("button", { name: "下一页", exact: true }).click();
      await first.filter({ hasText: /^51$/ }).waitFor();
      const jump = grid.getByLabel("跳至页码");
      await jump.fill("24000");
      await jump.press("Enter");
      await first.filter({ hasText: /^1199951$/ }).waitFor();
      assert.equal(await grid.locator("tbody tr").last().locator("td").first().innerText(), "1200000");
      console.log("Chromium verified pages 1, 2, 24000");
    } finally { await browser.close(); }
  }
  if (process.env.RETAIL_ZIP) {
    assert(process.env.RETAIL_REFERENCE);
    const fd = openSync(process.env.RETAIL_ZIP, "r");
    try {
      run("docker", ["compose","exec","-T","app","sh","-c","cat > /tmp/uci.zip"], fd);
    } finally { closeSync(fd); }
    retail = await retailAcceptance({ post, stage: () => stage("retail.py", "/tmp/uci.zip") });
    if (process.env.ANALYTICS_BROWSER) await retailBrowser({ base, token }, org.id, space, retail);
  }
  run("bash", ["backup.sh", join(cwd, "saved.tar.gz")]);
  await ready();
  await check();
  compose("stop", "app");
  env.COMPOSE_PROJECT_NAME = project + "-restore";
  run("bash", ["-eo", "pipefail", "-c", "tar -xzOf saved.tar.gz state.tar | docker compose run --rm -T --no-deps --pull never --entrypoint sh app /app/restore-volume.sh"]);
  start();
  await ready();
  await check();
  console.log("Fresh volume restore passed");
} catch (error) {
  console.error(compose("logs", "--tail", "20", "app"));
  throw error;
} finally {
  for (const name of new Set([env.COMPOSE_PROJECT_NAME, project])) {
    env.COMPOSE_PROJECT_NAME = name;
    compose("down", "-v", "--timeout", "10");
  }
  rmSync(cwd, { recursive: true, force: true });
}
