// Node SQLite experiment only. The ACL flag represents a fixed toy reader.
// FTS has global corpus statistics. Do not use this fixture as an authorization layer.
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { KeywordScorer } from "../../src/memory/retrieval.ts";
const db = new DatabaseSync(":memory:");
const tokenize = (text) => [...new Set(KeywordScorer.tokens(text))];
const size = () =>
  db
    .prepare(
      "SELECT page_count*page_size n FROM pragma_page_count, pragma_page_size",
    )
    .get().n;
const cases = ["HT7289", "采购合同验收", "交货回款"];
db.exec(
  "CREATE TABLE src(id INTEGER PRIMARY KEY, text TEXT, allowed INTEGER); BEGIN",
);
const put = db.prepare("INSERT INTO src VALUES(?,?,?)");
for (let i = 1; i <= 50000; i++) {
  const body = ["交货回款", "研发日报", "采购合同验收", "各地物流", "财务归档"][
    i % 5
  ];
  const code = i === 1 ? "HT7289" : "HT" + (100000 + i);
  put.run(
    i,
    code +
      " " +
      (body + "的负责人需要整理好本年度所有文件备查。")
        .repeat(60)
        .slice(0, 985),
    i === 1 ? 0 : 1,
  );
}
put.run(50001, "HT7289 公开资料", 1);
db.exec("COMMIT");
const before = size(),
  start = performance.now();
db.exec("CREATE VIRTUAL TABLE lex USING fts5(tokens); BEGIN");
const index = db.prepare("INSERT INTO lex(rowid,tokens) VALUES(?,?)");
for (const { id, text } of db.prepare("SELECT * FROM src").iterate())
  index.run(id, tokenize(text).join(" "));
db.exec("COMMIT");
const buildMs = performance.now() - start;
const scan = db.prepare(`SELECT id FROM src WHERE allowed=1 AND NOT EXISTS
(SELECT 1 FROM json_each(?) t WHERE instr(lower(src.text),t.value)=0) ORDER BY id LIMIT 60`);
const search = db.prepare(`SELECT src.id FROM lex JOIN src ON src.id=lex.rowid
WHERE lex MATCH ? AND src.allowed=1 ORDER BY lex.rowid LIMIT 60`);
const rows = [];
for (const q of cases) {
  const words = tokenize(q),
    fts = words.map((w) => '"' + w.replaceAll('"', '""') + '"').join(" AND ");
  const run = (stmt, param) => {
    const times = [];
    let ids;
    for (let i = 0; i < 6; i++) {
      const t = performance.now();
      ids = stmt.all(param).map((x) => x.id);
      if (i) times.push(performance.now() - t);
    }
    return { ids, p50: times.sort((a, b) => a - b)[2] };
  };
  const a = run(scan, JSON.stringify(words)),
    b = run(search, fts);
  assert.deepEqual(b.ids, a.ids);
  assert(b.ids.length && !b.ids.includes(1));
  if (q === cases[0]) assert.deepEqual(b.ids, [50001]);
  rows.push({ q, returned: b.ids.length, scanMs: a.p50, ftsMs: b.p50 });
}
console.log(
  JSON.stringify({
    sqlite: db.prepare("select sqlite_version() v").get().v,
    buildMs,
    indexMiB: (size() - before) / 1048576,
    rows,
  }),
);
