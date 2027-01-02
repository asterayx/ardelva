// From server/ after npm run vps:build (Node 24). Allow >= 2 GiB in TMPDIR.
// Synthetic fixtures only. Calls the packaged HTTP server with 200 distinct
// accounts and a loopback mock for embeddings, reranking and completion.
// No installed volumes, external inference or deployment credentials.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
const dir = mkdtempSync(join(tmpdir(), "vps-http-"));
const key = () => randomBytes(32).toString("hex");
const listen = async (s) => {
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  return s.address().port;
};
const counters = {};
let seed = 0,
  inject = false,
  db,
  proc,
  writes = 0;
const ai = createServer(async (req, res) => {
  let str = "";
  for await (const chunk of req) str += chunk;
  const v = JSON.parse(str),
    p = req.url;
  counters[p] = (counters[p] ?? 0) + 1;
  let result;
  if (p.endsWith("embeddings")) {
    const input = Array.isArray(v.input) ? v.input : [v.input];
    result = {
      data: input.map((s, index) => {
        const embedding = new Array(1024).fill(0);
        embedding[0] = 1;
        embedding[1] = ++seed / 1000;
        return { embedding, index };
      }),
    };
    // Simulate a committed 32-row index batch without changing relevance.
    if (inject && seed % 4 === 0) {
      db.exec("UPDATE team_passages SET vector=vector WHERE rowid BETWEEN 201 AND 232");
      writes++;
    }
  } else if (p.endsWith("rerank")) {
    result = { results: v.documents.map((_, index) => ({ index, relevance_score: 1 - index * 0.01 })) };
  } else if (v.stream) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      'data: {"choices":[{"delta":{"role":"assistant","content":"OK"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
    return;
  } else result = { choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] };
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(result));
});
const probe = createServer(),
  port = await listen(probe);
probe.close();
const url = "http://127.0.0.1:" + port,
  baseURL = "http://127.0.0.1:" + (await listen(ai)) + "/v1";
const token = key(),
  tokens = [token, ...Array.from({ length: 199 }, key)];
