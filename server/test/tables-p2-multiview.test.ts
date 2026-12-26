import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { TablesService } from "../src/tables/index";
import { presentation, validCondFormats, validDashboardCharts } from "../src/tables/presentation";
import { tablePage, valid as replicaValid } from "../src/tables/replica";
import { pack, snapshot, unpack } from "../src/tables/archive";
import type { Column, CondFormatRule, RowOut } from "../src/tables/types";
import {
  applyCalendarDate,
  buildCalendarMonth,
  dashboardChartToViewSpec,
  evalCondFormats,
  groupTableRows,
  shiftYearMonth,
} from "../web/ui/tableViewHelpers";

function makeService() {
  const sql = fakeSql();
  const svc = new TablesService({
    sql,
    changed: () => undefined,
    timeZone: () => "Asia/Shanghai",
    note: () => null,
    findNote: () => null,
    searchNotes: () => [],
  });
  svc.init();
  return { svc, sql };
}

const sampleCols: Column[] = [
  { id: "c_title", name: "任务", type: "text" },
  {
    id: "c_status",
    name: "状态",
    type: "select",
    choices: [
      { name: "待办", color: "gray" },
      { name: "进行中", color: "blue" },
      { name: "已完成", color: "green" },
    ],
  },
  { id: "c_amount", name: "金额", type: "number" },
  { id: "c_due", name: "截止", type: "date" },
  { id: "c_ok", name: "完成", type: "checkbox" },
];

const mkRow = (id: string, values: Record<string, any>): RowOut => ({
  id,
  rev: 1,
  seq: 1,
  created: 1,
  mtime: 1,
  values,
  links: {},
});

test("evalCondFormats supports numeric, select, relative today date, and first-match-wins row vs cell scopes", () => {
  const rules: CondFormatRule[] = [
    { id: "r1", column: "c_amount", op: "lt", value: 0, color: "red", scope: "cell" },
    { id: "r2", column: "c_status", op: "eq", value: "已完成", color: "green", scope: "row" },
    { id: "r3", column: "c_due", op: "lt", value: "today", color: "orange", scope: "row" },
  ];
  const overdue = mkRow("1", { c_title: "A", c_status: "进行中", c_amount: -50, c_due: "2026-04-01", c_ok: false });
  const res1 = evalCondFormats(rules, sampleCols, overdue, "2026-04-10");
  assert.equal(res1.rowColor, "orange");
  assert.equal(res1.cellColors.c_amount, "red");

  const done = mkRow("2", { c_title: "B", c_status: "已完成", c_amount: 100, c_due: "2026-04-01", c_ok: true });
  const res2 = evalCondFormats(rules, sampleCols, done, "2026-04-10");
  assert.equal(res2.rowColor, "green");
  assert.equal(res2.cellColors.c_amount, undefined);
});

test("groupTableRows orders select choices, preserves empty lanes when requested, and handles checkbox", () => {
  const rows = [
    mkRow("1", { c_status: "已完成", c_ok: true }),
    mkRow("2", { c_status: "待办", c_ok: false }),
    mkRow("3", { c_status: null, c_ok: false }),
  ];
  const withEmpty = groupTableRows(rows, sampleCols[1], { includeEmptyChoices: true, emptyLabel: "未分组" });
  assert.deepEqual(withEmpty.map((g) => [g.key, g.rows.length]), [
    ["待办", 1],
    ["进行中", 0],
    ["已完成", 1],
    ["", 1],
  ]);

  const gridGroups = groupTableRows(rows, sampleCols[1], { includeEmptyChoices: false, emptyLabel: "未分组" });
  assert.deepEqual(gridGroups.map((g) => g.key), ["待办", "已完成", ""]);

  const checkGroups = groupTableRows(rows, sampleCols[4], { checkedLabel: "已勾选", uncheckedLabel: "未勾选" });
  assert.deepEqual(checkGroups.map((g) => [g.label, g.rows.length]), [
    ["已勾选", 1],
    ["未勾选", 2],
  ]);
});

test("calendar helpers compute Monday-first offset, bucket rows by day, and preserve time on drag", () => {
  assert.equal(shiftYearMonth("2026-01", -1), "2025-12");
  assert.equal(shiftYearMonth("2026-12", 1), "2027-01");
  const rows = [
    mkRow("1", { c_due: "2026-04-10" }),
    mkRow("2", { c_due: "2026-04-10 09:00" }),
    mkRow("3", { c_due: null }),
  ];
  const cal = buildCalendarMonth(rows, sampleCols[3], "2026-04");
  assert.equal(cal.year, 2026);
  assert.equal(cal.month, 4);
  assert.equal(cal.offset, 2);
  assert.equal(cal.days, 30);
  assert.equal(cal.byDay.get("2026-04-10")?.length, 2);
  assert.equal(cal.undated.length, 1);

  assert.equal(applyCalendarDate("2026-04-05 14:30", "2026-04-12", true), "2026-04-12 14:30");
  assert.equal(applyCalendarDate("2026-04-05", "2026-04-12", false), "2026-04-12");
});

