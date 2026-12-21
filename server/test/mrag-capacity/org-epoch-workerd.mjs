// Validate the previous worker's positional insert and nested epoch triggers
// against workerd SQLite. Only synthetic local Durable Object data is used.
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import assert from "node:assert/strict";

const {outputFiles}=await build({
  bundle:true,write:false,format:"esm",external:["cloudflare:*","node:*"],
  stdin:{resolveDir:process.cwd(),contents:`
    import {DurableObject} from "cloudflare:workers";
    import {initKnowledge,indexGeneration,metadataStamp} from "./src/org/knowledgeIndex";
    export class Epoch extends DurableObject {
      async fetch() {
        const db=this.ctx.storage.sql;
        db.exec("CREATE TABLE spaces(id TEXT PRIMARY KEY,name TEXT,archived INTEGER);"+
          "CREATE TABLE space_items(id TEXT PRIMARY KEY,space TEXT,kind TEXT,rev INTEGER,title TEXT,deleted INTEGER,extra TEXT,modified INTEGER);"+
          "CREATE TABLE space_versions(item TEXT,rev INTEGER,text TEXT);"+
          "CREATE TABLE document_access(item TEXT PRIMARY KEY,inherit INTEGER);"+
          "CREATE TABLE document_grants(item TEXT,subject TEXT);"+
          "CREATE TABLE team_generation(singleton INTEGER PRIMARY KEY,version INTEGER NOT NULL,deadline INTEGER,cursor INTEGER);"+
          "INSERT INTO team_generation VALUES(1,1,0,NULL)");
        initKnowledge(db);
        const oldInsert=()=>db.exec("INSERT OR IGNORE INTO team_generation VALUES(1,1,0,CASE WHEN EXISTS(SELECT 1 FROM team_passages) THEN 0 END)");
        oldInsert();
        const epoch=indexGeneration(db), initial=metadataStamp(db);
        let attempted, attemptedVersion;
        try {
          this.ctx.storage.transactionSync(()=>{
            db.exec("INSERT INTO document_grants VALUES('synthetic','alice')");
            attempted=metadataStamp(db);
            attemptedVersion=indexGeneration(db);
            throw Error("test rollback");
          });
        } catch(error) { if(error.message!=="test rollback")throw error; }
        const rollback=metadataStamp(db)===initial && indexGeneration(db)===epoch;
        db.exec("INSERT INTO document_grants VALUES('synthetic','bob')");
        const replay=!!attempted && attemptedVersion===indexGeneration(db)
          && attempted!==initial && metadataStamp(db)!==attempted;
        oldInsert();
        initKnowledge(db);
        oldInsert();
        const columns=db.exec("PRAGMA table_info(team_generation)").toArray().length;
        return Response.json({columns,rollback,replay});
      }
    }
    export default {fetch(req,env){return env.TEST.getByName("synthetic").fetch(req)}}
  `},
});
const mf=new Miniflare(convertV4MiniflareOptions({
  cf:false,modules:true,compatibilityDate:"2026-11-01",compatibilityFlags:["nodejs_compat"],
  durableObjects:{TEST:{className:"Epoch",useSQLite:true}},script:outputFiles[0].text,
}));
try{
  const response=await mf.dispatchFetch("http://localhost/");
  assert.equal(response.status,200);
  const result=await response.json();
  assert.deepEqual(result,{columns:4,rollback:true,replay:true});
  console.log(JSON.stringify(result));
}finally{await mf.dispose()}
