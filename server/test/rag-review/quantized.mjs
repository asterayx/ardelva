import { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
const db = new DatabaseSync(":memory:");
db.exec(
  "create table v(i integer primary key,x blob);create table p(d integer,idx integer,b blob,primary key(d,idx))",
);
const N = 50000,
  dims = [256, 512, 1024],
  B = 256,
  K = 256;
const put = db.prepare("insert into v values(?,?)"),
  page = db.prepare("insert into p values(?,?,?)");
let seed = 73;
function rnd() {
  seed = (Math.imul(1664525, seed) + 1013904223) | 0;
  return (seed >>> 0) / 4294967296 - 0.5;
}
function arr() {
  const a = new Float32Array(1024);
  let z = 0;
  for (let j = 0; j < a.length; j++) {
    a[j] = rnd();
    z += a[j] * a[j];
  }
  z = 1 / Math.sqrt(z);
  for (let j = 0; j < a.length; j++) a[j] *= z;
  return a;
}
db.exec("begin");
for (let base = 0; base < N; base += B) {
  const l = Math.min(B, N - base),
    blocks = dims.map((d) => new Int8Array(d * l));
  for (let i = 0; i < l; i++) {
    const a = arr();
    put.run(base + i, new Uint8Array(a.buffer));
    for (const [k, d] of dims.entries()) {
      let z = 0;
      for (let j = 0; j < d; j++) z += a[j] * a[j];
      const f = 1000 / Math.sqrt(z);
      for (let j = 0; j < d; j++)
        blocks[k][i * d + j] = Math.max(
          -127,
          Math.min(127, Math.round(f * a[j])),
        );
    }
  }
  dims.forEach((d, k) => page.run(d, base, blocks[k]));
}
db.exec("commit");
const read = db.prepare("select idx,b from p where d=? order by idx");
const get = db.prepare(
  "select i,x from v where i in (select value from json_each(?))",
);
function query(buf, q, d) {
  const scores = new Float32Array(N),
    ids = new Uint32Array(N);
  for (let i = 0; i < N; i++) {
    let s = 0;
    for (let j = 0; j < d; j++) s += q[j] * buf[i * d + j];
    scores[i] = s;
    ids[i] = i;
  }
  const best = Array.from(
    ids.sort((a, b) => scores[b] - scores[a]).subarray(0, K),
  );
  let res = -Infinity;
  for (const r of get.iterate(JSON.stringify(best))) {
    const a = new Float32Array(r.x.buffer, r.x.byteOffset, 1024);
    let s = 0;
    for (let j = 0; j < 1024; j++) s += q[j] * a[j];
    res = Math.max(s, res);
  }
  return res;
}
for (const d of dims) {
  const t = performance.now(),
    buf = new Int8Array(N * d);
  for (const { idx, b } of read.iterate(d))
    buf.set(new Int8Array(b.buffer, b.byteOffset, b.length), idx * d);
  const cold = performance.now() - t,
    ds = [];
  for (let k = 0; k < 35; k++) {
    const q = arr(),
      t = performance.now();
    if (!Number.isFinite(query(buf, q, d))) throw Error("invalid");
    if (k >= 5) ds.push(performance.now() - t);
  }
  ds.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      N,
      d,
      coldMs: cold,
      MiB: buf.byteLength / 1048576,
      p50Ms: ds[14],
      p95Ms: ds[28],
    }),
  );
}
