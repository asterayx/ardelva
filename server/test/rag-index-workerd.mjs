// Bundle the production SQLite implementation into a local DO. No external
// deployment, persistence, model requests, or network input.
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import assert from "node:assert/strict";

const {outputFiles}=await build({
  bundle:true,write:false,format:"esm",external:["cloudflare:*","node:*"],
  stdin:{resolveDir:process.cwd(),contents:`
    import {DurableObject} from "cloudflare:workers";
    import {initKnowledge, materialize} from "./src/org/knowledgeIndex";
    import {candidates} from "./src/org/knowledge";
    export class IndexTest extends DurableObject {
      async fetch() {
        const db=this.ctx.storage.sql;
        db.exec("CREATE TABLE spaces(id TEXT PRIMARY KEY,name TEXT,archived INTEGER);"+
          "CREATE TABLE space_items(id TEXT PRIMARY KEY,space TEXT,kind TEXT,rev INTEGER,title TEXT,deleted INTEGER,extra TEXT,modified INTEGER);"+
          "CREATE TABLE space_versions(item TEXT,rev INTEGER,text TEXT);"+
          "CREATE TABLE document_access(item TEXT PRIMARY KEY,inherit INTEGER);"+
          "CREATE TABLE document_grants(item TEXT,subject TEXT);"+
          "INSERT INTO spaces VALUES('a','甲',0)");
        initKnowledge(db);
        this.ctx.storage.transactionSync(()=>{
          for(let i=0;i<60;i++){
            db.exec("INSERT INTO space_items VALUES(?,'a','note',1,'采购',0,'{}',1)",String(i));
            materialize(db,String(i),1,i===31 ? "采购 ABC-78x" : "采购 ABC-78X");
          }
        });
        const visible=(denied=[])=>candidates(db,["a"],"采购 ABC-78x",denied).docs;
        const before=visible()[0].id;
        const restricted=visible(["31"]).some(row=>row.id==="31");
        db.exec("UPDATE space_items SET deleted=1 WHERE id='31'");
        return Response.json({before,restricted,deleted:visible().some(row=>row.id==="31")});
      }
    }
    export default {fetch(req,env){return env.TEST.getByName("probe").fetch(req)}}
  `},
});
const mf=new Miniflare(convertV4MiniflareOptions({
  cf:false,modules:true,compatibilityDate:"2026-11-01",compatibilityFlags:["nodejs_compat"],
  durableObjects:{TEST:{className:"IndexTest",useSQLite:true}},script:outputFiles[0].text,
}));
try{
  const response=await mf.dispatchFetch("http://localhost/");
  assert.equal(response.status,200);
  const result=await response.json();
  console.log(JSON.stringify(result));
  assert.deepEqual(result,{before:"31",restricted:false,deleted:false});
}finally{await mf.dispose()}
