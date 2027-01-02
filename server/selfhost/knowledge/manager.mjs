// Only the self-host launcher can stage analytical snapshots. The Worker remains
// authoritative for permissions, current versions and every organizational write.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const approved = JSON.parse(readFileSync(new URL("./approved.json", import.meta.url)));
const catalogURL = new URL("./knowledgeCatalog.json", import.meta.url);
const catalog = JSON.parse(readFileSync(existsSync(catalogURL) ? catalogURL :
  new URL("../../src/org/knowledgeCatalog.json", import.meta.url)));
const individual = new Map(catalog.sources.map(s => [s.id, "P" + s.category + ".tar.gz"]));
const runner = fileURLToPath(new URL("./managed.py", import.meta.url));
const actions = ["install", "update", "rollback", "verify", "uninstall", "history", "cleanup"];
const directory = (id, hash) => id + "-" + hash.slice(0, 16);

export function plan(sources, available) {
  const groups = new Map();
  for (const { id, category, mode, version, enabled, assets } of sources) {
    if (mode !== "bundled") continue;
    const editions = approved[id] ?? [];
    const current = enabled ? version : null;
    const prior = editions.slice(0, Math.max(0, editions.indexOf(current))).reverse()
      .find(hash => available(id, hash, false));
    const latest = editions.findLast(hash => (!current || editions.indexOf(hash) >= editions.indexOf(current)) &&
      available(id, hash, hash === editions.at(-1))) ?? editions.at(-1);
    const ready = !!latest && available(id, latest, true);
    if (!groups.has(category)) groups.set(category, []);
    groups.get(category).push({ id, current, latest, prior, ready, assets,
      checkable: current ? editions.includes(current) && available(id, current, current === latest) : ready });
  }
  return Array.from(groups, ([pack, items]) => {
    const installed = items.filter(s => s.current).length;
    const ready = items.every(s => s.ready);
    const allowed = [];
    if (items.every(s => s.checkable)) allowed.push("verify");
    if (ready && !installed) allowed.push("install");
    if (ready && installed && items.every(s => !s.current || approved[s.id].includes(s.current)) &&
        items.some(s => s.current !== s.latest)) allowed.push("update");
    if (installed && items.some(s => s.prior)) allowed.push("rollback");
    if (installed) allowed.push("uninstall");
    const revision = createHash("sha256").update(JSON.stringify(items)).digest("hex");
    return { pack, revision, items, allowed };
  });
}

function run(input, job, script = runner) {
  const child = spawn("python3", ["-IB", script], {
    env: { PATH: process.env.PATH, ARDELVA_URL: input.url },
    timeout: input.action === "check-release" ? 45000 : 3600000,
  });
  // Never put a user's cookie or token in argv, the job record, or logs.
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify(input));
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => { output = (output + chunk).slice(-65536); });
  child.stderr.setEncoding("utf8");
  let tail = "";
  child.stderr.on("data", chunk => { tail = (tail + chunk).slice(-256); });
  child.on("error", () => { job.state = "failed"; });
  return new Promise(resolve => child.on("close", code => {
    job.state = code === 0 ? "done" : "failed";
    if (code !== 0) job.reason = /^(archive|missing-release|storage|unpack|integrity|conflict|download|publish|official-download|conversion)$/m.exec(tail)?.[0] ?? "runtime";
    resolve(output);
  }));
}

function credentialStatus(root, repository) {
  const folder = lstatSync(root, { throwIfNoEntry: false });
  if (folder && !folder.isDirectory()) return { blocked: true };
  const file = lstatSync(join(root, ".github-token"), { bigint: true, throwIfNoEntry: false });
  if (file && !file.isFile()) return { blocked: true };
  // A revision identifies a filesystem generation, never a token or token hash.
  const revision = createHash("sha256").update(JSON.stringify([repository, file?.ino, file?.ctimeNs],
    (_, v) => typeof v === "bigint" ? v.toString() : v)).digest("hex");
  return { configured: !!file && file.size > 0n, revision, repository };
}

