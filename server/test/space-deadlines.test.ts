// 团队表格的到期提醒：只提醒今天起 7 天内到期的行，每个负责人每张表一条
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { Spaces } from "../src/org/spaces";

test("到期提醒：今天到 7 天后的才提醒，更远的和已过期的不提醒", () => {
  const db = fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('owner','甲','active')");
  const spaces = new Spaces(db, () => {}, true);
  db.exec("INSERT INTO spaces VALUES('space','研发','owner',0,1)");
  const table = (spaces.run("owner", "POST", ["spaces", "space", "create", ""], { kind: "table", title: "合同", fields: ["名称"] }, false) as { id: string }).id;
  const day = (plus: number) => new Date(Date.now() + plus * 86_400_000).toISOString().slice(0, 10);
  const cases: [string, number, number][] = [["昨天", -1, 0], ["今天", 0, 1], ["七天后", 7, 1], ["八天后", 8, 0], ["一个月后", 30, 0], ["两个月后", 65, 0]];
  for (const [id, plus] of cases) {
    db.exec("INSERT INTO space_rows(item,id,owner,data,deleted) VALUES(?,?,'owner','{}',0)", table, id);
    db.exec("INSERT INTO space_deadlines VALUES(?,?,'owner',?,0)", table, id, day(plus));
  }
  spaces.deadlines();
  const sent = new Map(db.exec<{ rowId: string; sent: number }>("SELECT rowId,sent FROM space_deadlines").toArray().map((r) => [r.rowId, r.sent]));
  for (const [id, , expected] of cases) assert.equal(sent.get(id), expected, id);
  // 同一张表、同一个负责人只发一条
  assert.equal(db.exec<{ n: number }>("SELECT COUNT(*) n FROM space_notices WHERE action='due'").one().n, 1);
  // 只剩窗口外的：再跑一遍不再发
  spaces.deadlines();
  assert.equal(db.exec<{ n: number }>("SELECT COUNT(*) n FROM space_notices WHERE action='due'").one().n, 1);
});
