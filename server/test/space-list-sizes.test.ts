import assert from "node:assert/strict";
import { test } from "node:test";
import { Spaces } from "../src/org/spaces";
import type { SpaceData } from "../src/org/spaceTypes";
import { fakeSql } from "./memory-helpers";

test("space file list returns current byte lengths only on request, with normal access checks", () => {
  const db = fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('owner','甲','active'),('reader','乙','active')");
  const spaces = new Spaces(db, () => {}, true);
  db.exec("INSERT INTO spaces VALUES('space','销售','owner',0,1)");
  db.exec("INSERT INTO space_grants VALUES('space','u:reader','reader')");
  for (const [id, kind] of [["doc","note"], ["empty","note"], ["table","table"], ["old","file"], ["new","file"], ["removed","note"], ["hidden","note"]]) {
    db.exec("INSERT INTO space_items VALUES('space',?,?,?,2,'reader',100,?,'{}')", id, id, kind, Number(id === "removed"));
    db.exec("INSERT INTO space_versions VALUES(?,1,'previous','owner',1),(?,2,?,'reader',100)", id, id, id === "empty" ? "" : "文档📂");
  }
  db.exec("INSERT INTO document_access VALUES('hidden',1,0)");
  db.exec("INSERT INTO space_files VALUES('new',-1,'1035'),('old',0,'YWJj'),('old',4,'eA==')");
  const list = (sizes?: boolean) => spaces.run("reader", "GET", ["spaces","space"], { sizes }) as SpaceData;
  assert.ok(list().items.every(i => !("size" in i)));
  const result = list(true);
  assert.deepEqual(Object.fromEntries(result.items.map(i => [i.id, i.size])), {
    doc: 10, empty: 0, table: null, old: 4, new: 1035,
  });
  assert.equal(result.people.find(person => person.id === result.owner)?.name, "甲");
});
