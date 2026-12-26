// Verify FTS5, R2 fault isolation, SQLite rollback, and default-config version integrity inside real workerd DO SQLite + R2.
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import assert from "node:assert/strict";

const { outputFiles } = await build({
  bundle: true,
  write: false,
  format: "esm",
  external: ["cloudflare:*", "node:*"],
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      import { DurableObject } from "cloudflare:workers";
      import { NotesService } from "./src/notes/index";
      import { Spaces } from "./src/org/spaces";

      export class KbWorkerdTest extends DurableObject {
        async fetch() {
          const sql = this.ctx.storage.sql;
          const bucket = this.env.BUCKET;

          // 1) NotesService in real workerd DO SQLite + R2
          const makeNotes = (s, b) => {
            const svc = new NotesService({
              sql: s,
              bucket: b,
              blobPrefix: () => "u/workerd-test/notes/",
              timeZone: () => "Asia/Shanghai",
              index: async () => {},
              unindex: () => {},
              changed: () => {},
              conversation: () => null,
            });
            svc.init();
            return svc;
          };
          const notes = makeNotes(sql, bucket);

          const ftsTableExists =
            sql.exec("SELECT name FROM sqlite_master WHERE name='notes_fts'").toArray().length === 1;

          await notes.saveMd({ path: "项目/青岚方案.md", content: "# 青岚方案\\n- [ ] 核对预算\\nAlpha-9001 里程碑", baseRev: 0 }, null);
          await notes.saveMd({ path: "项目/普通记录.md", content: "# 普通记录\\n日常会议纪要", baseRev: 0 }, null);
          const ftsHit1 = await notes.search("Alpha-9001", 10);
          const ftsHitCjk = await notes.search("青岚", 10);

          // 2) Fault isolation A: FTS5 sync fails AFTER SQLite commits notes -> R2 blob MUST survive & search falls back
          let failFtsWrite = false;
          const ftsFaultSql = {
            exec(q, ...args) {
              if (failFtsWrite && /INSERT\\s+OR\\s+REPLACE\\s+INTO\\s+notes_fts\\b/i.test(q)) {
                throw new Error("injected workerd fts failure");
              }
              return sql.exec(q, ...args);
            },
          };
          const notesFtsFault = makeNotes(ftsFaultSql, bucket);
          failFtsWrite = true;
          const blobBytes = new TextEncoder().encode("important pdf payload");
          const savedBlob = await notesFtsFault.saveBlob("附件/青岚合同.pdf", blobBytes, "application/pdf", null);
          failFtsWrite = false;
          const blobRow = sql.exec("SELECT blob_key FROM notes WHERE id=?", savedBlob.id).one();
          const r2AfterFtsFail = await bucket.get(blobRow.blob_key);
          const r2BytesMatch = r2AfterFtsFail !== null && (await r2AfterFtsFail.text()) === "important pdf payload";
          const searchDuringFtsFail = await notes.search("青岚合同", 10);

          // 3) Fault isolation B: SQLite fails BEFORE commit -> transaction rolls back & R2 blob IS cleaned up
          sql.exec("CREATE TRIGGER fail_notes_insert BEFORE INSERT ON notes WHEN NEW.path='附件/会回滚.pdf' BEGIN SELECT RAISE(ABORT, 'injected sqlite failure'); END;");
          let sqliteRollbackThrew = false;
          try {
            await notes.saveBlob("附件/会回滚.pdf", new TextEncoder().encode("must be deleted"), "application/pdf", null);
          } catch {
            sqliteRollbackThrew = true;
          }
          sql.exec("DROP TRIGGER fail_notes_insert;");
          const rolledBackRow = sql.exec("SELECT 1 FROM notes WHERE path='附件/会回滚.pdf'").toArray().length;
          const r2List = await bucket.list({ prefix: "u/workerd-test/notes/" });
          const r2Keys = r2List.objects.map((o) => o.key);

          // 4) Fault isolation C: R2 put fails -> SQLite notes stays untouched
          const failingBucket = {
            put: async () => { throw new Error("injected r2 put failure"); },
            get: (...a) => bucket.get(...a),
            delete: (...a) => bucket.delete(...a),
          };
          const notesFailR2 = makeNotes(sql, failingBucket);
          let r2PutFailThrew = false;
          try {
            await notesFailR2.saveBlob("附件/对象存储失败.pdf", new TextEncoder().encode("never stored"), "application/pdf", null);
          } catch {
            r2PutFailThrew = true;
          }
          const r2FailedRow = sql.exec("SELECT 1 FROM notes WHERE path='附件/对象存储失败.pdf'").toArray().length;

          // 5) Enterprise Spaces FTS5 + default-config zero unauthorized deletion in real workerd DO SQLite
          sql.exec(
            "CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);" +
            "CREATE TABLE groups(id TEXT PRIMARY KEY);" +
            "CREATE TABLE group_members(user_id TEXT,group_id TEXT);"
          );
          sql.exec("INSERT INTO members VALUES('owner','王一','active')");
          const spaces = new Spaces(sql, () => {}, true);
          const sp = spaces.run("owner", "POST", ["spaces"], { name: "知识库", all: true }, false);
          const doc = spaces.run("owner", "POST", ["spaces", sp.id, "create"], { kind: "note", title: "审批制度", text: "v1 初始版" }, false);
          for (let rev = 1; rev <= 5; rev++) {
            spaces.run("owner", "POST", ["spaces", sp.id, "save", doc.id], { rev, text: "v" + (rev + 1) + " 稀缺词-WX998", client: "tab-1" }, false);
          }
          const spaceFtsExists =
            sql.exec("SELECT name FROM sqlite_master WHERE name='space_search_fts'").toArray().length === 1;
          const spaceSearch = spaces.run("owner", "POST", ["spaces", "search", "", ""], { query: "WX998" }, false);
          const versionCountDefault = sql.exec("SELECT COUNT(*) n FROM space_versions WHERE item=?", doc.id).one().n;

          return Response.json({
            ftsTableExists,
            ftsHit1: ftsHit1.map((r) => r.note.path),
            ftsHitCjk: ftsHitCjk.map((r) => r.note.path),
            r2BytesMatch,
            searchDuringFtsFail: searchDuringFtsFail.map((r) => r.note.path),
            sqliteRollbackThrew,
            rolledBackRow,
            r2ObjectCount: r2Keys.length,
            r2PutFailThrew,
            r2FailedRow,
            spaceFtsExists,
            spaceSearchCount: spaceSearch.length,
            versionCountDefault,
          });
        }
      }
      export default { fetch(req, env) { return env.TEST.getByName("kb-probe").fetch(req); } };
    `,
  },
});

const mf = new Miniflare(
  convertV4MiniflareOptions({
    cf: false,
    modules: true,
    compatibilityDate: "2026-11-01",
    compatibilityFlags: ["nodejs_compat"],
    durableObjects: { TEST: { className: "KbWorkerdTest", useSQLite: true } },
    r2Buckets: ["BUCKET"],
    script: outputFiles[0].text,
  }),
);

try {
  const response = await mf.dispatchFetch("http://localhost/");
  assert.equal(response.status, 200, await response.clone().text());
  const res = await response.json();
  console.log(JSON.stringify(res, null, 2));
  assert.equal(res.ftsTableExists, true, "real workerd DO SQLite must create notes_fts");
  assert.deepEqual(res.ftsHit1, ["项目/青岚方案.md"]);
  assert.deepEqual(res.ftsHitCjk, ["项目/青岚方案.md"]);
  assert.equal(res.r2BytesMatch, true, "committed R2 blob must NOT be deleted when FTS5 sync fails");
  assert.deepEqual(res.searchDuringFtsFail, ["附件/青岚合同.pdf"], "search must fall back and find attachment when FTS5 sync failed");
  assert.equal(res.sqliteRollbackThrew, true);
  assert.equal(res.rolledBackRow, 0, "SQLite transaction must roll back on insert failure");
  assert.equal(res.r2ObjectCount, 1, "R2 blob from rolled-back SQLite insert must be cleaned up (only 1 committed blob remains)");
  assert.equal(res.r2PutFailThrew, true);
  assert.equal(res.r2FailedRow, 0, "failed R2 put must leave SQLite untouched");
  assert.equal(res.spaceFtsExists, true, "real workerd DO SQLite must create space_search_fts");
  assert.equal(res.spaceSearchCount, 1);
  assert.equal(res.versionCountDefault, 6, "default config must preserve all 6 enterprise versions");
  console.log("✓ real workerd FTS5, R2 fault isolation, SQLite rollback, and default version retention passed");
} finally {
  await mf.dispose();
}
