// Verify FTS5, Unicode parity, R2 fault isolation, atomic move/delete rollback,
// 40k-task derived budget, and default vs opt-in enterprise version thinning inside real workerd DO SQLite + R2.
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

          const makeNotes = (s, b) => {
            const svc = new NotesService({
              sql: s,
              transactionSync: (fn) => this.ctx.storage.transactionSync(fn),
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

          // 1) Unicode differential dataset in real workerd (É/é, Я/я, Σ, İ/i, K/k, NFC/NFD)
          await notes.saveMd({ path: "项目/青岚方案.md", content: "# 青岚方案\\n- [ ] 核对预算\\nAlpha-9001 里程碑", baseRev: 0 }, null);
          await notes.saveMd({ path: "u/a.md", content: "Éclair Яблоко ΣΩΜΑ", baseRev: 0 }, null);
          await notes.saveMd({ path: "u/b.md", content: "土耳其字母 İ 和 Kilo", baseRev: 0 }, null);
          await notes.saveMd({ path: "u/c.md", content: "NFD cafe\\u0301 与 NFC café", baseRev: 0 }, null);
          await notes.saveMd({ path: "u/d.md", content: "İ", baseRev: 0 }, null);
          const unicodeHits = {
            alpha: notes.search("Alpha-9001", 10).map((r) => r.note.path),
            cjk: notes.search("青岚", 10).map((r) => r.note.path),
            eclair: notes.search("éclair", 10).map((r) => r.note.path),
            cyrillic: notes.search("яблоко", 10).map((r) => r.note.path),
            sigma: notes.search("σ", 10).map((r) => r.note.path),
            dottedI: notes.search("i", 10).map((r) => r.note.path).filter((p) => p.startsWith("u/")),
            kelvinKilo: notes.search("kilo", 10).map((r) => r.note.path),
            nfd: notes.search("cafe\\u0301", 10).map((r) => r.note.path),
            nfc: notes.search("café", 10).map((r) => r.note.path),
          };

          // 2) Fault isolation A: persistent FTS5 write failure during saveBlob AND search -> R2 blob intact,
          //    pending stays > 0 while failing, fallback search still finds attachment, then drains after recovery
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
          const blobRow = sql.exec("SELECT blob_key FROM notes WHERE id=?", savedBlob.id).one();
          const r2AfterFtsFail = await bucket.get(blobRow.blob_key);
          const r2BytesMatch = r2AfterFtsFail !== null && (await r2AfterFtsFail.text()) === "important pdf payload";
          // Search WHILE failFtsWrite is STILL true via notesFtsFault
          const searchDuringFtsFail = notesFtsFault.search("青岚合同", 10).map((r) => r.note.path);
          const pendingDuringFtsFail = sql.exec("SELECT COUNT(*) n FROM notes_fts_pending").one().n;
          // Clear fault and assert pending drains to 0
          failFtsWrite = false;
          const searchAfterFtsRecovery = notesFtsFault.search("青岚合同", 10).map((r) => r.note.path);
          const pendingAfterFtsRecovery = sql.exec("SELECT COUNT(*) n FROM notes_fts_pending").one().n;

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

          // 5) P1-03 in real workerd DO: atomic folder move rollback + derived UPDATE/DELETE fault isolation
          await notes.saveMd({ path: "dir/a.md", content: "# A\\n- [ ] tA", baseRev: 0 }, null);
          await notes.saveMd({ path: "dir/b.md", content: "# B\\n- [ ] tB", baseRev: 0 }, null);
          await notes.saveMd({ path: "dir/c.md", content: "# C\\n- [ ] tC", baseRev: 0 }, null);
          // 5a) Mid-move authoritative SQL failure on dir/b.md -> transactionSync rolls back entire move (0 half-moved, 0 NULL path_key)
          sql.exec("CREATE TRIGGER fail_mid_move BEFORE UPDATE OF path ON notes WHEN NEW.path='dir2/b.md' BEGIN SELECT RAISE(ABORT, 'mid move fail'); END;");
          let midMoveThrew = false;
          try {
            await notes.move({ from: "dir" }, "dir2", null);
          } catch {
            midMoveThrew = true;
          }
          sql.exec("DROP TRIGGER fail_mid_move;");
          const afterRollbackPaths = sql.exec("SELECT path, path_key FROM notes WHERE deleted=0 AND path LIKE 'dir%' ORDER BY path").toArray();
          // 5b) note_derived UPDATE failure during folder move -> move commits completely, all path_keys valid, note_revs updated
          sql.exec("CREATE TRIGGER fail_derived_upd BEFORE UPDATE ON note_derived BEGIN SELECT RAISE(ABORT, 'derived upd fail'); END;");
          const moveRes = await notes.move({ from: "dir" }, "dir2", null);
          sql.exec("DROP TRIGGER fail_derived_upd;");
          const afterMovePaths = sql.exec("SELECT path, path_key, rev FROM notes WHERE deleted=0 AND path LIKE 'dir2/%' ORDER BY path").toArray();
          // 5c) note_derived DELETE failure during remove -> authoritative delete & note_trash succeed
          sql.exec("CREATE TRIGGER fail_derived_del BEFORE DELETE ON note_derived BEGIN SELECT RAISE(ABORT, 'derived del fail'); END;");
          const removed = await notes.remove({ path: "dir2/c.md" }, null, null);
          sql.exec("DROP TRIGGER fail_derived_del;");
          const trashHasC = sql.exec("SELECT COUNT(*) n FROM note_trash WHERE path='dir2/c.md'").one().n;

          // 6) P1-04 in real workerd DO: 40,000-task valid note (320 KB -> ~10 MB JSON > 8 MiB DO row limit)
          const hugeContent = "- [ ] x\\n".repeat(40_000);
          const hugeSaved = await notes.saveMd({ path: "大文档/四万待办.md", content: hugeContent, baseRev: 0 }, null);
          const hugeDerivedRow = sql.exec("SELECT tasks_json FROM note_derived WHERE note_id=?", hugeSaved.note.id).one();
          const coldNotes = makeNotes(sql, bucket);
          const coldPages = coldNotes.pageIndex();
          const coldTasks = coldNotes.allTasks().filter((t) => t.noteId === hugeSaved.note.id);
          const hugeDiagnostics = coldNotes.derivedDiagnostics();

          // 7) Enterprise Spaces FTS5 + default-OFF vs explicit-ON version thinning (>20 revs, >24h old)
          sql.exec(
            "CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);" +
            "CREATE TABLE groups(id TEXT PRIMARY KEY);" +
            "CREATE TABLE group_members(user_id TEXT,group_id TEXT);"
          );
          sql.exec("INSERT INTO members VALUES('owner','王一','active')");
          const spacesDefault = new Spaces(sql, () => {}, true, false);
          const sp = spacesDefault.run("owner", "POST", ["spaces"], { name: "知识库", all: true }, false);
          const doc = spacesDefault.run("owner", "POST", ["spaces", sp.id, "create"], { kind: "note", title: "审批制度", text: "v1 初始版" }, false);
          const M = 60_000;
          const now = Date.now();
          const old = now - 48 * 60 * M;
          for (let rev = 1; rev <= 24; rev++) {
            spacesDefault.run("owner", "POST", ["spaces", sp.id, "save", doc.id], { rev, text: "v" + (rev + 1) + " 稀缺词-WX998", client: "tab-1" }, false);
          }
          // Backdate all 25 versions to >48h ago so rev 3..5 are eligible for thinning when enabled
          for (let rev = 1; rev <= 25; rev++) {
            sql.exec("UPDATE space_versions SET modified=? WHERE item=? AND rev=?", old + rev * M, doc.id, rev);
          }
          // Default (thinEnabled=false): saving rev=26 does NOT delete any old version!
          spacesDefault.run("owner", "POST", ["spaces", sp.id, "save", doc.id], { rev: 25, text: "v26 稀缺词-WX998", client: "tab-1" }, false);
          sql.exec("UPDATE space_versions SET modified=? WHERE item=? AND rev=26", old + 26 * M, doc.id);
          const versionCountDefault = sql.exec("SELECT COUNT(*) n FROM space_versions WHERE item=?", doc.id).one().n;

          // Explicit opt-in (thinEnabled=true): eligible early middle drafts (rev 3..6) ARE thinned while rev 1, 2, 7..26 stay
          const spacesOptIn = new Spaces(sql, () => {}, true, true);
          const droppedOptIn = spacesOptIn.thinVersions(now);
          const versionCountOptIn = sql.exec("SELECT COUNT(*) n FROM space_versions WHERE item=?", doc.id).one().n;

          const spaceFtsExists =
            sql.exec("SELECT name FROM sqlite_master WHERE name='space_search_fts'").toArray().length === 1;
          const spaceSearch = spacesDefault.run("owner", "POST", ["spaces", "search", "", ""], { query: "WX998" }, false);

          // 8) Round-3 P2 in real workerd: A^B.pdf, multiline unclosed bracket, code/escape exclusion, v1 upgrade invalidation
          await notes.saveBlob("附件/A^B.pdf", new Uint8Array([1, 2]), "application/pdf", null);
          await notes.saveBlob("附件/A.pdf", new Uint8Array([3, 4]), "application/pdf", null);
          const caretDoc = await notes.saveMd({ path: "bl/caret.md", content: "首行\\n引用 ![[A^B.pdf]] 完整", baseRev: 0 }, null);
          const multiDoc = await notes.saveMd({ path: "bl/multi.md", content: "[[unfinished\\n![[A.pdf]]", baseRev: 0 }, null);
          await notes.saveMd({ path: "bl/code.md", content: "\`![[A.pdf]]\`\\n\\\\![[A.pdf]]\\n\`\`\`\\n![[A^B.pdf]]\\n\`\`\`", baseRev: 0 }, null);
          // Simulate v1 legacy note_derived and upgrade via init()
          sql.exec("UPDATE note_derived SET file_links=? WHERE note_id=?", JSON.stringify(["A"]), caretDoc.note.id);
          sql.exec("UPDATE note_derived SET file_links=? WHERE note_id=?", JSON.stringify(["unfinished\\n![[A.pdf"]), multiDoc.note.id);
          sql.exec("DELETE FROM notes_meta WHERE k='note_derived_v'");
          const upgradedNotes = makeNotes(sql, bucket);
          const r3CaretBl = upgradedNotes.backlinks("附件/A^B.pdf");
          const r3ABl = upgradedNotes.backlinks("附件/A.pdf");

          // 9) Round-3 P1-02 in real workerd: 257 pending notes with oldest alpha.md path hit -> identical top-20 mid-backfill vs FTS ready
          const r3Base = 1_700_000_000_000;
          sql.exec(
            "INSERT INTO notes(id,path,path_key,kind,rev,seq,content,size,hash,mtime,created,deleted,title) VALUES('R3-ALPHA','r3/r3alpha.md','r3/r3alpha.md','md',1,5000,'unrelated',9,'h-r3a',?,?,0,'r3alpha')",
            r3Base, r3Base,
          );
          for (let i = 0; i < 256; i++) {
            const p = "r3/" + i + ".md";
            sql.exec(
              "INSERT INTO notes(id,path,path_key,kind,rev,seq,content,size,hash,mtime,created,deleted,title) VALUES(?,?,?,'md',1,?,'r3alpha',7,?,?,?,0,?)",
              "R3-N-" + i, p, p, 5001 + i, "h-r3-" + i, r3Base + 10 + i, r3Base + 10 + i, "N" + i,
            );
          }
          const r3Mid = upgradedNotes.search("r3alpha", 20).map((h) => h.note.id);
          const r3PendingAfterMid = sql.exec("SELECT COUNT(*) n FROM notes_fts_pending").one().n;
          const r3Ready = upgradedNotes.search("r3alpha", 20).map((h) => h.note.id);
          const r3PendingAfterReady = sql.exec("SELECT COUNT(*) n FROM notes_fts_pending").one().n;

          // 10) Round-3 P1-01 in real workerd (128 MB Workers isolate limit!): 180 notes x 768 KiB = 138 MiB > 128 MB!
          //     Both single-char fallback search("q", 20) and FTS search("r3bigtok", 100) must succeed without OOM
          const bigPad = "z".repeat(768 * 1024 - 40);
          this.ctx.storage.transactionSync(() => {
            for (let i = 0; i < 180; i++) {
              const p = "r3big/" + String(i).padStart(3, "0") + ".md";
              const body = "q r3bigtok k" + String(i).padStart(3, "0") + " " + bigPad;
              sql.exec(
                "INSERT INTO notes(id,path,path_key,kind,rev,seq,content,size,hash,mtime,created,deleted,title) VALUES(?,?,?,'md',1,?,?,?,?,?,?,0,?)",
                "R3-BIG-" + i, p, p, 6000 + i, body, body.length, "h-b-" + i, r3Base + 1000 + i, r3Base + 1000 + i, "Big " + i,
              );
            }
          });
          const r3BigSingle = upgradedNotes.search("q", 20);
          const r3BigFts100 = upgradedNotes.search("r3bigtok", 100);

          // 11) Round-4 P1-01 in real workerd: 80 pending notes x 900 KiB mixed CJK + non-BMP emoji
          const r4Eq = "=".repeat(900 * 1024);
          this.ctx.storage.transactionSync(() => {
            for (let i = 0; i < 80; i++) {
              const p = "r4mix/" + String(i).padStart(3, "0") + ".md";
              const body = "中文 𠮷🚀 r4mixtok " + i + "\\n" + r4Eq;
              sql.exec(
                "INSERT INTO notes(id,path,path_key,kind,rev,seq,content,size,hash,mtime,created,deleted,title) VALUES(?,?,?,'md',1,?,?,?,?,?,?,0,?)",
                "R4-MIX-" + i, p, p, 7000 + i, body, body.length, "h-r4m-" + i, r3Base + 2000 + i, r3Base + 2000 + i, "Mix " + i,
              );
            }
          });
          const r4MixPendingBefore = sql.exec("SELECT COUNT(*) n FROM notes_fts_pending").one().n;
          const r4MixFirst = upgradedNotes.search("r4mixtok", 20).map((h) => h.note.id);
          const r4MixPendingAfterFirst = sql.exec("SELECT COUNT(*) n FROM notes_fts_pending").one().n;
          const r4MixEmojiTop = upgradedNotes.search("𠮷🚀", 20)[0]?.note.id;

          // 12) Round-4 P1-02 in real workerd: long frontmatter + H1 titles saved through real saveMd()
          const r4TitlePad = "b".repeat(700 * 1024);
          const r4Lt1 = await upgradedNotes.saveMd({ path: "r4lt/fm.md", content: "---\\ntitle: fm r4lttok " + r4TitlePad + "\\n---\\nqr4 body-fm", baseRev: 0 }, null);
          const r4Lt2 = await upgradedNotes.saveMd({ path: "r4lt/h1.md", content: "# h1 r4lttok " + r4TitlePad + "\\n\\nqr4 body-h1", baseRev: 0 }, null);
          const r4LtHits = upgradedNotes.search("r4lttok", 20).map((h) => h.note.id);
          const r4LtSingle = upgradedNotes.search("qr4", 20).map((h) => h.note.id);

          // 13) Round-4 P2-01 in real workerd: atomic note_derived_v=2 migration rollback under DELETE trigger fault & retry
          sql.exec("UPDATE note_derived SET file_links=? WHERE note_id=?", JSON.stringify(["A"]), caretDoc.note.id);
          sql.exec("DELETE FROM notes_meta WHERE k='note_derived_v'");
          sql.exec("CREATE TRIGGER r4_deny_del BEFORE DELETE ON note_derived BEGIN SELECT RAISE(ABORT, 'r4 del fault'); END;");
          const r4FaultNotes = makeNotes(sql, bucket);
          const r4MetaDuringFault = sql.exec("SELECT v FROM notes_meta WHERE k='note_derived_v'").toArray().length;
          const r4BlDuringFault = r4FaultNotes.backlinks("附件/A^B.pdf").length;
          sql.exec("DROP TRIGGER r4_deny_del;");
          const r4RecoveredNotes = makeNotes(sql, bucket);
          const r4MetaAfterRecovery = sql.exec("SELECT v FROM notes_meta WHERE k='note_derived_v'").one().v;
          const r4BlAfterRecovery = r4RecoveredNotes.backlinks("附件/A^B.pdf").map((x) => ({ id: x.note.id, matches: x.matches }));

          return Response.json({
            ftsTableExists,
            unicodeHits,
            r2BytesMatch,
            searchDuringFtsFail,
            pendingDuringFtsFail,
            searchAfterFtsRecovery,
            pendingAfterFtsRecovery,
            sqliteRollbackThrew,
            rolledBackRow,
            r2ObjectCount: r2Keys.length,
            r2PutFailThrew,
            r2FailedRow,
            midMoveThrew,
            afterRollbackPaths,
            moveCount: moveRes.moved.length,
            afterMovePaths,
            removedCount: removed.length,
            trashHasC,
            hugeTasksJson: hugeDerivedRow.tasks_json,
            hugePageFound: coldPages.some((p) => p.id === hugeSaved.note.id),
            hugeTaskCount: coldTasks.length,
            hugeDiagnostics,
            spaceFtsExists,
            spaceSearchCount: spaceSearch.length,
            versionCountDefault,
            droppedOptIn,
            versionCountOptIn,
            r3CaretBl: r3CaretBl.map((x) => ({ id: x.note.id, matches: x.matches })),
            r3ABl: r3ABl.map((x) => ({ id: x.note.id, matches: x.matches })),
            caretDocId: caretDoc.note.id,
            multiDocId: multiDoc.note.id,
            r3Mid,
            r3PendingAfterMid,
            r3Ready,
            r3PendingAfterReady,
            r3BigSingleCount: r3BigSingle.length,
            r3BigSingleFirst: r3BigSingle[0]?.note.path,
            r3BigSingleSnippetHas179: r3BigSingle[0]?.snippet.includes("k179"),
            r3BigFts100Count: r3BigFts100.length,
            r3BigFts100First: r3BigFts100[0]?.note.path,
            r3BigFts100Last: r3BigFts100[99]?.note.path,
            r4MixFirstCount: r4MixFirst.length,
            r4MixFirstTop: r4MixFirst[0],
            r4MixEmojiTop,
            r4MixPendingBefore,
            r4MixPendingAfterFirst,
            r4LtIds: [r4Lt1.note.id, r4Lt2.note.id],
            r4LtHits,
            r4LtSingle,
            r4MetaDuringFault,
            r4BlDuringFault,
            r4MetaAfterRecovery,
            r4BlAfterRecovery,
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
  assert.deepEqual(res.unicodeHits.alpha, ["项目/青岚方案.md"]);
  assert.deepEqual(res.unicodeHits.cjk, ["项目/青岚方案.md"]);
  assert.deepEqual(res.unicodeHits.eclair, ["u/a.md"]);
  assert.deepEqual(res.unicodeHits.cyrillic, ["u/a.md"]);
  assert.deepEqual(res.unicodeHits.sigma, ["u/a.md"]);
  assert.deepEqual([...res.unicodeHits.dottedI].sort(), ["u/a.md", "u/b.md", "u/d.md"]);
  assert.deepEqual(res.unicodeHits.kelvinKilo, ["u/b.md"]);
  assert.deepEqual(res.unicodeHits.nfd, ["u/c.md"]);
  assert.deepEqual(res.unicodeHits.nfc, ["u/c.md"]);

  assert.equal(res.r2BytesMatch, true, "committed R2 blob must NOT be deleted when FTS5 sync fails");
  assert.deepEqual(res.searchDuringFtsFail, ["附件/青岚合同.pdf"], "search during active FTS failure must fall back and find attachment");
  assert.ok(res.pendingDuringFtsFail > 0, "notes_fts_pending must remain non-empty while FTS write fault is active");
  assert.deepEqual(res.searchAfterFtsRecovery, ["附件/青岚合同.pdf"]);
  assert.equal(res.pendingAfterFtsRecovery, 0, "notes_fts_pending must drain to 0 after FTS fault clears");

  assert.equal(res.sqliteRollbackThrew, true);
  assert.equal(res.rolledBackRow, 0, "SQLite transaction must roll back on insert failure");
  assert.equal(res.r2ObjectCount, 1, "R2 blob from rolled-back SQLite insert must be cleaned up");
  assert.equal(res.r2PutFailThrew, true);
  assert.equal(res.r2FailedRow, 0, "failed R2 put must leave SQLite untouched");

  assert.equal(res.midMoveThrew, true);
  assert.deepEqual(
    res.afterRollbackPaths,
    [
      { path: "dir/a.md", path_key: "dir/a.md" },
      { path: "dir/b.md", path_key: "dir/b.md" },
      { path: "dir/c.md", path_key: "dir/c.md" },
    ],
    "mid-move authoritative failure in real workerd DO must roll back completely with zero NULL path_keys",
  );
  assert.equal(res.moveCount, 3);
  assert.deepEqual(
    res.afterMovePaths,
    [
      { path: "dir2/a.md", path_key: "dir2/a.md", rev: 2 },
      { path: "dir2/b.md", path_key: "dir2/b.md", rev: 2 },
      { path: "dir2/c.md", path_key: "dir2/c.md", rev: 2 },
    ],
    "note_derived UPDATE failure must not interrupt atomic folder move",
  );
  assert.equal(res.removedCount, 1);
  assert.equal(res.trashHasC, 1, "note_derived DELETE failure must not interrupt authoritative delete/trash");

  assert.equal(res.hugeTasksJson, '{"overflow":true}', "40k-task note must store compact overflow sentinel instead of 10 MB row");
  assert.equal(res.hugePageFound, true);
  assert.equal(res.hugeTaskCount, 40_000, "cold-start allTasks() must return all 40,000 tasks without truncation");
  assert.equal(res.hugeDiagnostics.sqliteErrors, 0, "cold-start on overflowed note must not trigger failed SQLite writes");

  assert.equal(res.spaceFtsExists, true, "real workerd DO SQLite must create space_search_fts");
  assert.equal(res.spaceSearchCount, 1);
  assert.equal(res.versionCountDefault, 26, "default config (thinEnabled=false) must preserve all 26 versions even when >20 revs & >24h old");
  assert.ok(res.droppedOptIn > 0 && res.versionCountOptIn === 26 - res.droppedOptIn, "explicit opt-in (thinEnabled=true) must thin eligible old middle drafts");

  assert.deepEqual(res.r3CaretBl, [{ id: res.caretDocId, matches: [{ line: 1, text: "引用 ![[A^B.pdf]] 完整" }] }]);
  assert.deepEqual(res.r3ABl, [{ id: res.multiDocId, matches: [{ line: 1, text: "![[A.pdf]]" }] }]);
  assert.ok(res.r3PendingAfterMid >= 1 && res.r3PendingAfterMid <= 2, `expected 1-2 pending mid-backfill, got ${res.r3PendingAfterMid}`);
  assert.equal(res.r3PendingAfterReady, 0);
  assert.equal(res.r3Ready[0], "R3-ALPHA");
  assert.deepEqual(res.r3Mid, res.r3Ready, "real workerd mid-backfill top-20 must equal FTS-ready top-20");

  assert.equal(res.r3BigSingleCount, 20);
  assert.equal(res.r3BigSingleFirst, "r3big/179.md");
  assert.equal(res.r3BigSingleSnippetHas179, true);
  assert.equal(res.r3BigFts100Count, 100);
  assert.equal(res.r3BigFts100First, "r3big/179.md");
  assert.equal(res.r3BigFts100Last, "r3big/080.md");

  assert.equal(res.r4MixFirstCount, 20);
  assert.equal(res.r4MixFirstTop, "R4-MIX-79");
  assert.equal(res.r4MixEmojiTop, "R4-MIX-79");
  const r4Drained = res.r4MixPendingBefore - res.r4MixPendingAfterFirst;
  assert.ok(r4Drained >= 1 && r4Drained <= 10 && res.r4MixPendingAfterFirst > 0, `real workerd foreground backfill must respect work budget (before=${res.r4MixPendingBefore}, after=${res.r4MixPendingAfterFirst})`);
  assert.deepEqual([...res.r4LtHits].sort(), [...res.r4LtIds].sort());
  assert.deepEqual([...res.r4LtSingle].sort(), [...res.r4LtIds].sort());
  assert.equal(res.r4MetaDuringFault, 0, "failed note_derived DELETE must not mark note_derived_v=2");
  assert.equal(res.r4BlDuringFault, 1, "backlinks must bypass unmigrated note_derived during fault");
  assert.equal(res.r4MetaAfterRecovery, "2", "restarting after fault clears must complete atomic v2 migration");
  assert.deepEqual(res.r4BlAfterRecovery, [{ id: res.caretDocId, matches: [{ line: 1, text: "引用 ![[A^B.pdf]] 完整" }] }]);

  console.log("✓ real workerd Round-4 checks (80x900KiB mixed-CJK/non-BMP backfill, long titles via saveMd, atomic v2 migration) passed");
} finally {
  await mf.dispose();
}
