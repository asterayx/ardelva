// Isolated synthetic component probes. No HTTP connection, credentials or actual users.
import assert from "node:assert/strict";
import { complete } from "../../src/assist.ts";
import { emptyConfig } from "../../src/types.ts";
import { Spaces } from "../../src/org/spaces.ts";
import { SpaceError } from "../../src/org/spaceError.ts";
import { candidates } from "../../src/org/knowledge.ts";
import { initKnowledge } from "../../src/org/knowledgeIndex.ts";
import { fakeSql } from "../memory-helpers.ts";

const db = fakeSql();
db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
  CREATE TABLE groups(id TEXT PRIMARY KEY);
  CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
db.exec(`INSERT INTO members VALUES('owner','负责人','active'),('peer','同事','active');`);
const spaces = new Spaces(db, () => {}, true);
initKnowledge(db);
db.exec(`INSERT INTO spaces VALUES('room','采购','owner',0,1);`);
db.exec(`INSERT INTO space_grants VALUES('room','u:peer','commenter');`);
const run = (op, id, body, actor = "owner", method = "POST") =>
  spaces.run(actor, method, ["spaces","room",op,id], body, ["context","evidence","answer"].includes(op));
const text = "蓝杉合同";
const chat = run("create", "", {kind:"chat", title:"讨论", text:""}).id;
const marker = "CEDAR712";
const id = run("create", "", {kind:"memory", title:text, text:text + " " + marker}).id;
const context = actor => run("context", chat, {text}, actor);
function read(actor) {
  const {docs} = candidates(db, spaces.knowledgeRooms(actor,false,"room","current",[]),
    text, spaces.hidden(actor));
  let evidence = null;
  try {
    const result = run("evidence",chat,{mode:"knowledge",question:text,sources:[{space:"room",id}]},actor);
    assert.equal(result.sources.length,1);
    evidence = result.sources[0].version;
  } catch (e) {
    if (!(e instanceof SpaceError && e.status === 403)) throw e;
  }
  return [docs.find(d => d.id === id)?.rev ?? null,
    context(actor).sourceRevisions.find(([item]) => item === id)?.[1] ?? null, evidence];
}
const hidden = [null,null,null];
const lifecycle = {draft:read("peer")};
assert.deepEqual(lifecycle.draft,hidden);
run("approve",id,{rev:1});
lifecycle.approved = read("peer");
assert.deepEqual(lifecycle.approved,[2,2,2]);
run("delete",id,{rev:2});
lifecycle.deleted = read("peer");
assert.deepEqual(lifecycle.deleted,hidden);
run("restore",id,{rev:3});
lifecycle.restored = read("peer");
const restoredApproval = !!run("detail",id,{},"owner","GET").approved;
// Make the audience probe independent of the restore policy.
const other = run("create","",{kind:"memory",title:"蓝杉单号",text:"合成单号 FIR859"}).id;
run("approve",other,{rev:1});
run("documentAccess",other,{inherit:false,version:0,rules:[]});
assert.ok(spaces.hidden("peer").includes(other));
assert.ok(!context("peer").sources.some(s=>s.text.includes("FIR859")));
const before = context("owner");
const selected = before.sources.some(s=>s.text.includes("FIR859"));
let published = false;
if (selected) {
  try {
    run("answer",chat,{text,version:before.version,sourceRevisions:before.sourceRevisions,
      answer:"合成单号 FIR859"});
    published = true;
  } catch (e) {
    if (!(e instanceof SpaceError && [403,409].includes(e.status))) throw e;
  }
}
function visible() {
  return {
    search:run("search","",{query:"FIR859"},"peer").some(d=>d.id===chat),
    detail:run("detail",chat,{},"peer","GET").comments.some(c=>c.text.includes("FIR859")),
    descriptor:run("descriptor",chat,{},"peer","GET").content.includes("FIR859"),
    thread:context("peer").thread.some(c=>c.text.includes("FIR859")),
  };
}
const restricted = visible();
run("approve",other,{rev:2});
const withdrawn = visible();

// Simulate losing document access during the await for a provider credential.
const events = [];
const original = globalThis.fetch;
let allowed = true;
try {
  globalThis.fetch = async (_url, options) => {
    assert.ok(options.body.includes(marker));
    events.push(allowed ? "allowed-send" : "revoked-send");
    return Response.json({error:{message:"unsupported thinking_token_budget"}},{status:422});
  };
  const deps = {
    config:()=>({...emptyConfig(),providers:[{id:"m",model:"inkling-2-small",stream:true,
      baseURL:"https://example.invalid/v1",format:"openai",extraHeaders:"",authStyle:"bearer"}]}),
    secret:async()=>{ allowed=false; events.push("revoke"); return ""; },
  };
  await assert.rejects(complete(deps,{label:"RAG",system:"合成",user:marker,effort:"low",
    directLookup:async()=>{ events.push("verify"); if (!allowed) throw Error("revoked"); }},
    ()=>{},new AbortController().signal),/revoked/);
} finally {
  globalThis.fetch = original;
}
assert.equal(events.at(-1),"verify");
const failures = [];
if (restoredApproval || lifecycle.restored.some(v=>v!==null)) failures.push("restore-without-review");
if (selected || [restricted,withdrawn].some(r=>Object.values(r).some(Boolean))) failures.push("shared-audience");
if (events.includes("revoked-send")) failures.push("first-send");
console.log(JSON.stringify({order:["candidates","context","evidence"],lifecycle,
  restoredApproval,selected,published,restricted,withdrawn,events,failures},null,2));
if (process.argv.includes("--strict")) assert.deepEqual(failures,[]);
