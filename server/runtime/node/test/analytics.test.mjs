import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

// The Miniflare directory layout doesn't exist on VPS. A glob over Worker
// files would silently accept an archive with all the data files missing.
test("VPS backup verifier follows the native catalog and fails closed on missing files", t => {
  const state = mkdtempSync(join(tmpdir(), "vps-verify-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const key = "a".repeat(64);
  const path = join(state, key + ".db");
  const script = (file, ...args) => execFileSync("python3", ["-B", "dist/vps/analytics/" + file, state, ...args],
    { encoding: "utf8", stdio: "pipe" }).trim();
  const verify = () => execFileSync(process.execPath, ["dist/vps/verify-volume.mjs", state], { encoding: "utf8", stdio: "pipe" }).trim();
  const catalog = new DatabaseSync(join(state, "catalog.db"));
  catalog.exec("CREATE TABLE objects(id TEXT,kind TEXT); CREATE TABLE blobs(file TEXT,size INTEGER)");
  catalog.prepare("INSERT INTO objects VALUES(?, 'ORG')").run(key);
  catalog.prepare("INSERT INTO blobs VALUES(?,5)").run("1".repeat(48));
  assert.throws(verify,/Missing or truncated attachment/);
  catalog.exec("DELETE FROM blobs");
  catalog.close();
  assert.throws(verify, /unable to open database/);
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE kv(key TEXT,value TEXT); INSERT INTO kv VALUES('id','sales'); CREATE TABLE space_items(space TEXT,kind TEXT,extra TEXT)");
  db.exec("CREATE INDEX space_items_tagged ON space_items(space) WHERE json_valid(extra) AND json_array_length(extra,'$.tags')>0");
  db.close();
  assert.match(verify(), /snapshots: 0$/);
  const revision = script("synthetic.py", "sales", "orders", "10");
  const org = new DatabaseSync(path);
  org.prepare("INSERT INTO space_items VALUES('orders','table',?)").run(JSON.stringify({ analyticalRevision: revision }));
  org.close();
  assert.match(verify(), /snapshots: 1$/);
  const snapshot = join(state, "analytics", "sales", "orders", revision + ".sqlite");
  renameSync(snapshot, snapshot + ".missing");
  assert.throws(verify, /unable to open database/);
});

test("VPS requires explicit opt-in for snapshots and keeps collaborative tables available", async t => {
  const { startDevServer } = await import("../../../test/embed/host.mjs");
  process.env.ARDELVA_TEST_RUNTIME = "node";
  const dev = await startDevServer(18963, "local-analytics-test", {}, "ANALYTICS=not-a-binding\n");
  t.after(dev.stop);
  const { org } = await dev.api("POST", "/orgs", { name: "Access" });
  const root = "/o/" + org.id + "/spaces";
  const { id } = await dev.api("POST", root, { name: "Access" });
  const create = body => dev.api("POST", root + "/" + id + "/create", { kind: "table", ...body });
  await assert.rejects(create({ title: "Snapshot", revision: "a".repeat(64) }), /503.*ANALYTICS_DISABLED/);
  assert.ok((await create({ title: "Editable", fields: ["Name"] })).id);
});
