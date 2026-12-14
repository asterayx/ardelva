// Disk-backed adapter. Avoid materializing org vector scans into JS arrays.
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";

export function open(path, readOnly = false, reuse = false) {
  const db = new DatabaseSync(path, {readOnly});
  db.exec("PRAGMA cache_size=-16384");
  // Optional, for the sequential, fixed-query partition probe only.
  // Cache prepared statements, never bound results or permissions.
  const prepared = new Map();
  const stats = { statements: 0, deliveredRows: 0 };
  const sql = {
    exec(query,...args) {
      stats.statements++;
      if (!args.length && /^\s*CREATE\b/i.test(query)) {
        db.exec(query);
        query = "SELECT 1 WHERE 0";
      }
      const stmt = prepared.get(query) ?? db.prepare(query);
      if (reuse && prepared.size < 32) prepared.set(query,stmt);
      const values = args.map(v => v instanceof ArrayBuffer ? new Uint8Array(v) :
        typeof v === "boolean" ? Number(v) : v ?? null);
      if (!stmt.columns().length) {
        stmt.run(...values);
        return;
      }
      function *rows() {
        for (const row of stmt.iterate(...values)) {
          stats.deliveredRows++;
          for (const key in row) {
            const blob = row[key];
            if (blob instanceof Uint8Array) {
              row[key] = blob.byteOffset || blob.byteLength !== blob.buffer.byteLength
                ? blob.slice().buffer : blob.buffer;
            }
          }
          yield row;
        }
      }
      return { [Symbol.iterator]: rows, toArray: () => [...rows()],
        one() { const a = [...rows()]; assert.equal(a.length,1); return a[0]; } };
    },
  };
  return {db,sql,stats};
}
