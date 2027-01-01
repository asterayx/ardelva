// Exercise the built self-host HTTP entry point in an isolated, temporary data directory.
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { startDevServer } from "./embed/host.mjs";

export async function teamHost(port, token, users, analytics = false, {single = true, managed = false, curated = false} = {}) {
  const vps = process.env.TEAM_HOST === "vps";
  if (!vps && process.env.TEAM_HOST !== "selfhost") return startDevServer(port, token, users);
  // Keep the production build and Vite fixtures independent when both suites run.
  port += 1000;
  const data = mkdtempSync(join(tmpdir(), "ardelva-team-"));
  const base = "http://127.0.0.1:" + port;
  writeFileSync(
    join(data, "ardelva.env"),
    "MASTER_KEY=" +
      Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64") +
      "\nPUBLIC_URL=" + (analytics ? base : "https://agent.example.test") + "\nAUTH_TOKENS=" +
      JSON.stringify({ ...users, [token]: "tester" }) +
      "\nDEFAULT_SEARCH_MCP=off\n" +
      (curated ? "SERVER_DEFAULT_ADMINS=tester\n" : "") +
      // The VPS defaults allow only "owner", but this fixture provisions "tester".
      (vps || analytics ? "ORG_CREATE=allowlist\nORG_CREATORS=tester\n" : "") +
      (analytics ? `ANALYTICAL_TABLES=on\nORG_SINGLE=${single?"on":"off"}\nORG_SERVICE_MODE=${managed?"managed":"separate"}\nALLOW_PRIVATE_HOSTS=127.0.0.1\n` : ""),
  );
  const proc = spawn(process.execPath, [fileURLToPath(new URL(vps ? "../dist/vps/server.mjs" : "../selfhost/server.mjs", import.meta.url))], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      INTERNAL_PORT: String(port + 100),
      DATA_DIR: data,
      ENV_FILE: join(data, "ardelva.env"),
      SELFHOST_RUNTIME: "miniflare",
    },
  });
  let logs = "",
    received = 0,
    sent = 0,
    peak = 0,
    cpu = 0;
  for (const stream of [proc.stdout, proc.stderr])
    stream.on("data", (chunk) => (logs = (logs + chunk).slice(-2000)));
  const sample = () => {
    if (process.platform !== "linux") return;
    const rows = execFileSync("ps", ["-eo", "pid=,ppid=,rss=,times=,comm="], { encoding: "utf8" })
      .trim()
      .split("\n")
      .map((line) => line.trim().split(/\s+/));
    const pids = new Set([String(proc.pid)]);
    for (let count = 0; count < pids.size; ) {
      count = pids.size;
      for (const [pid, ppid] of rows) if (pids.has(ppid)) pids.add(pid);
    }
    let kb = 0,
      seconds = 0;
    for (const [pid, , rss, time, command] of rows)
      if (vps ? pid === String(proc.pid) : pids.has(pid) && command === "workerd") {
        kb += Number(rss);
        seconds += Number(time);
      }
    peak = Math.max(peak, kb);
    cpu = Math.max(cpu, seconds);
  };
  const timer = setInterval(sample, 2000);
  const stop = async () => {
    clearInterval(timer);
    sample();
    if (process.platform === "linux")
      console.log({
        peakSampledWorkerMiB: Math.round(peak / 1024),
        workerCPUSeconds: cpu,
        dataKiB: parseInt(execFileSync("du", ["-sk", data], { encoding: "utf8" })),
        sent,
        received,
      });
    if (proc.exitCode === null && proc.signalCode === null) {
      const ended = new Promise((resolve) => proc.once("exit", resolve));
      proc.kill("SIGTERM");
      await ended;
    }
    rmSync(data, { recursive: true, force: true, maxRetries: 3 });
  };
  const api = async (method, path, body) => {
    const res = await fetch(base + "/api" + path, {
      method,
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(path + " " + res.status + " " + (await res.text()));
    return res.json();
  };
  for (let i = 0; i < 90; i++) {
    await sleep(500);
    if (proc.exitCode !== null) break;
    try {
      if ((await fetch(base + "/api/health")).ok)
        return {
          base,
          data,
          state: join(data, vps ? "node-v1" : "state"),
          api,
          token,
          stop,
          track: (body, result) => {
            sent += Buffer.byteLength(JSON.stringify(body) ?? "");
            received += Buffer.byteLength(result);
          },
        };
    } catch {}
  }
  await stop();
  throw new Error("Local server did not start. " + logs);
}
