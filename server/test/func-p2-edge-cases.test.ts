import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { TablesService } from "../src/tables";
import { changeMerge } from "../web/ui/TableMerges";
import { hydrateQuote } from "../src/tables/rates";
import { initAccess } from "../src/org/documentAccess";
import { TeamEngine } from "../src/org/teamEngine";

test("FUNC-09：删除行同步裁剪 view.merges 与 view.paint，changeMerge 清理不可投影残影合并", () => {
  const sql = fakeSql();
  const svc = new TablesService({
    sql,
    timeZone: () => "Asia/Shanghai",
    note: () => null,
    findNote: () => null,
    searchNotes: () => [],
    changed: () => undefined,
  });
  svc.init();
  const t = svc.createTable({ name: "合并表", columns: [{ name: "甲", type: "text" }, { name: "乙", type: "text" }] });
  const rows = svc.insertRows(t.id, [{ 甲: "1" }, { 甲: "2" }, { 甲: "3" }]);
  const col0 = t.columns[0].id;
  const col1 = t.columns[1].id;
  const view = t.views[0];
  svc.updateTable(t.id, {
    views: [{
      ...view,
      merges: [{ rows: [rows[0].id, rows[1].id], columns: [col0] }],
      paint: {
        [`r/${rows[0].id}`]: { fill: "#f0f0f0" },
        [`s/${rows[0].id}/${col0}`]: { ink: "#111111" },
        [`r/${rows[2].id}`]: { fill: "#eef5f6" },
      },
    }],
  });

  svc.deleteRows(t.id, [rows[0].id]);
  const updated = svc.get(t.id)!;
  assert.equal(updated.views[0].merges, undefined);
  assert.deepEqual(updated.views[0].paint, { [`r/${rows[2].id}`]: { fill: "#eef5f6" } });

  // 若旧数据残留不可投影的残影合并（例如包含已不存在的行 ID），重新框选重叠单元格不应报错
  const ghost = [{ rows: ["rdeleted001", rows[1].id], columns: [col0] }];
  const liveRows = [rows[1], rows[2]];
  const next = changeMerge(
    { row: rows[1].id, col: col0 },
    { row: rows[2].id, col: col1 },
    ghost,
    liveRows as any,
    updated.columns as any,
  );
  assert.equal(next?.length, 1);
  assert.deepEqual(next![0].rows, [rows[1].id, rows[2].id]);
});

test("FUNC-10：hydrateQuote 可在冷启动后从 KV 同步预热缓存汇率", () => {
  const now = Date.now();
  const kv = new Map<string, string>([
    ["tables.fx.usdcny.v1", JSON.stringify({ rate: 7.25, at: now - 1000, source: "FXRatesAPI" })],
  ]);
  const q = hydrateQuote({
    getKV: (k) => kv.get(k) ?? null,
    setKV: (k, v) => { kv.set(k, v); },
  });
  assert.ok(q);
  assert.equal(q.rate, 7.25);
});

test("FUNC-11：空间管理员拥有显式受限表 document_grants 时可解析跨表关联，无授权时仍被拒绝", () => {
  const sql = fakeSql();
  sql.exec(`
    CREATE TABLE spaces(id TEXT PRIMARY KEY, owner TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE space_grants(space TEXT NOT NULL, subject TEXT NOT NULL, role TEXT NOT NULL);
    CREATE TABLE team_tree(child TEXT PRIMARY KEY, parent TEXT NOT NULL, inherit INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE group_members(group_id TEXT NOT NULL, user_id TEXT NOT NULL);
    CREATE TABLE team_groups(group_id TEXT NOT NULL, user_id TEXT NOT NULL);
    CREATE TABLE space_items(id TEXT PRIMARY KEY, space TEXT NOT NULL, title TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 1, deleted INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE space_tables(item TEXT PRIMARY KEY, config TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE space_edits(item TEXT NOT NULL, seq INTEGER NOT NULL);
  `);
  initAccess(sql);
  sql.exec("INSERT INTO spaces VALUES('sp1','owner1',0)");
  sql.exec("INSERT INTO space_grants VALUES('sp1','u:admin1','admin')");
  sql.exec("INSERT INTO space_items VALUES('t_root','sp1','主表',1,0),('t_restricted','sp1','受限表',1,0)");
  const cfg = JSON.stringify({ fields: [{ id: "c000001", name: "名称", type: "text" }], views: [] });
  sql.exec("INSERT INTO space_tables VALUES('t_root',?,1),('t_restricted',?,1)", cfg, cfg);
  sql.exec("INSERT INTO document_access VALUES('t_restricted',1,0)");

  // 未显式授权时，即使是空间管理员也不能读取 inherit=0 的受限依赖表
  const engDenied = new TeamEngine(sql, "t_root", "admin1", true);
  assert.equal((engDenied as any).load("t_restricted"), null);

  // 显式授予 document_grants 后，空间管理员可以正常解析该受限依赖表
  sql.exec("INSERT INTO document_grants VALUES('t_restricted','u:admin1','reader')");
  const engGranted = new TeamEngine(sql, "t_root", "admin1", true);
  assert.equal((engGranted as any).load("t_restricted")?.id, "t_restricted");
});