function saveCredential(root, token) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const tmp = join(root, randomUUID());
  try {
    writeFileSync(tmp, token, { flag: "wx", mode: 0o600 });
    renameSync(tmp, join(root, ".github-token"));
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

async function probeRelease(input) {
  const job = {};
  const output = await run({ ...input, action: "check-release" }, job);
  return job.state === "done" ? JSON.parse(output) : { code: "network" };
}

export function knowledgeManager(data, url, {
  authorize = fetch, state = "state", official = false, repository = process.env.KNOWLEDGE_RELEASE_REPO || "asterayx/ardelva-knowledge",
  probe = probeRelease,
} = {}) {
  const jobs = new Map();
  const root = join(data, "knowledge");
  const validRepo = /^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repository);
  let checking = false;
  return async (req, res, org) => {
    const send = (code, body) => {
      res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store",
        "x-content-type-options": "nosniff" });
      res.end(JSON.stringify(body));
    };
    try {
      const write = req.method === "POST";
      if (!write && req.method !== "GET") return send(405, {});
      const headers = {};
      for (const key of ["authorization", "cookie", "origin", "x-ardelva", "x-ardelva-user", "x-ardelva-lang"]) {
        if (req.headers[key]) headers[key] = req.headers[key];
      }
      const authenticate = () => authorize(url + "/api/o/" + org + "/knowledge" + (write ? "/authorize" : ""), {
        method: req.method, headers: { ...headers, "content-type": "application/json" },
        body: write ? "{}" : undefined, redirect: "error", signal: AbortSignal.timeout(300000),
      });
      const auth = await authenticate();
      if (!auth.ok) return send(auth.status, { error: "Knowledge access denied" });
      const { sources, canManageCredentials } = await auth.json();
      const credential = validRepo ? credentialStatus(root, repository) : { blocked: true };
      const remote = !!credential.configured;
      const available = (id, hash, latest) => existsSync(join(root, directory(id, hash))) ||
        latest && (remote || existsSync(join(root, "knowledge.tar.gz")) ||
          existsSync(join(root, individual.get(id))));
      const packs = plan(sources, available);
      const last = jobs.get(org);
      const extension = official ? await import(new URL("./official.mjs", import.meta.url)) : null;
      if (!write) return send(200, { packs, job: last,
        credential: canManageCredentials ? credential : undefined, official: extension?.officialSources(root, org, sources) });
      let raw = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 8192) return send(413, {});
      }
      let body;
      try { body = JSON.parse(raw); } catch { return send(400, {}); }
      const { action, selection } = body ?? {};
      if (checking) return send(409, { code: "busy" });
      if (action === "credential") {
        if (!canManageCredentials) return send(403, {});
        if (!validRepo || credential.blocked) return send(409, { code: "location" });
        const { operation, token = "", revision } = body;
        if (!["test", "save", "remove"].includes(operation) ||
            Object.keys(body).some(key => !["action","operation","token","revision"].includes(key)) ||
            typeof token !== "string" || (token && !/^[A-Za-z0-9_.=-]{1,4096}$/.test(token)) ||
            (operation === "save" && !token) || (operation === "remove" && token) ||
            (!token && !credential.configured)) return send(400, { code: "input" });
        if ([...jobs.values()].some(j => j.state === "running")) return send(409, { code: "busy" });
        const unchanged = () => typeof revision === "string" && credentialStatus(root, repository).revision === revision;
        if (!unchanged()) return send(409, { code: "stale" });
        checking = true;
        try {
          const result = operation === "remove" ? { code: "ok" } : await probe({ url, data, repository, token });
          if (result.code !== "ok") return send(422, { code: result.code });
          if (operation !== "test") {
            // Network I/O may outlive a session or a concurrent CLI rotation.
            const fresh = await authenticate();
            if (!fresh.ok || !(await fresh.json()).canManageCredentials) return send(403, {});
            if (!unchanged()) return send(409, { code: "stale" });
            if (operation === "remove") unlinkSync(join(root, ".github-token"));
            else saveCredential(root, token);
            if (last?.state === "failed" && ["missing-release","download"].includes(last.reason)) jobs.delete(org);
          }
          return send(200, { tag: result.tag, count: result.count, credential: credentialStatus(root, repository) });
        } catch {
          return send(503, { code: "location" });
        } finally {
          checking = false;
        }
      }
      if (extension && body?.source !== undefined) {
        // Preview revalidates a single immutable file. It can run while indexing;
        // all mutations still share the instance-wide writer lock.
        if (body.action !== "preview" && [...jobs.values()].some(j => j.state === "running"))
          return send(409, { error: "Package operation busy" });
        return extension.officialRequest({ root, data, org, sources, body, send, headers,
          start(script, input) {
            const job = { action, source: input.source, packs: [], state: "running", started: Date.now() };
            run({ ...input, url }, job, script);
            jobs.set(org, job);
            send(202, { job });
          },
        });
      }
      if (!actions.includes(action) || !Array.isArray(selection) || !selection.length ||
          selection.length > packs.length || new Set(selection.map(s => s?.pack)).size !== selection.length)
        return send(400, {});
      const history = action === "history" || action === "cleanup";
      const keep = body.keep ?? 1;
      if (history && (!Number.isInteger(keep) || keep < 1 || keep > 10 ||
          action === "cleanup" && !/^[a-f0-9]{64}$/.test(body.proof))) return send(400, {});
      const targets = [];
      for (const selected of selection) {
        const pack = packs.find(p => p.pack === selected?.pack);
        if (!pack || pack.revision !== selected.revision || (!history && !pack.allowed.includes(action)))
          return send(409, { error: "Refresh the package list" });
        for (const s of pack.items) {
          if (history) {
            if (s.current) targets.push({ id: s.id, current: s.current });
            continue;
          }
          if (action === "uninstall" && !s.current || action === "rollback" && !s.prior) continue;
          const hash = action === "rollback" ? s.prior : action === "verify" ? s.current || s.latest :
            action === "uninstall" ? s.current : s.latest;
          targets.push({ id: s.id, current: s.current, hash });
        }
      }
      if (!targets.length) return send(409, { error: "No installed sources" });
      // One staging writer per instance, including concurrent requests with slow bodies.
      if ([...jobs.values()].some(j => j.state === "running")) return send(409, { error: "Package operation busy" });
      const job = { action, packs: selection.map(s => s.pack), state: "running", started: Date.now() };
      if (history) {
        jobs.set(org, job);
        try {
          const result = await run({ url, org, data, state, headers, action, targets, keep, proof: body.proof }, job);
          if (job.state !== "done") return send(409, { error: "Refresh package history and try again" });
          return send(200, { history: JSON.parse(result) });
        } finally {
          if (jobs.get(org) === job) jobs.delete(org);
        }
      }
      run({ url, org, data, state, headers, action, targets, repository: remote ? repository : null }, job);
      jobs.set(org, job);
      send(202, { packs, job });
    } catch {
      send(503, { error: "Knowledge service unavailable" });
    }
  };
}
