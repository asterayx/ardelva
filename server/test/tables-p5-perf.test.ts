import test from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { TablesService } from "../src/tables/index";
import { trySqlPushdown } from "../src/tables/sqlPushdown";

function makeSvc() {
  const sql = fakeSql();
  const svc = new TablesService({
    sql,
    changed: () => {},
    timeZone: () => "Asia/Shanghai",
    lang: () => "zh",
    notes: () => [],
  });
  svc.init();
  return { svc, sql };
}

test("Phase 5: 10,000-row SQLite pushdown matches Engine.select exactly and stays fast", () => {
  const { svc, sql } = makeSvc();
  const t = svc.createTable({
    name: "万行压测表",
    columns: [
      { name: "标题", type: "text" },
      { name: "金额", type: "number" },
      { name: "阶段", type: "select", choices: [{ name: "线索", color: "gray" }, { name: "跟进", color: "blue" }, { name: "签约", color: "green" }] },
      { name: "日期", type: "date" },
      { name: "已审", type: "checkbox" },
    ],
  });
  const [cTitle, cAmt, cStage, cDate, cOk] = t.columns;

  // Bulk-seed 10,000 rows directly into tbl_rows (also exercises SQLite FTS triggers!)
  const stages = ["线索", "跟进", "签约"];
  const now = Date.now();
  sql.exec("BEGIN");
  for (let i = 0; i < 10_000; i++) {
    const data: Record<string, unknown> = {
      [cTitle.id]: i % 500 === 0 ? `星辰核心客户-${i}` : `普通商机-${i}`,
      [cAmt.id]: i % 20 === 0 ? null : (i * 37) % 10_000,
      [cStage.id]: stages[i % 3],
      [cDate.id]: `2026-${String((i % 12) + 1).padStart(2, "0")}-${String((i % 28) + 1).padStart(2, "0")}`,
      [cOk.id]: i % 4 === 0,
    };
    sql.exec(
      "INSERT INTO tbl_rows (id, table_id, ord, data, rev, seq, created, mtime, deleted) VALUES (?, ?, ?, ?, 1, ?, ?, ?, 0)",
      `r${String(i).padStart(9, "0")}`,
      t.id,
      i + 1,
      JSON.stringify(data),
      i + 10,
      now + i,
      now + i,
    );
  }
  sql.exec("INSERT OR REPLACE INTO tbl_meta (k, v) VALUES ('seq', '10020')");
  sql.exec("COMMIT");
  svc.replicaCommitted([t.id]);

  const fresh = svc.get(t.id)!;
  assert.equal(fresh.rows, 10_000);

  // 1. Nested filterGroups + numeric sort DESC (blanks last!)
  const filterSpec = {
    filters: [{ column: cOk.id, op: "eq" as const, value: true }],
    filterGroups: [
      {
        match: "any" as const,
        filters: [
          { column: cStage.id, op: "eq" as const, value: "签约" },
          { column: cAmt.id, op: "gte" as const, value: 9000 },
        ],
      },
    ],
    match: "all" as const,
    sorts: [{ column: cAmt.id, desc: true }],
  };

  const t0 = performance.now();
  const pushed = svc.query(t.id, { ...filterSpec, offset: 50, limit: 30 });
  const pushMs = performance.now() - t0;

  const expectedAll = svc.engine().select(fresh, filterSpec);
  assert.equal(pushed.total, expectedAll.length);
  assert.deepEqual(
    pushed.rows.map((r) => r.id),
    expectedAll.slice(50, 80).map((r) => r.id),
  );
  assert.ok(pushMs < 500, `10k SQLite pushdown query should be fast (got ${pushMs.toFixed(1)}ms)`);

  // Verify blanks sort last on ASC sort too
  const ascSpec = { sorts: [{ column: cAmt.id, desc: false }] };
  const pushedTail = svc.query(t.id, { ...ascSpec, offset: 9980, limit: 20 });
  const expectedTail = svc.engine().select(fresh, ascSpec).slice(9980, 10000);
  assert.deepEqual(
    pushedTail.rows.map((r) => r.id),
    expectedTail.map((r) => r.id),
  );
  assert.equal(pushedTail.rows[pushedTail.rows.length - 1].values[cAmt.id], null);

  // 2. Text search (FTS5 trigram for >= 3 chars) on pure scalar text table
  const searchTable = svc.createTable({
    name: "纯文本检索表",
    columns: [
      { name: "客户", type: "text" },
      { name: "备注", type: "text" },
    ],
  });
  svc.insertRows(searchTable.id, [
    { 客户: "星辰人工智能有限公司", 备注: "重点跟进华东区域" },
    { 客户: "远航物流", 备注: "华南区域客户" },
    { 客户: "星辰科技", 备注: "北京总部" },
  ]);
  const sMeta = svc.get(searchTable.id)!;
  const ftsHit = trySqlPushdown(
    sql,
    sMeta,
    { search: "人工智能", offset: 0, limit: 10, today: "2026-05-01" },
    (r) => ({ id: r.id, rev: r.rev, seq: r.seq, created: r.created, mtime: r.mtime, values: JSON.parse(r.data) }),
  );
  assert.ok(ftsHit, "pure text table search should use SQLite pushdown + FTS5");
  assert.equal(ftsHit!.total, 1);
  assert.equal(ftsHit!.rows[0].values[sMeta.columns[0].id], "星辰人工智能有限公司");

  // Short 2-char Chinese search also matches accurately
  const shortHit = svc.query(searchTable.id, { search: "华南" });
  assert.equal(shortHit.total, 1);
  assert.equal(shortHit.rows[0].values[sMeta.columns[0].id], "远航物流");
});

test("Phase 5: bounded Engine cache reuses instance across same seq and invalidates on write/replica commit", () => {
  const { svc } = makeSvc();
  const t = svc.createTable({
    name: "公式缓存测试",
    columns: [
      { name: "单价", type: "number" },
      { name: "数量", type: "number" },
    ],
  });
  svc.addColumn(t.id, { name: "小计", type: "formula", formula: "{单价} * {数量}" });
  const [r1] = svc.insertRows(t.id, [{ 单价: 10, 数量: 5 }]);

  const e1 = svc.engine();
  const e2 = svc.engine();
  assert.strictEqual(e1, e2, "consecutive engine() calls at same seq should reuse cached Engine");

  svc.updateRow(t.id, r1.id, { 数量: 8 });
  const e3 = svc.engine();
  assert.notStrictEqual(e3, e1, "write advancing seq must invalidate Engine cache");
  const q = svc.query(t.id, {});
  const subCol = svc.get(t.id)!.columns.find((c) => c.name === "小计")!;
  assert.equal(q.rows[0].values[subCol.id], 80);

  svc.replicaCommitted([t.id]);
  const e4 = svc.engine();
  assert.notStrictEqual(e4, e3, "replicaCommitted must invalidate Engine cache");
});