const defaults = {
  chat: { baseURL, model: "mock-chat" },
  embedding: { baseURL, model: "mock-embed", dimensions: 1024 },
  rerank: { baseURL, model: "mock-rerank" },
};
writeFileSync(
  join(dir, "ardelva.env"),
  [
    "MASTER_KEY=" + randomBytes(32).toString("base64"),
    "AUTH_TOKENS=" + JSON.stringify(Object.fromEntries(tokens.map((k, i) => [k, i ? "member" + i : "owner"]))),
    "PUBLIC_URL=" + url,
    "ALLOW_PRIVATE_HOSTS=127.0.0.1",
    "SERVER_DEFAULT_ADMINS=owner",
    "ORG_CREATORS=owner",
    "ORG_CREATE=allowlist",
    "ORG_SERVICE_MODE=separate",
    "SERVER_DEFAULTS=" + JSON.stringify(defaults),
    "SERVER_EMBEDDING_API_KEY=" + key(),
    "SERVER_CHAT_API_KEY=" + key(),
    "SERVER_RERANK_API_KEY=" + key(),
  ].join("\n"),
);
async function start() {
  proc = spawn(process.execPath, ["dist/vps/server.mjs"], {
    env: {
      PATH: process.env.PATH,
      HOST: "127.0.0.1",
      PORT: port,
      DATA_DIR: dir,
      ENV_FILE: join(dir, "ardelva.env"),
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  for (let i = 0; i < 150; i++) {
    if (
      await fetch(url + "/api/health").then(
        (r) => r.ok,
        () => false,
      )
    )
      return;
    await wait(100);
  }
  throw Error("startup");
}
async function stop() {
  if (proc?.exitCode === null && proc.signalCode === null) {
    proc.kill();
    await once(proc, "exit");
  }
}
const api = async (path, body, actor = token) => {
  const r = await fetch(url + "/api/" + path, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", authorization: "Bearer " + actor },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45000),
  });
  const v = await r.json();
  if (!r.ok) throw Error(r.status + " " + String(v.error ?? v.message).slice(0, 65));
  return v;
};
try {
  await start();
  const { org } = await api("orgs", { knowledge: true });
  const path = "o/" + org.id + "/spaces";
  const room = (await api(path)).spaces[0].id;
  for (let i = 1; i < tokens.length; i += 10) {
    await Promise.all(tokens.slice(i, i + 10).map((t) => api("orgs/community", {}, t)));
  }
  console.log("join completed");
  const ask = (i, j) =>
    api(
      path + "/" + room + "/knowledge/" + room,
      { text: "Explain synthetic records " + i, scope: "current", rooms: [] },
      tokens[j],
    );
  await wait(1500);
  await stop();
  const root = join(dir, "node-v1"),
    catalog = new DatabaseSync(join(root, "catalog.db"));
  const file = join(
    root,
    catalog.prepare("SELECT id FROM objects WHERE kind='ORG' AND name=?").get(org.id).id + ".db",
  );
  catalog.close();
  db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=5000");
  const sig = db.prepare("SELECT signature FROM team_index_state").get().signature;

  if (!sig) throw Error("missing signature");
  const n = 142778;
  db.exec("BEGIN");
  const note = db.prepare(
    "INSERT INTO space_items(space,id,title,kind,rev,author,modified,deleted,extra) VALUES(?,?,?,'note',1,'owner',1,0,'{}')",
  );
  const add = db.prepare(
    "INSERT INTO team_passages(id,rev,part,text,dense,signature,vector) VALUES(?,1,?,'synthetic records test',1,?,?)",
  );
  const vector = new Float32Array(1024),
    nDocs = Math.min(11443, n);
  for (let i = 0; i < n; i++) {
    const id = "d" + (i % nDocs).toString().padStart(24, "0");
    if (i < nDocs) note.run(room, id, "synthetic records " + i);
    vector[0] = ((i * 7907) % n) / n;
    vector[1] = ((i * 3527) % n) / n;
    add.run(id, Math.floor(i / nDocs), sig, vector);
  }
  // All synthetic bodies use the same three terms. Prime the contentless
  // postings to avoid measuring an unrelated migration on every request.
  db.exec(`INSERT INTO team_passages_fts(rowid,tokens) SELECT rowid,'wsynthetic wrecords wtest' FROM team_passages WHERE id LIKE 'd0%';
DELETE FROM team_passages_fts_pending WHERE id IN (SELECT rowid FROM team_passages WHERE id LIKE 'd0%');
DELETE FROM team_text_missing WHERE id LIKE 'd0%';
DELETE FROM team_index_jobs WHERE id LIKE 'd0%'; COMMIT; PRAGMA wal_checkpoint(TRUNCATE)`);
  await start();
  await wait(800);
  for (let i = 0; i < tokens.length; i += 10)
    await Promise.all(tokens.slice(i, i + 10).map((t) => api("me", undefined, t)));
  console.log("warmed 200 accounts");
  for (const count of [1, 10, 50, 100, 200, 40, 1]) {
    inject = count === 40;
    const errors = {},
      times = [],
      t = performance.now();
    let partial = 0,
      semantic = 0,
      rerank = 0,
      ok = 0,
      slow = 0,
      probes = 0;
    const pending = new Set();
    let unhealthy = 0;
    async function checkHealth() {
      const then = performance.now();
      try {
        const r = await fetch(url + "/api/health", { signal: AbortSignal.timeout(15000) });
        if (!r.ok || !(await r.json()).ok) unhealthy++;
        probes++;
      } catch {
        unhealthy++;
      }
      slow = Math.max(slow, performance.now() - then);
    }
    const heartbeat = setInterval(() => {
      const probe = checkHealth();
      pending.add(probe);
      probe.finally(() => pending.delete(probe));
    }, 100);
    await Promise.all(
      Array.from({ length: count }, async (_, i) => {
        try {
          const out = await ask(i + seed, i);
          if (out.partial) partial++;
          if (out.methods?.includes("向量")) semantic++;
          if (out.methods?.includes("重排")) rerank++;
          if (out.answer === "OK") ok++;
          if (count === 1) console.log(out.methods, out.partial, out.sources?.length, out.answer?.slice(0, 40));
        } catch (e) {
          errors[e.message] = (errors[e.message] || 0) + 1;
        }
        times.push(performance.now() - t);
      }),
    );
    clearInterval(heartbeat);
    await Promise.all(pending);
    times.sort((a, b) => a - b);
    console.log(
      JSON.stringify({
        count,
        writes,
        ok,
        errors,
        partial,
        semantic,
        rerank,
        p50: Math.round(times[Math.ceil(count * 0.5) - 1]),
        p95: Math.round(times[Math.ceil(count * 0.95) - 1]),
        probes,
        unhealthy,
        healthMax: Math.round(slow),
        counters,
      }),
    );
    if (ok !== count || unhealthy) process.exitCode = 1;
    if (inject) await wait(3200);
  }
} finally {
  await stop();
  ai.close();
  db?.close();
  rmSync(dir, { recursive: true, force: true });
}
