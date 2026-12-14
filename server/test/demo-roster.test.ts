import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fakeSql } from "./memory-helpers";
import { applyDemoNames, demoContacts } from "../src/org/demoRoster";
import { syncDirectoryNotes } from "../src/org/directoryNotes";

const org = "o-3km0zd39qgzpuo6cy82u";
const env = { DEMO_SSO: "on", ORG_SINGLE: "on" };

test("only the showcase organization can use the synthetic directory", () => {
  assert.equal(demoContacts({}, org), undefined);
  assert.equal(demoContacts({ DEMO_SSO: "on" }, org), undefined);
  assert.equal(demoContacts({ ORG_SINGLE: "on" }, org), undefined);
  assert.equal(demoContacts(env, "another-organization"), undefined);
  const roster = demoContacts(env, org)!;
  const ids = Object.values(JSON.parse(readFileSync(new URL("../demo/verifiers.json", import.meta.url),"utf8")));
  assert.deepEqual([...roster.keys()].sort(), ids.sort());
  assert.equal(new Set([...roster.values()].map(p => p.name)).size, 30);
  assert.equal(new Set([...roster.values()].map(p => p.email)).size, 30);
  for (const p of roster.values()) assert.match(p.email, /^[a-z.]+@xinglan\.example$/);
});

test("upgrade the existing directory in place without publishing login addresses", () => {
  const db = fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT, name TEXT, email TEXT, status TEXT);
    CREATE TABLE groups(id TEXT,name TEXT);
    CREATE TABLE team_tree(child TEXT,parent TEXT);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);
    CREATE TABLE spaces(id TEXT,owner TEXT);
    CREATE TABLE space_categories(space TEXT,category TEXT);
    CREATE TABLE space_items(space TEXT,id TEXT,title TEXT,kind TEXT,rev INTEGER,author TEXT,modified INTEGER,deleted INTEGER,extra TEXT);
    CREATE TABLE space_versions(item TEXT,rev INTEGER,text TEXT,author TEXT,modified INTEGER);
    CREATE TABLE space_rows(item TEXT,id TEXT,owner TEXT,data TEXT,deleted INTEGER,PRIMARY KEY(item,id));
    CREATE TABLE space_tables(item TEXT PRIMARY KEY,config TEXT,generation INTEGER DEFAULT 0,bytes INTEGER);
    CREATE TABLE kv(key TEXT,value TEXT);
    INSERT INTO spaces VALUES('common','demo-owner');
    INSERT INTO space_categories VALUES('common','common');
    INSERT INTO members VALUES('other','Visitor','private@example.org','active'),('sales-01',NULL,NULL,'active');
    INSERT INTO groups VALUES('sales','销售');
    INSERT INTO group_members VALUES('sales-01','sales');`);
  const read = () => db.exec<{id:string;rev:number;config:string;data:string}>(
    "SELECT i.id,i.rev,t.config,r.data FROM space_items i JOIN space_tables t ON i.id=t.item JOIN space_rows r ON i.id=r.item WHERE r.id='p:sales-01'").one();
  syncDirectoryNotes(db);
  const before = read();
  assert.ok(!before.config.includes("demoEmail"));
  const roster = demoContacts(env, org)!;
  applyDemoNames(db, roster);
  syncDirectoryNotes(db, roster);
  const after = read();
  assert.equal(after.id,before.id);
  assert.equal(JSON.parse(after.config).fields.at(-1).id,"demoEmail");
  assert.deepEqual(JSON.parse(after.data).cells,{name:"陈晚",teams:'["d:sales"]',path:"销售",demoEmail:"chen.wan@xinglan.example"});
  assert.doesNotMatch(JSON.stringify(db.exec("SELECT * FROM space_rows").toArray()), /private@example/);
  assert.equal(db.exec("SELECT email FROM members WHERE user_id='sales-01'").one().email,null);
  applyDemoNames(db, roster);
  syncDirectoryNotes(db, roster);
  assert.deepEqual(read(),after);
});
