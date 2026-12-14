import test from "node:test";
import assert from "node:assert/strict";
import {deviceRequest} from "../src/device";
import {fakeSql} from "./memory-helpers";
import {localFolderTools, noteTools} from "../src/notes/tools";
import {NotesService} from "../src/notes";

test("device import creates local tables; folder operations are bounded, idempotent and follow stable IDs", async()=>{
  const sql=fakeSql(), data=new Map<string,Uint8Array>();
  const bucket={put:async(k:string,v:Uint8Array)=>{data.set(k,v);},get:async(k:string)=>{
    const v=data.get(k);return v?{arrayBuffer:async()=>v.slice().buffer,text:async()=>new TextDecoder().decode(v),body:new Blob([v as BlobPart]).stream(),httpMetadata:{}}:null;
  },delete:async(k:string)=>{data.delete(k);}} as unknown as R2Bucket;
  const request=async(method:string,path:string,body?:unknown)=>deviceRequest(new Request("https://device"+path,{method,body:body===undefined?undefined:body instanceof Uint8Array?body as BodyInit:JSON.stringify(body)}),sql,bucket,()=>{},"Asia/Shanghai");
  const json=async(method:string,path:string,body?:unknown)=>{
    const r=await request(method,path,body);assert.equal(r.status,200,await r.clone().text());return r.json<any>();
  };
  const imported=await json("POST","/notes/import?name=sales.csv&folder=Inbox",new TextEncoder().encode("Name,Amount\nAlice,12\nBob,34"));
  assert.equal(imported.tables.length,1);
  const table=await json("GET","/tables/"+imported.tables[0].id);
  assert.ok(table);
  const all=await json("GET","/notes");
  const entry=all.changes.find((n:any)=>n.path===imported.root);
  assert.match((await json("GET","/notes/file?id="+entry.id)).content,/"tableId"/);
  const folder=(await json("POST","/notes/dir",{path:"Inbox"})).note;
  const endpoint="/notes/_folder?id="+folder.id;
  await json("PUT","/notes/file",{path:"Other/secret.md",baseRev:0,content:"outside-secret"});
  let sequence=0;
  const call=(name:string,args:Record<string,unknown>,receipt=(++sequence).toString(16).padStart(64,"0"))=>request("POST",endpoint,{name,args,receipt});
  const read=await json("GET",endpoint); assert.match(read.text,/Inbox/); assert.doesNotMatch(read.text,/outside-secret/);
  for(const args of [{path:"Other/secret.md"},{path:"Inbox/../Other/secret.md"},{path:"Inbox/secret.md"}])assert.ok((await call("note_read",args)).status>=400);
  assert.equal((await call("note_create",{path:"Other/new.md",content:"bad"})).status,403);
  assert.equal((await call("note_create",{path:"Inbox/new.md",content:"initial"})).status,200);
  const receipt="a".repeat(64);
  for(let i=0;i<2;i++)assert.equal((await call("note_append",{path:"Inbox/new.md",content:"once"},receipt)).status,200);
  const rows=await json("GET","/notes");const note=rows.changes.find((n:any)=>n.path==="Inbox/new.md");
  assert.equal(((await json("GET","/notes/file?id="+note.id)).content.match(/once/g)||[]).length,1);
  assert.equal((await call("note_move",{path:"Inbox/new.md",to:"Other/new.md"})).status,403);
  assert.equal((await call("note_move",{path:"Inbox/new.md",to:"Inbox/renamed.md"})).status,200);
  await json("POST","/notes/move",{id:folder.id,to:"Archive"});
  assert.match((await json("GET",endpoint)).text,/Archive/);
  assert.equal((await call("note_read",{path:"Inbox/renamed.md"})).status,403);
  assert.equal((await call("note_read",{path:"Archive/renamed.md"})).status,200);
  await json("DELETE","/notes/file?id="+folder.id);
  assert.equal((await request("GET",endpoint)).status,404);
  const tools=localFolderTools(noteTools({} as NotesService));
  assert.equal(tools.length,7);
  assert.ok(tools.every(t=>t.where==="client" && !t.run));
  assert.ok(tools.find(t=>t.name==="folder_note_edit")!.needsApproval!({}));
});
