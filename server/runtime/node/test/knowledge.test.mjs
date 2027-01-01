import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "vps-knowledge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("VPS wizard keeps credentials off argv and validates selections before Compose", t => {
  const cwd = temp(t);
  mkdirSync(join(cwd, "private"));
  for (const file of ["private/ardelva.env", ".env", "SHA256SUMS"]) writeFileSync(join(cwd, file), "# test");
  copyFileSync("runtime/node/install.sh", join(cwd, "install.sh"));
  // Include the longer dotted format used for GitHub App installation tokens.
  const secret = "ghs_test." + randomBytes(520).toString("base64url") + ".test";
  const token = join(cwd, "token");
  writeFileSync(token, secret);
  // Only exercise argument handling here. The next case runs the actual app.
  writeFileSync(join(cwd, "docker"), `#!/bin/bash
if [[ "$*" == 'compose version' ]]; then exit 0; fi
[[ "$*" == 'compose exec -T app node /app/knowledge/setup.mjs '* ]] || exit 2
echo "$*"
cmp -s - token`, { mode: 0o700 });
  writeFileSync(join(cwd, "payload"), "example");
  const hash = spawnSync("sha256sum", ["payload"], { cwd }).stdout;
  writeFileSync(join(cwd, "SHA256SUMS"), hash);
  function run(ids) {
    const result = spawnSync("bash", ["install.sh", "--knowledge-only", ids, "--knowledge-token-file", token],
      { cwd, encoding: "utf8", env: { PATH: cwd + ":" + process.env.PATH } });
    assert.ok(!(result.stdout + result.stderr).includes(secret));
    return result;
  }
  for (const value of ["line1\nline2", "a".repeat(4097), "token with spaces"]) {
    writeFileSync(token, value);
    const rejected = run("08");
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /令牌格式/);
    assert.ok(!(rejected.stdout + rejected.stderr).includes(value));
  }
  writeFileSync(token, secret);
  for (const invalid of ["12", "01,", "00", "../", "08;exit", "none"]) assert.notEqual(run(invalid).status, 0);
  for (const [value, expected] of [["8， 11,08","08,11"],["life","08,09,10,11"],["work","01,02,03,04,05,06,07"],
    ["all","01,02,03,04,05,06,07,08,09,10,11"]]) {
    const result = run(value);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.trim().endsWith("setup.mjs " + expected));
  }
});

test("native knowledge setup rejects a damaged archive, reuses its organization and retries safely", async t => {
  const data = temp(t);
  const env = { ...process.env, DATA_DIR: data, ENV_FILE: join(data, "ardelva.env"), HOST: "127.0.0.1", PORT: "0" };
  const owner = randomBytes(32).toString("hex");
  const member = randomBytes(32).toString("hex");
  writeFileSync(env.ENV_FILE, [
    "PUBLIC_URL=https://example.test", "MASTER_KEY=" + randomBytes(32).toString("base64"),
    "AUTH_TOKENS=" + JSON.stringify({[owner]:"owner", [member]:"reader"}),
    "SERVER_DEFAULT_ADMINS=owner", "ANALYTICAL_TABLES=on", "ORG_CREATE=allowlist", "ORG_CREATORS=owner",
  ].join("\n"));
  const root = join(data, "knowledge");
  mkdirSync(root);
  const archive = join(root, "P08.tar.gz");
  writeFileSync(archive, "corrupt");
  const server = spawn(process.execPath, ["dist/vps/server.mjs"], { env, stdio: ["ignore","pipe","inherit"] });
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const stopped = once(server, "exit");
      server.kill();
      await stopped;
    }
  });
  for await (const chunk of server.stdout.iterator({destroyOnReturn:false})) {
    const port = /Ardelva Node ready (\d+)/.exec(chunk);
    if (port) { env.PORT = port[1]; break; }
  }
  server.stdout.resume();
  assert.notEqual(env.PORT, "0");
  const run = () => {
    const result = spawnSync(process.execPath, ["dist/vps/knowledge/setup.mjs","08"],
      { env, encoding: "utf8", input:"", timeout: 150000 });
    assert.ok(!(result.stdout + result.stderr).includes(owner));
    return result;
  };
  const failed = run();
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /归档/);
  const api = async (path, token=owner) => fetch("http://127.0.0.1:" + env.PORT + "/api/" + path,
    { headers: { authorization: "Bearer " + token, connection: "close" } });
  const orgs = async () => (await (await api("orgs")).json()).orgs;
  const first = await orgs();
  assert.equal(first.length, 1);
  const path = "o/" + first[0].id + "/knowledge/manager";
  assert.ok([403,404].includes((await api(path,member)).status));
  const get = async () => (await api(path)).json();
  const before = await get();
  assert.equal(before.packs.length, 11);
  assert.equal(before.job.reason, "archive");
  assert.ok(before.packs.every(p => p.items.every(s => !s.current)));
  if (process.env.VPS_KNOWLEDGE_ARCHIVE) {
    copyFileSync(process.env.VPS_KNOWLEDGE_ARCHIVE, archive);
    const retry = run();
    assert.equal(retry.status, 0, retry.stderr);
    const installed = await get();
    assert.equal(installed.job.state, "done");
    assert.deepEqual(installed.packs.filter(p => p.items.some(s => s.current)).map(p => p.pack), ["08"]);
    assert.equal(run().status, 0);
    assert.equal((await get()).job.started, installed.job.started);
  } else {
    assert.match(run().stderr, /归档/);
  }
  assert.deepEqual(await orgs(), first);
});
