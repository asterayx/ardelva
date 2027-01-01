// 企业检索命中表格：大表的显示文字有缓存（teamEngine.hasMatch），表格一改检索结果必须立刻跟着变
// 运行：npx tsx --test test/space-search-tables.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { Spaces } from "../src/org/spaces";

function setup() {
  const db = fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('owner','甲','active')");
  const spaces = new Spaces(db, () => {}, true);
  db.exec("INSERT INTO spaces VALUES('space','销售','owner',0,1)");
  const run = (op: string, item: string, body: Record<string, unknown>) => spaces.run("owner", "POST", ["spaces", "space", op, item], body, false);
  const table = (run("create", "", { kind: "table", title: "客户", fields: ["客户", "城市", { name: "金额", type: "number" }] }) as { id: string }).id;
  const fields = (run("page", table, {}) as { fields: { id: string }[] }).fields.map((f) => f.id);
  const search = (q: string) => (spaces.run("owner", "POST", ["spaces", "search", "", ""], { query: q }, false) as { item: { id: string } }[])
    .some((h) => h.item.id === table);
  const rows = () => (run("page", table, {}) as { rows: { id: string; versions?: Record<string, number>; values?: Record<string, unknown> }[] }).rows;
  return { db, run, table, fields, search, rows };
}

test("企业检索：表格追加、修改、删除、恢复行后，检索结果立即更新", () => {
  const { run, table, fields, search, rows } = setup();
  run("append", table, { rows: [{ [fields[0]]: "青岚科技", [fields[1]]: "杭州", [fields[2]]: "1200" }] });
  assert.equal(search("青岚"), true);
  assert.equal(search("青岚 杭州"), true, "多个词分在不同列也算命中");
  assert.equal(search("北辰"), false);
  assert.equal(search("1200"), true, "数字列按显示值匹配");

  run("append", table, { rows: [{ [fields[0]]: "北辰物流", [fields[1]]: "成都" }] });
  assert.equal(search("北辰"), true, "追加的行马上能搜到");

  const row = rows().find((r) => JSON.stringify(r).includes("北辰"))!;
  run("cell", table, { row: row.id, field: fields[1], value: "西安", version: 0 });
  assert.equal(search("成都"), false, "改掉的旧值搜不到");
  assert.equal(search("西安"), true, "改后的新值能搜到");
  assert.equal(search("北辰 西安"), true);

  const latest = rows().find((r) => r.id === row.id)!;
  const rev = Math.max(0, ...Object.values(latest.versions ?? {}));
  run("deleteRow", table, { row: row.id, rev, deleted: 0 });
  assert.equal(search("北辰"), false, "删除的行搜不到");
  const gone = rows().find((r) => r.id === row.id) as { deleted?: number } | undefined;
  run("restoreRow", table, { row: row.id, rev, deleted: gone?.deleted });
  assert.equal(search("北辰 西安"), true, "恢复的行又能搜到");
});

test("企业检索：同一个词「青岚」不会跨列拼出来", () => {
  const { run, table, fields, search } = setup();
  run("append", table, { rows: [{ [fields[0]]: "青", [fields[1]]: "岚" }] });
  assert.equal(search("青岚"), false);
  assert.equal(search("青 岚"), true);
});

test("企业检索：最新的大批文档对读者隐藏时，仍返回读者能看的较早文档", () => {
  const db = fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('owner','甲','active'),('reader','乙','active')");
  const spaces = new Spaces(db, () => {}, true);
  db.exec("INSERT INTO spaces VALUES('space','资料','owner',0,1)");
  db.exec("INSERT INTO space_grants VALUES('space','u:reader','reader')");
  const call = (op: string, item: string, body: Record<string, unknown>, actor = "owner") =>
    spaces.run(actor, "POST", ["spaces", "space", op, item], body, false) as any;
  const create = (title: string) => call("create", "", { kind: "note", title, text: "正文" }).id as string;
  const visible = Array.from({ length: 60 }, (_, i) => create("周报 公开 " + i));
  // 之后建的 260 篇最新，单独授权不继承空间成员：读者看不到
  for (let i = 0; i < 260; i++) call("documentAccess", create("周报 保密 " + i), { version: 0, inherit: false, rules: [] });
  const hits = spaces.run("reader", "POST", ["spaces", "search", "", ""], { query: "周报" }, false) as { item: { id: string } }[];
  assert.equal(hits.length, 50, "隐藏的文档不占结果名额");
  assert.ok(hits.every((h) => visible.includes(h.item.id)));
});