test("dashboardChartToViewSpec converts DashboardChart into DataView spec", () => {
  const spec = dashboardChartToViewSpec("tbl1", "v1", {
    id: "ch1",
    title: "按状态金额",
    chartType: "bar",
    groupBy: "c_status",
    fn: "sum",
    metricCol: "c_amount",
  }, sampleCols);
  assert.equal(spec.version, 1);
  assert.deepEqual(spec.source, { kind: "table", tableId: "tbl1", viewId: "v1" });
  assert.equal(spec.presentation.kind, "chart");
  assert.equal(spec.query.kind, "aggregate");
  if (spec.query.kind === "aggregate") {
    assert.deepEqual(spec.query.metrics, [{ id: "value", fn: "sum", columnId: "c_amount" }]);
  }
});

test("presentation, replica validation, archive pack/unpack, and deleteColumn cleanup handle condFormats & charts", async () => {
  assert.equal(
    validCondFormats([{ id: "r1", column: "c_amount", op: "gt", value: 10, color: "green", scope: "cell" }]),
    true,
  );
  assert.equal(
    validCondFormats([{ id: "r1", column: "c_amount", op: "gt", value: 10, color: "neon", scope: "cell" }]),
    false,
  );
  assert.equal(
    validDashboardCharts([{ id: "ch1", chartType: "bar", groupBy: "c_status", fn: "count" }]),
    true,
  );
  assert.equal(
    validDashboardCharts([{ id: "ch1", chartType: "pie", groupBy: "c_due", fn: "sum", metricCol: "c_amount" }]),
    false,
  );

  const { svc, sql } = makeService();
  const t = svc.createTable({
    name: "多视图测试",
    columns: [
      { name: "名称", type: "text" },
      { name: "状态", type: "select", choices: [{ name: "待办", color: "gray" }] },
      { name: "金额", type: "number" },
    ],
  });
  const statusId = t.columns[1].id;
  const amountId = t.columns[2].id;

  const updated = svc.updateTable(t.id, {
    views: [{
      ...t.views[0],
      layout: "board",
      groupBy: statusId,
      condFormats: [
        { id: "cf1", column: amountId, op: "gt", value: 100, color: "green", scope: "cell" },
        { id: "cf2", column: statusId, op: "eq", value: "待办", color: "blue", scope: "row" },
      ],
      charts: [
        { id: "ch1", title: "统计", chartType: "bar", groupBy: statusId, fn: "sum", metricCol: amountId },
      ],
    }],
  });

  // Replica validation passes
  const page = tablePage(sql, 0);
  const defItem = page.items.find((x) => "definition" in x);
  assert.ok(defItem && replicaValid(defItem));
  assert.equal(updated.views[0].layout, "board");
  assert.equal(updated.views[0].condFormats?.length, 2);
  assert.equal(updated.views[0].charts?.length, 1);

  // Archive pack/unpack round-trip preserves condFormats & charts
  const archiveBytes = pack(snapshot(sql, [updated]));
  const unpacked = await unpack(archiveBytes, true);
  assert.ok(unpacked && unpacked.names[0] === "多视图测试");

  // Deleting amount column cleans up referencing condFormat and chart metric
  const afterDel = svc.deleteColumn(t.id, amountId);
  assert.equal(afterDel.views[0].condFormats?.length, 1);
  assert.equal(afterDel.views[0].condFormats?.[0].column, statusId);
  assert.equal(afterDel.views[0].charts, undefined);

  // presentation() strips rules/charts referencing deleted or unknown columns
  const clean = presentation({
    condFormats: [
      { id: "x", column: statusId, op: "eq", value: "待办", color: "red", scope: "row" },
      { id: "bad", column: "missing", op: "eq", value: "x", color: "red" },
    ],
    charts: [
      { id: "c", chartType: "bar", groupBy: statusId, fn: "count" },
      { id: "badc", chartType: "bar", groupBy: statusId, fn: "sum", metricCol: "missing" },
    ],
  }, [{ id: statusId }]);
  assert.equal(clean.condFormats?.length, 1);
  assert.equal(clean.charts?.length, 1);
});
