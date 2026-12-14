// Local workerd and SQLite Durable Object only. No deployment, persistent data or gateway.
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import assert from "node:assert/strict";
const mf = new Miniflare(
  convertV4MiniflareOptions({
    cf: false,
    modules: true,
    compatibilityDate: "2026-11-01",
    durableObjects: { TEST: { className: "IndexTest", useSQLite: true } },
    script: `
import {DurableObject} from 'cloudflare:workers';
export class IndexTest extends DurableObject {
 async fetch(){
  const db=this.ctx.storage.sql
  db.exec("CREATE VIRTUAL TABLE lex USING fts5(tokens)")
  db.exec("CREATE TABLE visible(id INTEGER PRIMARY KEY)")
  db.exec("INSERT INTO lex(rowid,tokens) VALUES(1,'合同 采购 HT7289'),(2,'采购 合同 HT7289'),(3,'回款')")
  db.exec("INSERT INTO visible VALUES(2),(3)")
  const find=()=>db.exec("SELECT lex.rowid AS id FROM lex JOIN visible v ON v.id=lex.rowid WHERE lex MATCH ? ORDER BY lex.rowid LIMIT 60",'"采购" AND "HT7289"').toArray()
  const before=find()
  db.exec("DELETE FROM visible WHERE id=2")
  const revoked=find()
  db.exec("DELETE FROM lex WHERE rowid=2")
  db.exec("INSERT INTO visible VALUES(2)")
  return Response.json({before,revoked,deleted:find()})
 }
}
export default {fetch(req,env){return env.TEST.getByName('test').fetch(req)}}`,
  }),
);
try {
  const res = await mf.dispatchFetch("http://localhost/");
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.deepEqual(out, { before: [{ id: 2 }], revoked: [], deleted: [] });
  console.log(JSON.stringify(out));
} finally {
  await mf.dispose();
}
