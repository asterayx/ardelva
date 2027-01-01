// Phase 1 Table Grid UX tests: range selection, TSV clipboard, fill-handle series,
// frozen offsets, column summaries, batch updates, atomic undo/redo, replica & archive validation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { TablesService } from "../src/tables";
import { valid as replicaValid, tablePage } from "../src/tables/replica";
import { applyArchive, pack, snapshot, unpack } from "../src/tables/archive";
import type { Column, RowOut } from "../src/tables/types";
import {
  buildFillPlan,
  buildPastePlan,
  computeFrozenColumns,
  computeFrozenOffsets,
  computeFrozenRows,
  inRange,
  isSingleCell,
  normalizeRange,
  parseClipboardTsv,
  rangeStats,
  serializeRangeTsv,
  summaryFnsForColumn,
} from "../web/ui/tableGridHelpers";
import { changeMerge } from "../web/ui/TableMerges";

function makeService() {
  const sql = fakeSql();
  const events: (string | null)[] = [];
  const svc = new TablesService({
    sql,
    changed: (id) => events.push(id),
    timeZone: () => "Asia/Shanghai",
    note: () => null,
    findNote: () => null,
    searchNotes: () => [],
  });
  svc.init();
  return { svc, sql, events };
}

async function reqJson<T>(svc: TablesService, method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
  const url = new URL(`http://local${path}`);
  const seg = url.pathname.replace(/^\/api\//, "").split("/").filter(Boolean);
  const res = await svc.handleHTTP(
    new Request(url, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
    seg,
    url,
  );
  return { status: res.status, data: (await res.json()) as T };
}

test("tableGridHelpers: range math, stats, and frozen offsets", () => {
  const cols: Column[] = [
    { id: "c1", name: "名称", type: "text" },
    { id: "c2", name: "单价", type: "number" },
    { id: "c3", name: "勾选", type: "checkbox" },
    { id: "c4", name: "备注", type: "text" },
  ];
  const rows: RowOut[] = [
    { id: "r1", rev: 1, seq: 1, created: 1, mtime: 1, values: { c1: "A", c2: 10, c3: true, c4: null }, links: {} },
    { id: "r2", rev: 1, seq: 2, created: 2, mtime: 2, values: { c1: "B", c2: 20, c3: false, c4: "hi" }, links: {} },
  ];
  const reversed = { start: { row: 1, col: 2 }, end: { row: 0, col: 1 } };
  assert.deepEqual(normalizeRange(reversed), { top: 0, bottom: 1, left: 1, right: 2 });
  assert.equal(inRange(reversed, 0, 1), true);
  assert.equal(inRange(reversed, 0, 0), false);
  assert.equal(isSingleCell(reversed), false);
  assert.equal(isSingleCell({ start: { row: 0, col: 0 }, end: { row: 0, col: 0 } }), true);

  const stats = rangeStats(reversed, rows, cols);
  assert.equal(stats.count, 4);
  assert.equal(stats.filled, 3); // checkbox false counts as empty
  assert.equal(stats.numericCount, 2);
  assert.equal(stats.sum, 30);
  assert.equal(stats.avg, 15);

  const f0 = computeFrozenOffsets(cols, { c1: 150, c2: 100 }, () => 120, 0, 44);
  assert.deepEqual(f0, { count: 0, lefts: [], totalWidth: 44 });
  const f2 = computeFrozenOffsets(cols, { c1: 150, c2: 100 }, () => 120, 2, 44);
  assert.deepEqual(f2, { count: 2, lefts: [44, 194], totalWidth: 294 });

  assert.equal(summaryFnsForColumn(cols[1])[0], "sum");
  assert.equal(summaryFnsForColumn(cols[0])[0], "count_filled");
});

test("tableGridHelpers: RFC-4180 TSV serialize/parse and paste plan", () => {
  const cols: Column[] = [
    { id: "c1", name: "名称", type: "text" },
    { id: "c2", name: "数量", type: "number" },
    { id: "c3", name: "总计", type: "formula", formula: "{数量} * 2" },
    { id: "c4", name: "完成", type: "checkbox" },
    { id: "c5", name: "标签", type: "multi" },
  ];
  const rows: RowOut[] = [
    { id: "r1", rev: 1, seq: 1, created: 1, mtime: 1, values: { c1: 'line1\n"line2"', c2: 5, c3: 10, c4: true, c5: ["a", "b"] }, links: {} },
    { id: "r2", rev: 1, seq: 2, created: 2, mtime: 2, values: { c1: "普通", c2: 3, c3: 6, c4: false, c5: [] }, links: {} },
  ];

  const tsv = serializeRangeTsv(
    { start: { row: 0, col: 0 }, end: { row: 1, col: 1 } },
    rows,
    cols,
    (c, r) => String(r.values[c.id] ?? ""),
  );
  const parsed = parseClipboardTsv(tsv + "\n");
  assert.deepEqual(parsed, [
    ['line1\n"line2"', "5"],
    ["普通", "3"],
  ]);

  const plan = buildPastePlan(
    [
      ["改1", "10", "999", "是", "甲, 乙"],
      ["改2", "20", "888", "否", ""],
      ["新行", "30", "777", "1", "丙"],
    ],
    { row: 0, col: 0 },
    rows,
    cols,
    (c) => c.type !== "formula",
  );
  assert.equal(plan.updates.length, 2);
  assert.equal(plan.inserts.length, 1);
  assert.equal(plan.skippedFormula, 3);
  assert.equal(plan.appliedCells, 12);
  assert.deepEqual(plan.updates[0], { id: "r1", values: { c1: "改1", c2: "10", c4: true, c5: ["甲", "乙"] } });
  assert.deepEqual(plan.updates[1], { id: "r2", values: { c1: "改2", c2: "20", c4: false, c5: [] } });
  assert.deepEqual(plan.inserts[0], { c1: "新行", c2: "30", c4: true, c5: ["丙"] });
});

test("tableGridHelpers: fill handle infers numeric, date, and numbered text series", () => {
  const cols: Column[] = [
    { id: "c1", name: "任务", type: "text" },
    { id: "c2", name: "序号", type: "number" },
    { id: "c3", name: "日期", type: "date" },
    { id: "c4", name: "公式", type: "formula", formula: "{序号} * 10" },
  ];
  const rows: RowOut[] = [
    { id: "r1", rev: 1, seq: 1, created: 1, mtime: 1, values: { c1: "任务 01", c2: 10, c3: "2026-01-01", c4: 100 }, links: {} },
    { id: "r2", rev: 1, seq: 2, created: 2, mtime: 2, values: { c1: "任务 02", c2: 20, c3: "2026-01-03", c4: 200 }, links: {} },
    { id: "r3", rev: 1, seq: 3, created: 3, mtime: 3, values: { c1: null, c2: null, c3: null, c4: null }, links: {} },
    { id: "r4", rev: 1, seq: 4, created: 4, mtime: 4, values: { c1: null, c2: null, c3: null, c4: null }, links: {} },
  ];
  const plan = buildFillPlan(
    { start: { row: 0, col: 0 }, end: { row: 1, col: 3 } },
    { start: { row: 0, col: 0 }, end: { row: 3, col: 3 } },
    rows,
    cols,
    (c) => c.type !== "formula",
  );
  assert.equal(plan.skippedFormula, 2);
  assert.equal(plan.appliedCells, 6);
  assert.deepEqual(plan.updates, [
    { id: "r3", values: { c1: "任务 03", c2: 30, c3: "2026-01-05" } },
    { id: "r4", values: { c1: "任务 04", c2: 40, c3: "2026-01-07" } },
  ]);
});

test("TablesService Phase 1: view summaries/frozen/wrap persist, sanitize, and pass replica & archive checks", async () => {
  const { svc, sql } = makeService();
  const t = svc.createTable({
    name: "预算表",
    columns: [
      { name: "项目", type: "text" },
      { name: "金额", type: "number", format: { style: "currency", symbol: "¥", decimals: 2 } },
      { name: "税后", type: "formula", formula: "{金额} * 1.1" },
    ],
  });
  const [cName, cAmt, cTax] = t.columns;
  const view = t.views[0];

  const updated = svc.updateTable(t.id, {
    views: [{
      ...view,
      summaries: { [cName.id]: "count_filled", [cAmt.id]: "sum", [cTax.id]: "avg" },
      frozen: 2,
      wrap: { [cName.id]: true },
    }],
  });
  assert.deepEqual(updated.views[0].summaries, { [cName.id]: "count_filled", [cAmt.id]: "sum", [cTax.id]: "avg" });
  assert.equal(updated.views[0].frozen, 2);
  assert.deepEqual(updated.views[0].wrap, { [cName.id]: true });

  // Replica validation accepts the new view fields
  const page = tablePage(sql, 0);
  const defItem = page.items.find((x) => "definition" in x);
  assert.ok(defItem && replicaValid(defItem));

  // Archive pack/unpack round-trips cleanly
  const archiveBytes = pack(snapshot(sql, [updated]));
  const unpacked = await unpack(archiveBytes, true);
  assert.ok(unpacked && unpacked.names[0] === "预算表");

  // Query with summaries computes across ALL matching rows, not just current page limit
  svc.insertRows(t.id, [
    { 项目: "服务器", 金额: 100 },
    { 项目: "域名", 金额: 200 },
    { 项目: "存储", 金额: 300 },
  ]);
  const q1 = await reqJson<{ total: number; rows: RowOut[]; summaries: Record<string, { value: unknown; display: string }> }>(
    svc, "POST", `/api/tables/${t.id}/query`, {
      view: view.id, offset: 0, limit: 1,
    },
  );
  assert.equal(q1.status, 200);
  assert.equal(q1.data.total, 3);
  assert.equal(q1.data.rows.length, 1);
  assert.equal(q1.data.summaries[cName.id].display, "3");
  assert.equal(q1.data.summaries[cAmt.id].value, 600);
  assert.equal(q1.data.summaries[cAmt.id].display, "¥600.00");
  assert.equal(Math.round(Number(q1.data.summaries[cTax.id].value)), 220);

  // Standalone /summaries respects filters
  const q2 = await reqJson<{ summaries: Record<string, { value: unknown; display: string }> }>(
    svc, "POST", `/api/tables/${t.id}/summaries`, {
      filters: [{ column: cAmt.id, op: "gte", value: 200 }],
      summaries: { [cAmt.id]: "sum" },
    },
  );
  assert.equal(q2.status, 200);
  assert.equal(q2.data.summaries[cAmt.id].value, 500);

  // Deleting a column cleans its summaries & wrap entries
  const afterDel = svc.deleteColumn(t.id, cTax.id);
  assert.equal(afterDel.views[0].summaries?.[cTax.id], undefined);
  assert.equal(afterDel.views[0].summaries?.[cAmt.id], "sum");
});

test("TablesService Phase 1: PATCH /rows batch update + restore-batch undo/redo round-trip and atomicity", async () => {
  const { svc } = makeService();
  const t = svc.createTable({
    name: "任务表",
    columns: [
      { name: "标题", type: "text" },
      { name: "分数", type: "number" },
    ],
  });
  const [cTitle, cScore] = t.columns;

  // Insert 2 rows and capture logIds
  const ins = await reqJson<{ rows: RowOut[]; logIds: number[] }>(svc, "POST", `/api/tables/${t.id}/rows`, {
    rows: [{ 标题: "A", 分数: 1 }, { 标题: "B", 分数: 2 }],
  });
  assert.equal(ins.status, 200);
  assert.equal(ins.data.rows.length, 2);
  assert.equal(ins.data.logIds.length, 2);
  const [r1, r2] = ins.data.rows;

  // Batch update via PATCH /api/tables/:id/rows
  const batch = await reqJson<{ rows: RowOut[]; logIds: number[] }>(svc, "PATCH", `/api/tables/${t.id}/rows`, {
    rows: [
      { id: r1.id, values: { [cTitle.id]: "A-新", [cScore.id]: 10 } },
      { id: r2.id, values: { [cTitle.id]: "B-新", [cScore.id]: 20 } },
    ],
  });
  assert.equal(batch.status, 200);
  assert.equal(batch.data.logIds.length, 2);
  assert.equal(svc.row(t.id, r1.id)?.values[cTitle.id], "A-新");
  assert.equal(svc.row(t.id, r2.id)?.values[cScore.id], 20);

  // Undo the entire batch in one call
  const undo = await reqJson<{ ok: true; restored: number; logIds: number[] }>(
    svc, "POST", `/api/tables/${t.id}/history/restore-batch`, { ids: batch.data.logIds },
  );
  assert.equal(undo.status, 200);
  assert.equal(undo.data.restored, 2);
  assert.equal(undo.data.logIds.length, 2);
  assert.equal(svc.row(t.id, r1.id)?.values[cTitle.id], "A");
  assert.equal(svc.row(t.id, r2.id)?.values[cScore.id], 2);

  // Redo by restoring the undo-generated logIds
  const redo = await reqJson<{ ok: true; restored: number; logIds: number[] }>(
    svc, "POST", `/api/tables/${t.id}/history/restore-batch`, { ids: undo.data.logIds },
  );
  assert.equal(redo.status, 200);
  assert.equal(svc.row(t.id, r1.id)?.values[cTitle.id], "A-新");
  assert.equal(svc.row(t.id, r2.id)?.values[cScore.id], 20);

  // Atomicity: a batch containing a non-existent log ID rolls back completely
  const bad = await reqJson<{ error: string }>(
    svc, "POST", `/api/tables/${t.id}/history/restore-batch`, { ids: [redo.data.logIds[0], 999999] },
  );
  assert.equal(bad.status, 404);
  // First entry must NOT have been partially reverted
  assert.equal(svc.row(t.id, r1.id)?.values[cTitle.id], "A-新");
  assert.equal(svc.row(t.id, r2.id)?.values[cScore.id], 20);
});

test("tableGridHelpers: non-contiguous pinned columns, mobile narrow default, and pinned rows", () => {
  const cols: Column[] = [
    { id: "c1", name: "SKU", type: "text" },
    { id: "c2", name: "Price", type: "number" },
    { id: "c3", name: "Cost", type: "number" },
    { id: "c4", name: "Margin", type: "number" },
    { id: "c5", name: "Notes", type: "text" },
  ];
  const widths = { c1: 150, c2: 100, c3: 110, c4: 120, c5: 140 };
  const defW = () => 120;

  // Desktop default locks Col 0
  const deskDef = computeFrozenColumns(cols, widths, defW, { narrow: false });
  assert.deepEqual(deskDef.ids, ["c1"]);
  assert.equal(deskDef.leftByIndex.get(0), 44);
  assert.equal(deskDef.explicit, false);
  assert.equal(deskDef.isContiguous, true);
  assert.equal(deskDef.contiguousPrefix, 1);

  // Mobile narrow default locks 0 columns (prevents header/body mismatch)
  const mobDef = computeFrozenColumns(cols, widths, defW, { narrow: true });
  assert.deepEqual(mobDef.ids, []);
  assert.equal(mobDef.leftByIndex.size, 0);
  assert.equal(mobDef.totalWidth, 44);
  assert.equal(mobDef.explicit, false);

  // Explicit non-contiguous columns dock in visual left-to-right order on BOTH mobile & desktop
  const nonContig = computeFrozenColumns(cols, widths, defW, { frozenCols: ["c4", "c1"], narrow: true });
  assert.deepEqual(nonContig.ids, ["c1", "c4"]);
  assert.equal(nonContig.leftByIndex.get(0), 44);
  assert.equal(nonContig.leftByIndex.get(3), 194);
  assert.equal(nonContig.leftByIndex.has(1), false);
  assert.equal(nonContig.totalWidth, 314);
  assert.equal(nonContig.explicit, true);
  assert.equal(nonContig.isContiguous, false);
  assert.equal(nonContig.contiguousPrefix, 1);

  // Explicit non-contiguous columns without Col 0
  const skipFirst = computeFrozenColumns(cols, widths, defW, { frozenCols: ["c2", "c5"], narrow: false });
  assert.deepEqual(skipFirst.ids, ["c2", "c5"]);
  assert.equal(skipFirst.leftByIndex.get(1), 44);
  assert.equal(skipFirst.leftByIndex.get(4), 144);
  assert.equal(skipFirst.contiguousPrefix, 0);
  assert.equal(skipFirst.isContiguous, false);

  // Explicit frozen: 0 unpins even on desktop
  const explicitZero = computeFrozenColumns(cols, widths, defW, { frozen: 0, narrow: false });
  assert.deepEqual(explicitZero.ids, []);
  assert.equal(explicitZero.explicit, true);

  // Non-contiguous pinned rows dock in display top-to-bottom order
  const rows = [
    { id: "r000000001" },
    { id: "r000000002" },
    { id: "r000000003" },
    { id: "r000000004" },
    { id: "r000000005" },
  ];
  const fRows = computeFrozenRows(rows, ["r000000004", "r000000002", "r_missing0"], { headerHeight: 36, rowHeight: 32 });
  assert.deepEqual(fRows.ids, ["r000000002", "r000000004"]);
  assert.deepEqual(fRows.indices, [1, 3]);
  assert.equal(fRows.topByIndex.get(1), 36);
  assert.equal(fRows.topByIndex.get(3), 68);
  assert.equal(fRows.lastIndex, 3);
  assert.equal(fRows.totalHeight, 100);

  // Merge check blocks crossing any non-contiguous pinned column boundary
  const mergeCols: Column[] = [
    { id: "c000001", name: "SKU", type: "text" },
    { id: "c000002", name: "Price", type: "number" },
    { id: "c000003", name: "Cost", type: "number" },
    { id: "c000004", name: "Margin", type: "number" },
    { id: "c000005", name: "Notes", type: "text" },
  ];
  const fullRows: RowOut[] = rows.slice(0, 2).map((r, i) => ({
    id: r.id, rev: 1, seq: i + 1, created: 1, mtime: 1, values: {}, links: {},
  }));
  const pinnedSet = new Set([0, 3]);
  assert.throws(
    () => changeMerge({ row: fullRows[0].id, col: "c000001" }, { row: fullRows[0].id, col: "c000002" }, [], fullRows, mergeCols, pinnedSet),
    /冻结列|frozen column/,
  );
  assert.throws(
    () => changeMerge({ row: fullRows[0].id, col: "c000003" }, { row: fullRows[0].id, col: "c000004" }, [], fullRows, mergeCols, pinnedSet),
    /冻结列|frozen column/,
  );
  const okMerge = changeMerge({ row: fullRows[0].id, col: "c000002" }, { row: fullRows[0].id, col: "c000003" }, [], fullRows, mergeCols, pinnedSet);
  assert.equal(okMerge?.length, 1);
});

test("TablesService: non-contiguous frozenCols and frozenRows persist, validate in replica, and remap on archive copy", async () => {
  const { svc, sql } = makeService();
  const t = svc.createTable({
    name: "锁定测试表",
    columns: [
      { name: "SKU", type: "text" },
      { name: "分类", type: "text" },
      { name: "成本", type: "number" },
      { name: "毛利", type: "number" },
    ],
  });
  const [cSku, , , cMargin] = t.columns;
  const inserted = svc.insertRows(t.id, [
    { SKU: "A-1", 分类: "硬件", 成本: 10, 毛利: 30 },
    { SKU: "A-2", 分类: "硬件", 成本: 20, 毛利: 50 },
    { SKU: "A-3", 分类: "软件", 成本: 5, 毛利: 45 },
  ]);
  const [r1, , r3] = inserted;

  const updated = svc.updateTable(t.id, {
    views: [{
      ...t.views[0],
      frozen: 1,
      frozenCols: [cSku.id, cMargin.id, cSku.id, "c_nonexistent"],
      frozenRows: [r1.id, r3.id, r1.id, "bad-row-id"],
    }],
  });
  assert.deepEqual(updated.views[0].frozenCols, [cSku.id, cMargin.id]);
  assert.equal(updated.views[0].frozen, undefined);
  assert.deepEqual(updated.views[0].frozenRows, [r1.id, r3.id]);

  // Replica validation accepts valid frozenCols/frozenRows and rejects malformed ones
  const page = tablePage(sql, 0);
  const defItem = page.items.find((x) => "definition" in x);
  assert.ok(defItem && replicaValid(defItem));

  const badDef = structuredClone(defItem);
  if ("definition" in badDef) badDef.definition.views[0].frozenRows = ["not_a_row_id"];
  assert.equal(replicaValid(badDef), false);

  // Archive pack/unpack + copy remaps frozenRows to newly generated row IDs
  const archiveBytes = pack(snapshot(sql, [updated]));
  const unpacked = await unpack(archiveBytes, true);
  assert.ok(unpacked);
  let seqId = 0;
  const copied = applyArchive(svc, sql, unpacked.book, "copy", (p) => `${p}${String(++seqId).padStart(9, "0")}`);
  svc.replicaCommitted();
  const copyMeta = svc.get(copied.id);
  assert.ok(copyMeta);
  const copyRows = svc.query(copied.id, {}).rows;
  assert.equal(copyRows.length, 3);
  assert.deepEqual(copyMeta.views[0].frozenCols, [cSku.id, cMargin.id]);
  assert.deepEqual(copyMeta.views[0].frozenRows, [copyRows[0].id, copyRows[2].id]);
  assert.notEqual(copyMeta.views[0].frozenRows?.[0], r1.id);

  // Deleting a pinned column cleans it from frozenCols
  const afterDel = svc.deleteColumn(t.id, cMargin.id);
  assert.deepEqual(afterDel.views[0].frozenCols, [cSku.id]);
});
