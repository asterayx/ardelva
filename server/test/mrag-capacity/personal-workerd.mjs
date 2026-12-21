// Local SQLite DO compatibility check, no credentials or external network.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { fileURLToPath } from "node:url";

const {outputFiles} = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL(".",import.meta.url)),
    contents: `
      import { DurableObject } from "cloudflare:workers";
      import { MemoryDB } from "../../src/memory/db.ts";
      import { seed, createQuery, fixtureSignature } from "./fixture.mjs";
      export class Reader extends DurableObject {
        async fetch(req) {
          const sql = this.ctx.storage.sql;
          const db = new MemoryDB(sql);
          const path = new URL(req.url).pathname;
          if (path === "/start") {
            this.ctx.storage.transactionSync(()=>seed(sql,"personal",0,1000));
            this.query = createQuery(sql,"personal",1000,false,false,true);
            this.candidates = db.candidates;
          }
          if (path === "/update") {
            const vector = new Float32Array(1024);
            vector[1023] = 1;
            db.setChunkVector("c2",vector,fixtureSignature("personal"));
          }
          if (path === "/delete") db.deleteChunks("s2","note");
          const found = await this.query(0);
          const q = new Float32Array(1024);
          q[1023]=1;
          const rows = this.candidates.vectors(q,fixtureSignature("personal"),"documents",null,true);
          return Response.json({path,...found,tailRows:rows.map(r=>r.row),bytes:sql.databaseSize});
        }
      }
      export default {fetch(req,env){return env.TEST.getByName("synthetic").fetch(req)}};
    `,
  },
  bundle:true,write:false,platform:"neutral",format:"esm",mainFields:["module","main"],
  external:["cloudflare:*","node:*"],
});
const mf = new Miniflare(convertV4MiniflareOptions({
  cf:false,modules:true,compatibilityDate:"2026-11-01",compatibilityFlags:["nodejs_compat"],
  durableObjects:{TEST:{className:"Reader",useSQLite:true}},script:outputFiles[0].text,
  outboundService:()=>new Response("disabled",{status:403}),
}));
try {
  for (const path of ["/start","/update","/delete"]) {
    const response = await mf.dispatchFetch("http://localhost"+path);
    if (!response.ok) throw Error((await response.text()).slice(0,500));
    const r = await response.json();
    assert.equal(r.found,true);
    assert.equal(r.partial,false);
    assert.deepEqual(r.tailRows,path==="/update"?[3]:[]);
    console.log(JSON.stringify({runtime:"local-miniflare",size:1000,...r}));
  }
} finally { await mf.dispose(); }
