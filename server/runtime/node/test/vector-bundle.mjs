// Run from /app or dist/vps via node --input-type=module -e.
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { vectorSearch } from "./vector-search.mjs";

const dir=mkdtempSync(join(tmpdir(),"vector-bundle-"));
const file=join(dir,"fixture.db");
const db=new DatabaseSync(file);
const pool=vectorSearch(1024*1024,2);
try{
  db.exec(`CREATE TABLE team_generation(singleton INTEGER,version INTEGER);
    CREATE TABLE team_metadata_epoch(singleton INTEGER,nonce TEXT);
    INSERT INTO team_generation VALUES(1,1);
    INSERT INTO team_metadata_epoch VALUES(1,'test');
    CREATE TABLE vectors(id TEXT,space TEXT,signature TEXT,vector BLOB)`);
  const insert=db.prepare("INSERT INTO vectors VALUES(?,?,'current',?)");
  for(let n=1;n<=66;n++)insert.run("item-"+n,n===66?"private":"open",Float32Array.of(n,1));
  const source="SELECT rowid,id,space,vector FROM vectors WHERE signature=? AND rowid % ? = ? ORDER BY rowid";
  const results=await Promise.all([1,-1,2,-2,3,-3,4,-4,5].map(x=>pool.search(file,{
    query:Float32Array.of(x,1),rooms:["open"],denied:["item-65"],source,
    signal:new AbortController().signal,signature:"current",stamp:"test:1"
  })));
  assert.ok(results.every(r=>r?.exact&&r.hits.length===36));
  assert.deepEqual(results.map(r=>r.hits[0].rowid),[64,1,64,1,64,1,64,1,64]);
}finally{
  await pool.close();
  db.close();
  rmSync(dir,{recursive:true,force:true});
}
