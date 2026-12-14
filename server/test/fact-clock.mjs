// Ensure the SQL clock used to validate lifetimes agrees with the Worker's clock.
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import assert from "node:assert/strict";
const mf = new Miniflare(convertV4MiniflareOptions({
  cf: false,
  modules: true,
  compatibilityDate: "2026-11-01",
  durableObjects: { TEST: { className: "Clock", useSQLite: true } },
  script: `
    import {DurableObject} from 'cloudflare:workers';
    export class Clock extends DurableObject {
      async fetch() {
        const db = this.ctx.storage.sql;
        db.exec("CREATE VIEW IF NOT EXISTS clock AS SELECT unixepoch('now','subsec') * 1000 AS ms");
        return Response.json({sql:db.exec("SELECT ms FROM clock").one().ms,worker:Date.now()});
      }
    }
    export default {fetch(req,env){return env.TEST.getByName('clock').fetch(req)}}
  `,
}));
try {
  const res=await mf.dispatchFetch("http://localhost/");
  assert.equal(res.status,200);
  const result=await res.json();
  console.log(result);
  assert.ok(Math.abs(result.sql-result.worker)<100);
} finally {
  await mf.dispose();
}
