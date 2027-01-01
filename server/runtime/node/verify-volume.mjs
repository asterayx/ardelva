// Run on a stopped VPS volume before backup or promotion. Use the same SQLite
// as the native host: older Python sqlite3 rejects the Org JSON partial indexes
// when trusted_schema is off. No caller-supplied SQL or extensions.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

const root = process.argv[2];
const key = /^[0-9a-f]{64}$/;
const scope = /^[a-zA-Z0-9_-]{1,128}$/;
const checked = new Set();

function read(path, verify) {
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    verify(db);
  } finally {
    db.close();
  }
}

function verifyOrg(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='space_items'").get()) return;
  const org = db.prepare("SELECT value FROM kv WHERE key='id'").get()?.value;
  for (const row of db.prepare("SELECT space,extra FROM space_items WHERE kind='table'").iterate()) {
    const revision = JSON.parse(row.extra || "{}").analyticalRevision;
    if (revision == null) continue;
    if (typeof org !== "string" || !scope.test(org) || typeof row.space !== "string" || !scope.test(row.space)
        || typeof revision !== "string" || !key.test(revision)) throw Error("Invalid analytics reference");
    const path = join(root, "analytics", org, row.space, revision + ".sqlite");
    if (checked.has(path)) continue;
    read(path, snapshot => {
      const meta = JSON.parse(snapshot.prepare("SELECT data FROM metadata").get().data);
      if (meta.org !== org || meta.space !== row.space || meta.revision !== revision || meta.schemaVersion !== 1
          || snapshot.prepare("PRAGMA quick_check").get().quick_check !== "ok"
          || snapshot.prepare("SELECT count(*) AS n FROM records").get().n !== meta.count)
        throw Error("Invalid analytics snapshot: " + revision);
    });
    checked.add(path);
  }
}

read(join(root, "catalog.db"), db => {
  for (const { id } of db.prepare("SELECT id FROM objects WHERE kind='ORG'").iterate()) {
    if (typeof id !== "string" || !key.test(id)) throw Error("Invalid Org identifier");
    read(join(root, id + ".db"), verifyOrg);
  }
});
console.log("Verified analytics snapshots:", checked.size);
