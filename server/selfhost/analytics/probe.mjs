// Isolated storage feasibility / sustained load probe. Use a fresh path.
import { DatabaseSync } from "node:sqlite";
import { statSync, existsSync } from "node:fs";
const [, , file, duration = 0, count = 1200000] = process.argv;
if (!file || existsSync(file)) throw Error("Supply an unused SQLite path");
const db = new DatabaseSync(file);
const start = performance.now();
db.exec(
  "pragma temp_store=file; create table sales(id integer primary key, country text, amount integer, date text) strict",
);
const insert = db.prepare("insert into sales values(?,?,?,?)");
for (let i = 1; i <= Number(count); i++) {
  if (i % 5000 === 1) db.exec("begin");
  insert.run(i, "C" + (i % 50), i % 10000, "2025-01-01");
  if (i % 5000 === 0 || i === Number(count)) db.exec("commit");
}
const built = performance.now();
console.log({ importMs: built - start, bytes: statSync(file).size });
db.exec("create index idx on sales(country,amount)");
const ready = performance.now();
console.log({
  indexMs: ready - built,
  bytes: statSync(file).size,
  sqlite: db.prepare("select sqlite_version()").get(),
});
const queries = [
  "select * from sales limit 50",
  "select * from sales limit 50 offset " + (count - 50),
  "select count(*),sum(amount) from sales",
  "select country,sum(amount) from sales group by country limit 51",
].map((q) => db.prepare(q));
const samples = queries.map(() => []);
let n = 0;
do {
  for (const [i, q] of queries.entries()) {
    const t = performance.now();
    const rows = q.all();
    if (i === 2 && rows[0]["count(*)"] !== Number(count)) throw Error("count mismatch");
    samples[i].push(performance.now() - t);
  }
  if (++n === 1 || n % 500 === 0)
    console.log(
      n,
      performance.now() - ready,
      process.resourceUsage().maxRSS,
      samples.map((s) => s.at(-1)),
    );
} while (performance.now() - ready < duration * 1000);
console.log({
  n,
  ms: performance.now() - ready,
  cpu: process.cpuUsage(),
  peakKiB: process.resourceUsage().maxRSS,
});
for (const a of samples)
  console.log([0.5, 0.95, 0.99].map((p) => a.sort((x, y) => x - y)[Math.ceil(n * p) - 1]));
db.close();
