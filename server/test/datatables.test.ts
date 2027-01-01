import { parseView, validateView, tableViewSpec, viewSource, ViewError, type ViewSpecV1 } from "../src/views/protocol";
// 表格功能（src/tables）：公式、规整输入、关联两边同步、改列、查询汇总、导入导出、助理工具
// 运行：npx tsx --test test/datatables.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { TablesService, dateBucket } from "../src/tables";
import { parseFormula, evaluate, rewriteRefs, type Val } from "../src/tables/formula";
import { normalizeDate, parseNumber, formatNumber, resolveFilterValue } from "../src/tables/engine";
import { parseCSV, toCSV, inferType } from "../src/tables/csv";
import type { Column } from "../src/tables/types";

function service(notes: Record<string, { title: string; path: string }> = {}, complete?: (system: string, user: string) => Promise<string>) {
  const events: (string | null)[] = [];
  const svc = new TablesService({
    complete,
    sql: fakeSql(),
    changed: (id) => events.push(id),
    timeZone: () => "Asia/Shanghai",
    note: (id) => notes[id] ?? null,
    findNote: (ref) => {
      for (const [id, n] of Object.entries(notes)) if (n.title === ref || n.path === ref || n.path === `${ref}.md`) return { id, ...n };
      return null;
    },
    searchNotes: (q) => Object.entries(notes).filter(([, n]) => n.title.includes(q)).map(([id, n]) => ({ id, ...n })),
  });
  svc.init();
  return { svc, events };
}

function calc(src: string, values: Record<string, Val> = {}, cols: Column[] = []): Val {
  const all: Column[] = cols.length ? cols : Object.keys(values).map((name) => ({ id: name, name, type: "text" as const }));
  const node = parseFormula(src, {
    column: (n) => all.find((c) => c.name === n) ?? null,
    targetColumn: () => null,
  });
  return evaluate(node, { get: (id) => values[id] ?? null, lookup: () => [], today: "2026-12-09", now: "2026-12-09 10:30" });
}

test("公式文本上限适用于计算中间值和最终值", () => {
  const full = "好".repeat(16384);
  assert.equal(calc('CONCAT({a}, "")', { a: full }), full);
  for (const expr of ['{a} & "x"', 'CONCAT({a},"x")', 'SUBSTITUTE({a},"好","多字")', 'JOIN({a},"xy")']) {
    const a = expr.startsWith("JOIN") ? Array(5000).fill("xx") : full;
    assert.deepEqual(calc(expr, { a }), {err:"#VALUE!"});
  }
});

test("外部库严格导入不能静默丢弃单元格或留下半成品表", () => {
  const { svc } = service();
  assert.throws(() => svc.importNew("过长", [["内容"], ["x".repeat(10001)]], "", true), /无法转换/);
  assert.equal(svc.list().length, 0);
});

test("公式：运算、函数、文字、比较", () => {
  assert.equal(calc("{单价}*{数量}", { 单价: 12.5, 数量: 4 }), 50);
  assert.equal(calc("{a} & \"-\" & {b}", { a: "x", b: 3 }), "x-3");
  assert.equal(calc("IF({状态}=\"完成\", 1, 0)", { 状态: "完成" }), 1);
  assert.equal(calc("if({n} > 10, \"大\", \"小\")", { n: 3 }), "小");
  assert.equal(calc("ROUND(10/3, 2)"), 3.33);
  assert.equal(calc("ROUNDUP(1.01, 0)"), 2);
  assert.equal(calc("SUM(1, 2, {xs})", { xs: [3, 4] }), 10);
  assert.equal(calc("AVERAGE({xs})", { xs: [2, 4] }), 3);
  assert.equal(calc("COUNTA({xs})", { xs: ["a", "", null, "b"] }), 2);
  assert.equal(calc("JOIN({xs}, \"/\")", { xs: ["a", "b"] }), "a/b");
  assert.equal(calc("LEN(\"你好\")"), 2);
  assert.equal(calc("LEFT(\"abcdef\", 2) & MID(\"abcdef\", 3, 2) & RIGHT(\"abcdef\", 1)"), "abcdf");
  assert.equal(calc("SUBSTITUTE(\"a-b-c\", \"-\", \"+\")"), "a+b+c");
  assert.equal(calc("CONTAINS({tags}, \"vip\")", { tags: ["VIP", "老客户"] }), true);
  assert.equal(calc("SWITCH({x}, \"a\", 1, \"b\", 2, 0)", { x: "b" }), 2);
  assert.equal(calc("IFS({n} > 5, \"高\", {n} > 2, \"中\", TRUE, \"低\")", { n: 3 }), "中");
  assert.equal(calc("AND({a}, NOT({b}))", { a: true, b: false }), true);
  assert.equal(calc("ISBLANK({x})", { x: null }), true);
  assert.equal(calc("50%"), 0.5);
  assert.equal(calc("2^10"), 1024);
  assert.equal(calc("-{x} + 1", { x: 5 }), -4);
  // 中文逗号、括号也认
  assert.equal(calc("MAX（1，5，3）"), 5);
});

test("公式：错误值", () => {
  assert.deepEqual(calc("1/0"), { err: "#DIV/0!" });
  assert.deepEqual(calc("\"abc\" * 2"), { err: "#VALUE!" });
  assert.equal(calc("IFERROR(1/0, \"无\")"), "无");
  assert.throws(() => calc("{不存在}"), /没有叫「不存在」的列/);
  assert.throws(() => calc("FOO(1)"), /没有函数/);
  assert.throws(() => calc("(1+2"), /括号/);
  assert.throws(() => calc("单价*2"), /花括号/);
});

test("公式：日期", () => {
  assert.equal(calc("TODAY()"), "2026-12-09");
  assert.equal(calc("{d} + 30", { d: "2026-12-09" }), "2027-01-08");
  assert.equal(calc("{b} - {a}", { a: "2026-12-01", b: "2026-12-09" }), 8);
  assert.equal(calc("DATEADD({d}, 1, \"month\")", { d: "2026-01-31" }), "2026-02-28");
  assert.equal(calc("DATEADD({d}, -1, \"year\")", { d: "2026-03-01" }), "2025-03-01");
  assert.equal(calc("DATEDIF({a}, {b}, \"month\")", { a: "2026-01-15", b: "2026-03-14" }), 1);
  assert.equal(calc("DATEDIF({a}, TODAY())", { a: "2026-12-01" }), 8);
  assert.equal(calc("YEAR({d}) * 100 + MONTH({d})", { d: "2026-12-09" }), 202612);
  assert.equal(calc("WEEKDAY(\"2026-12-13\")"), 7);
  assert.equal(calc("DATE(2026, 2, 30)"), "2026-03-02");
  assert.equal(calc("{d} < \"2027-01-01\"", { d: "2026-12-31" }), true);
});

test("公式改名：引用跟着改，字符串里的不动", () => {
  const f = "{单价}*{数量} & \"{单价}\" & SUM({订单.单价})";
  const out = rewriteRefs(f, (r) => (r === "单价" ? "价格" : r === "订单.单价" ? "订单.价格" : r));
  assert.equal(out, "{价格}*{数量} & \"{单价}\" & SUM({订单.价格})");
});

test("规整输入：数字、日期、相对日期、格式", () => {
  assert.equal(parseNumber("1,234.5"), 1234.5);
  assert.equal(parseNumber("¥88"), 88);
  assert.equal(parseNumber("15%"), 0.15);
  assert.equal(parseNumber("3万"), 30000);
  assert.equal(parseNumber("abc"), null);
  assert.equal(normalizeDate("2026/1/5", false), "2026-01-05");
  assert.equal(normalizeDate("2026年1月5日", false), "2026-01-05");
  assert.equal(normalizeDate("2026-01-05T09:30:00Z", true), "2026-01-05 09:30");
  assert.equal(normalizeDate("2026-13-01", false), null);
  assert.equal(normalizeDate(46000, false), "2025-12-09");
  assert.equal(resolveFilterValue("today-7", "2026-12-09"), "2026-12-02");
  assert.equal(formatNumber(1234.5, { style: "currency", decimals: 2, symbol: "$" }), "$1,234.50");
  assert.equal(formatNumber(0.256, { style: "percent", decimals: 1 }), "25.6%");
  assert.equal(dateBucket("2026-12-09", "month"), "2026-12");
  assert.equal(dateBucket("2026-11-09", "quarter"), "2026-Q4");
  assert.equal(dateBucket("2026-12-09", "week"), "2026-12-07 起的一周");
});

test("CSV：引号、换行、分隔符，类型推断", () => {
  const rows = parseCSV("﻿名称,金额,备注\n苹果,\"1,200\",\"第一行\n第二行\"\n\"说\"\"好\"\"\",3,\n");
  assert.deepEqual(rows, [["名称", "金额", "备注"], ["苹果", "1,200", "第一行\n第二行"], ["说\"好\"", "3", ""]]);
  assert.deepEqual(parseCSV("a\tb\n1\t2"), [["a", "b"], ["1", "2"]]);
  assert.equal(toCSV([["a", "b,c"], ["\"x\"", "y"]]), "﻿a,\"b,c\"\r\n\"\"\"x\"\"\",y\r\n");
  assert.equal(inferType(["1", "2.5", "", "-3"]).type, "number");
  assert.equal(inferType(["2026-01-01", "2026/2/3"]).type, "date");
  assert.equal(inferType(["是", "否", "是"]).type, "checkbox");
  assert.equal(inferType(["待办", "进行中", "完成", "完成", "待办", "完成"]).type, "select");
  assert.equal(inferType(["001", "002"]).type, "text");
});

test("建表、写入、规整、公式列、查询", () => {
  const { svc } = service();
  const t = svc.createTable({
    name: "开销",
    description: "日常开销",
    columns: [
      { name: "事项", type: "text" },
      { name: "金额", type: "number" },
      { name: "日期", type: "date" },
      { name: "类别", type: "select", choices: [{ name: "餐饮", color: "" }] },
      { name: "报销", type: "checkbox" },
      { name: "含税", type: "formula", formula: "ROUND({金额} * 1.06, 2)" },
    ],
  });
  assert.equal(t.columns.length, 6);
  assert.equal(t.views.length, 1);
  const rows = svc.insertRows(t.id, [
    { 事项: "午饭", 金额: "35", 日期: "2026/12/1", 类别: "餐饮", 报销: "否" },
    { 事项: "打车", 金额: 58.5, 日期: "2026-12-03", 类别: "交通", 报销: true },
    { 事项: "咖啡", 金额: "¥22", 日期: "2026-12-05", 类别: "餐饮" },
  ]);
  assert.equal(rows.length, 3);
  const taxCol = t.columns[5].id;
  assert.equal(rows[0].values[taxCol], 37.1);
  // 新选项自动加进列
  const meta = svc.get(t.id)!;
  assert.deepEqual(meta.columns[3].choices!.map((c) => c.name), ["餐饮", "交通"]);
  assert.equal(meta.rows, 3);
  assert.throws(() => svc.insertRows(t.id, [{ 金额: "很多" }]), /要填数字/);
  assert.throws(() => svc.insertRows(t.id, [{ 不存在: 1 }]), /没有「不存在」这一列/);

  const q = svc.query(t.id, { filters: [{ column: "类别", op: "eq", value: "餐饮" }], sorts: [{ column: "金额", desc: true }] });
  assert.equal(q.total, 2);
  assert.equal(q.rows[0].values[t.columns[0].id], "午饭");
  assert.equal(svc.query(t.id, { filters: [{ column: "日期", op: "gte", value: "2026-12-03" }] }).total, 2);
  assert.equal(svc.query(t.id, { filters: [{ column: "报销", op: "eq", value: true }] }).total, 1);
  assert.equal(svc.query(t.id, { filters: [{ column: "含税", op: "gt", value: 50 }] }).total, 1);
  assert.equal(svc.query(t.id, { search: "咖" }).total, 1);

  const s = svc.summarize(t.id, { groupBy: ["类别"], metrics: [{ fn: "sum", column: "金额" }, { fn: "count" }] });
  assert.deepEqual(s.groups.map((g) => [g.key[0], g.values[0], g.values[1]]), [["餐饮", 57, 2], ["交通", 58.5, 1]]);
  const byMonth = svc.summarize(t.id, { groupBy: ["日期:month"], metrics: [{ fn: "sum", column: "金额" }] });
  assert.deepEqual(byMonth.groups.map((g) => [g.key[0], g.values[0]]), [["2026-12", 115.5]]);

  // 改一格，只动这一格
  const r = svc.updateRow(t.id, rows[0].id, { 金额: 40 });
  assert.equal(r.values[taxCol], 42.4);
  assert.equal(r.values[t.columns[0].id], "午饭");
  assert.equal(r.rev, 2);
  // 删除
  assert.equal(svc.deleteRows(t.id, [rows[1].id]), 1);
  assert.equal(svc.get(t.id)!.rows, 2);
});

test("公式：循环引用和写错时拒绝保存", () => {
  const { svc } = service();
  const t = svc.createTable({ name: "T", columns: [{ name: "名", type: "text" }, { name: "a", type: "formula", formula: "1" }] });
  const a = t.columns[1];
  svc.addColumn(t.id, { name: "b", type: "formula", formula: "{a} + 1" });
  assert.throws(() => svc.updateColumn(t.id, a.id, { formula: "{b} + 1" }), /循环引用/);
  assert.throws(() => svc.addColumn(t.id, { name: "c", type: "formula", formula: "{x}" }), /没有叫「x」的列/);
  // 改名：公式跟着改
  const t2 = svc.updateColumn(t.id, a.id, { name: "基数" });
  assert.equal(t2.columns.find((c) => c.name === "b")!.formula, "{基数} + 1");
});

test("关联：两边同步、取值公式、只能一条、删行断开", () => {
  const { svc } = service();
  const customers = svc.createTable({ name: "客户", columns: [{ name: "名称", type: "text" }, { name: "行业", type: "select" }] });
  const orders = svc.createTable({ name: "订单", columns: [{ name: "订单号", type: "text" }, { name: "金额", type: "number" }] });
  const o1 = svc.addColumn(orders.id, { name: "客户", type: "relation", target: { table: "客户" }, single: true });
  const rel = o1.columns.find((c) => c.name === "客户")!;
  const inv = svc.get(customers.id)!.columns.find((c) => c.id === rel.inverse)!;
  assert.equal(inv.name, "订单");
  assert.equal(inv.inverse, rel.id);

  const [c1, c2] = svc.insertRows(customers.id, [{ 名称: "华东机械", 行业: "制造" }, { 名称: "星河科技", 行业: "软件" }]);
  const [a1, a2, a3] = svc.insertRows(orders.id, [
    { 订单号: "A001", 金额: 50000, 客户: "华东机械" },
    { 订单号: "A002", 金额: 30000, 客户: c2.id },
    { 订单号: "A003", 金额: 80000, 客户: "华东机械" },
  ]);
  assert.deepEqual(a1.links[rel.id], [{ id: c1.id, title: "华东机械" }]);
  // 反向列自动有了
  assert.deepEqual(svc.row(customers.id, c1.id)!.values[inv.id], [a1.id, a3.id]);

  // 客户表上用公式汇总订单
  const withSum = svc.addColumn(customers.id, { name: "订单总额", type: "formula", formula: "SUM({订单.金额})" });
  const sumCol = withSum.columns.find((c) => c.name === "订单总额")!;
  assert.equal(svc.row(customers.id, c1.id)!.values[sumCol.id], 130000);
  assert.equal(svc.row(customers.id, c2.id)!.values[sumCol.id], 30000);
  // 订单表经关联取客户的行业
  const withInd = svc.addColumn(orders.id, { name: "行业", type: "formula", formula: "{客户.行业}" });
  const indCol = withInd.columns.find((c) => c.name === "行业")!;
  assert.deepEqual(svc.row(orders.id, a2.id)!.values[indCol.id], ["软件"]);
  // 按关联筛选
  assert.equal(svc.query(orders.id, { filters: [{ column: "客户", op: "eq", value: "华东机械" }] }).total, 2);

  // 从客户那边改关联：订单这边跟着变；订单只能有一个客户，所以 A003 从华东机械挪到星河
  svc.updateRow(customers.id, c2.id, { 订单: [a2.id, a3.id] });
  assert.deepEqual(svc.row(orders.id, a3.id)!.values[rel.id], [c2.id]);
  assert.deepEqual(svc.row(customers.id, c1.id)!.values[inv.id], [a1.id]);
  assert.equal(svc.row(customers.id, c2.id)!.values[sumCol.id], 110000);

  // 关联到不存在的记录
  assert.throws(() => svc.insertRows(orders.id, [{ 订单号: "X", 客户: "没有这家" }]), /找不到「没有这家」/);

  // 删除客户：订单里的关联去掉
  svc.deleteRows(customers.id, [c2.id]);
  assert.equal(svc.row(orders.id, a2.id)!.values[rel.id], undefined);

  // 目标表的列改名：别的表的公式跟着改
  svc.updateColumn(orders.id, orders.columns[1].id, { name: "金额（元）" });
  assert.equal(svc.get(customers.id)!.columns.find((c) => c.id === sumCol.id)!.formula, "SUM({订单.金额（元）})");
  assert.equal(svc.row(customers.id, c1.id)!.values[sumCol.id], 50000);

  // 删除关联列：对方的反向列一起删掉
  svc.deleteColumn(orders.id, rel.id);
  assert.equal(svc.get(customers.id)!.columns.some((c) => c.id === inv.id), false);
});

test("关联笔记和反向链接", () => {
  const { svc } = service({ N1: { title: "华东机械", path: "客户/华东机械.md" }, N2: { title: "周报", path: "周报.md" } });
  const t = svc.createTable({ name: "拜访", columns: [{ name: "主题", type: "text" }, { name: "客户页", type: "relation", target: { note: true } }] });
  const [r] = svc.insertRows(t.id, [{ 主题: "初次拜访", 客户页: "[[华东机械]]" }]);
  const col = t.columns[1];
  assert.deepEqual(r.links[col.id], [{ id: "N1", title: "华东机械" }]);
  assert.deepEqual(svc.backlinks("N1").map((l) => [l.tableName, l.columnName, l.rows.map((x) => x.title)]), [["拜访", "客户页", ["初次拜访"]]]);
  assert.deepEqual(svc.candidates(t.id, col.id, "周").map((x) => x.id), ["N2"]);
});

test("改列类型：按显示的文字转换", () => {
  const { svc } = service();
  const t = svc.createTable({ name: "T", columns: [{ name: "名", type: "text" }, { name: "状态", type: "text" }, { name: "数", type: "text" }] });
  svc.insertRows(t.id, [{ 名: "a", 状态: "完成", 数: "12" }, { 名: "b", 状态: "进行中", 数: "x" }]);
  const t2 = svc.updateColumn(t.id, t.columns[1].id, { type: "select" });
  assert.deepEqual(t2.columns[1].choices!.map((c) => c.name), ["完成", "进行中"]);
  const t3 = svc.updateColumn(t.id, t.columns[2].id, { type: "number" });
  const rows = svc.query(t.id, {}).rows;
  assert.deepEqual(rows.map((r) => r.values[t3.columns[2].id] ?? null), [12, null]);
  // 选项改名：值跟着改
  svc.updateColumn(t.id, t.columns[1].id, { choices: [{ name: "已完成", color: "green" }, { name: "进行中", color: "blue" }], renames: { 完成: "已完成" } });
  assert.equal(svc.query(t.id, {}).rows[0].values[t.columns[1].id], "已完成");
});

test("导入导出、增量同步、回收站", async () => {
  const { svc } = service();
  const csv = "名称,数量,日期,状态\n笔,3,2026-12-01,有货\n本子,10,2026-12-02,缺货\n尺子,1,2026-12-03,有货\n橡皮,5,2026-12-04,有货\n胶水,2,2026-12-05,缺货\n剪刀,4,2026-12-06,有货\n";
  const m = await svc.readMatrix(new TextEncoder().encode(csv), "文具.csv");
  const t = svc.importNew(m.name, m.rows);
  assert.equal(t.name, "文具");
  assert.deepEqual(t.columns.map((c) => c.type), ["text", "number", "date", "select"]);
  assert.equal(t.rows, 6);
  const r = svc.appendMatrix(t.id, [["名称", "数量", "颜色"], ["胶带", "不知道", "红"]]);
  assert.deepEqual(r, { added: 1, skippedCells: 1, unknownColumns: ["颜色"] });
  const out = new TextDecoder("utf-8", { ignoreBOM: true }).decode(svc.exportFile(t.id, "csv").data);
  assert.ok(out.startsWith("﻿名称,数量,日期,状态\r\n笔,3,2026-12-01,有货\r\n"));
  const x = svc.exportFile(t.id, "xlsx");
  assert.equal(x.filename, "文具.xlsx");
  assert.ok(x.data.length > 500);

  const seq = svc.seq();
  svc.updateRow(t.id, svc.query(t.id, {}).rows[0].id, { 数量: 4 });
  const ch = svc.changes(seq);
  assert.equal(ch.rows.length, 1);
  assert.equal(ch.tables.length, 0);

  svc.deleteTable(t.id);
  assert.equal(svc.list().length, 0);
  assert.equal(svc.trash().length, 1);
  svc.restoreTable(t.id);
  assert.equal(svc.get(t.id)!.rows, 7);
  svc.deleteTable(t.id);
  // alarm 按最早到期的那一项安排
  const due = svc.nextPurgeAt()!;
  assert.ok(due > Date.now() + 29 * 86400_000 && due < Date.now() + 31 * 86400_000);
  assert.equal(svc.purgeExpired(due - 2), 0);
  assert.equal(svc.purgeExpired(Date.now() + 31 * 86400_000), 1);
  assert.equal(svc.nextPurgeAt(), null);
  assert.equal(svc.trash().length, 0);
});

test("助理工具：建表、写入、查询汇总、修改", async () => {
  const { svc } = service();
  const tools = Object.fromEntries(svc.tools().map((t) => [t.name, t]));
  const ctx = {} as never;
  const created = await tools.table_create.run!({
    name: "读书", description: "读过的书",
    columns: [{ name: "书名", type: "text" }, { name: "评分", type: "number" }, { name: "标签", type: "multi" }, { name: "读完", type: "date" }],
    rows: [{ 书名: "三体", 评分: 9, 标签: ["科幻"], 读完: "2026-10-01" }, { 书名: "活着", 评分: 8, 标签: "小说, 经典", 读完: "2026-11-15" }],
  }, ctx);
  assert.deepEqual(created.createdTable, { id: svc.list()[0].id, name: "读书" });
  assert.equal(created.files, undefined);
  assert.match(svc.tools()[0].description, /读书：读过的书。列：书名（文本）、评分（数字）/);
  const q = await tools.table_query.run!({ table: "读书", filters: [{ column: "标签", op: "eq", value: "经典" }] }, ctx);
  assert.match(q.text, /共 1 行/);
  assert.match(q.text, /活着/);
  const agg = await tools.table_query.run!({ table: "读书", aggregates: [{ fn: "avg", column: "评分" }, { fn: "count" }] }, ctx);
  assert.match(agg.text, /\| 8\.5 \| 2 \|/);
  const id = /\| (r[0-9a-z]+) \| 活着/.exec(q.text)![1];
  const selected = await tools.table_query.run!({ table: "读书", ids: [id] }, ctx);
  assert.match(selected.text, /活着/);
  assert.doesNotMatch(selected.text, /三体/);
  const selectedAvg = await tools.table_query.run!({ table: "读书", ids: [id], aggregates: [{ fn: "avg", column: "评分" }] }, ctx);
  assert.match(selectedAvg.text, /\| 8 \|/);
  const u = await tools.table_update.run!({ table: "读书", updates: [{ id, values: { 评分: 9.5 } }] }, ctx);
  assert.match(u.text, /9\.5/);
  const bulk = await tools.table_update.run!({ table: "读书", filters: [{ column: "评分", op: "gte", value: 9 }], values: { 标签: ["推荐"] } }, ctx);
  assert.match(bulk.text, /2 行/);
  await assert.rejects(() => tools.table_query.run!({ table: "不存在" }, ctx), /没有找到表格/);
  assert.equal(tools.table_delete_rows.needsApproval!({}), true);
  assert.equal(tools.table_insert.sideEffect, true);
});

test("view：严格协议、稳定引用、字段裁剪、分页、保存筛选与块筛选分组", async () => {
  const { svc } = service();
  const t = svc.createTable({ name: '订单', columns: [{ name: '名称', type: 'text' }, { name: '金额', type: 'number' }, { name: '状态', type: 'text' }] });
  const [name, amount, status] = t.columns.map(c => c.id);
  svc.insertRows(t.id, [{ 名称: 'A', 金额: 10, 状态: '已付' }, { 名称: 'B', 金额: 100, 状态: '未付' }, { 名称: 'C', 金额: 100, 状态: '已付' }]);
  svc.updateTable(t.id, { views: [{ id: 'v1', name: '候选', match: 'any', filters: [{ column: amount, op: 'lt', value: 50 }, { column: status, op: 'eq', value: '未付' }], sorts: [], hidden: [status] }] });
  const spec: ViewSpecV1 = { ...tableViewSpec(t.id, 'v1'), query: { kind: 'rows', columns: [name], pageSize: 1, filters: [{ column: status, op: 'eq', value: '已付' }] }, presentation: { kind: 'table' } };
  const r = svc.view(spec);
  assert.equal(r.data.kind, 'rows');
  if (r.data.kind !== 'rows') throw Error();
  assert.equal(r.data.total, 1);
  assert.deepEqual(r.data.rows[0].values, { [name]: 'A' });
  assert.deepEqual(r.data.rows[0].links, {});
  assert.equal(r.page?.hasMore, false);
  svc.updateTable(t.id, { name: '改名' });
  assert.equal(svc.view(spec).source.table.name, '改名');
  const all = { ...tableViewSpec(t.id), query: { kind: 'rows' as const, pageSize: 1, sorts: [{ column: amount, desc: false }] } };
  const first = svc.view(all), next = svc.view(all, { offset: 1 });
  assert.equal(first.page?.hasMore, true);
  assert.notDeepEqual(first.data, next.data);
  assert.throws(() => svc.view({ ...spec, source: { kind: 'table', tableId: '订单' } }), (e: any) => e.code === 'SOURCE_UNAVAILABLE');
  assert.throws(() => svc.view({ ...spec, source: { ...spec.source, viewId: 'missing' } }), (e: any) => e.code === 'INVALID_REFERENCE');
  assert.throws(() => svc.view({ ...spec, query: { kind: 'rows', columns: ['missing'] } }), (e: any) => e.code === 'INVALID_REFERENCE');
  assert.throws(() => svc.view({ ...spec, query: { kind: 'rows', filters: [{ column: 'missing', op: 'eq', value: 1 }] } }), (e: any) => e.code === 'INVALID_REFERENCE');
  assert.throws(() => validateView({ ...spec, query: { kind: 'rows', pageSize: 201 } }), (e: any) => e.code === 'QUERY_LIMIT_EXCEEDED');
  assert.throws(() => validateView({ ...spec, version: 2 }), (e: any) => e.code === 'UNSUPPORTED_VERSION');
  assert.throws(() => validateView({ ...spec, permissions: { admin: true } }), ViewError);
  assert.throws(() => parseView('table: 订单'), ViewError);
  assert.deepEqual(parseView(viewSource(spec).slice(8, -4)), spec);
  for (const old of ['embed', 'chart']) {
    const url = new URL(`https://local/tables/${old}`);
    const response = await svc.handleHTTP(new Request(url, { method: 'POST', body: '{}' }), ['tables', old], url);
    assert.equal(response.status, 404);
  }
  const url = new URL('https://local/tables/view');
  const response = await svc.handleHTTP(new Request(url, { method: 'POST', body: JSON.stringify({ spec: { ...spec, version: 2 } }) }), ['tables', 'view'], url);
  assert.equal(response.status, 400);
  assert.equal((await response.json() as any).code, 'UNSUPPORTED_VERSION');
});

test("表格页助理的上下文：表结构、视图、勾选的行", () => {
  const { svc } = service();
  assert.equal(svc.contextFor({}), "");
  const t = svc.createTable({ name: "客户", columns: [{ name: "名称", type: "text" }, { name: "规模", type: "number" }] });
  svc.insertRows(t.id, [{ 名称: "甲", 规模: 10 }, { 名称: "乙", 规模: 200 }, { 名称: "丙", 规模: 3000 }]);
  const rows = svc.query(t.id, {}).rows;
  const view = { id: "vbig", name: "大客户", filters: [{ column: t.columns[1].id, op: "gte" as const, value: 100 }], sorts: [], hidden: [] };
  svc.updateTable(t.id, { views: [...svc.get(t.id)!.views, view] });

  const plain = svc.contextFor({ table: { id: t.id, name: "客户" } });
  assert.match(plain, /用户正在看表格「客户」/);
  assert.match(plain, /- 规模：数字/);
  assert.match(plain, /全部 3 行/);

  const inView = svc.contextFor({ table: { id: t.id, name: "客户", view: "vbig" } });
  assert.match(inView, /当前视图「大客户」，筛选：规模 ≥ 100/);
  assert.match(inView, /全部 2 行/);
  assert.doesNotMatch(inView.split("<rows>")[1], /甲/);

  const picked = svc.contextFor({ table: { id: t.id, name: "客户", rows: [rows[0].id] } });
  assert.match(picked, /勾选了这 1 行/);
  assert.doesNotMatch(picked.split("<rows>")[1], /乙/);

  const extra = svc.insertRows(t.id, Array.from({ length: 51 }, (_, i) => ({ 名称: "客户" + i })));
  const many = svc.contextFor({ table: { id: t.id, name: "客户", rows: extra.map((r) => r.id) } });
  assert.ok(many.includes(extra[50].id));
  assert.match(svc.contextFor({ table: { id: "nope", name: "旧表" } }), /已经不存在/);
});

test("一句话写公式：校验、写错时重试一次、试算", async () => {
  const replies = [
    '{"formula": "{单价}*{件数}", "name": "金额"}',
    '好的：```json\n{"formula": "={单价}*{数量}", "name": "金额", "explain": "单价乘数量"}\n```',
  ];
  const asks: string[] = [];
  const { svc } = service({}, async (_s, u) => { asks.push(u); return replies.shift() ?? "{}"; });
  const t = svc.createTable({ name: "订单", columns: [{ name: "名称", type: "text" }, { name: "单价", type: "number" }, { name: "数量", type: "number" }] });
  svc.insertRows(t.id, [{ 名称: "A", 单价: 2.5, 数量: 4 }, { 名称: "B", 单价: 3 }]);
  const r = await svc.suggestFormula(t.id, "单价乘以数量");
  assert.equal(r.formula, "{单价}*{数量}");
  assert.equal(r.name, "金额");
  assert.equal(r.explain, "单价乘数量");
  assert.deepEqual(r.preview, [{ title: "A", value: "10" }, { title: "B", value: "0" }]);
  assert.equal(asks.length, 2);
  assert.match(asks[1], /件数/);
  assert.equal(svc.get(t.id)!.columns.length, 3);

  await assert.rejects(svc.suggestFormula(t.id, "乱来"), /没能写出可用的公式/);
  await assert.rejects(service().svc.suggestFormula(t.id, "x"), /没有可用的模型/);
});

test("导入预览和整理方案：找表头、跳过合计、按方案导入、助理的方案先校验", async () => {
  const { previewOf, checkPlan, applyPlan } = await import("../src/tables/importPlan");
  const rows = [
    ["2026 年销售报表", "", ""],
    ["", "", ""],
    ["客户", "金额", "备注"],
    ["甲", "1,200", ""],
    ["乙", "300", ""],
    ["", "", ""],
    ["合计", "1500", ""],
  ];
  const p = previewOf("销售", rows);
  assert.equal(p.plan.headerRow, 2);
  assert.equal(p.width, 3);
  assert.deepEqual(p.plan.columns.map((c) => [c.name, c.keep]), [["客户", true], ["金额", true], ["备注", true]]);

  assert.throws(() => checkPlan({ headerRow: 99, columns: [] }, 7, 3), /headerRow/);
  assert.throws(() => checkPlan({ headerRow: 2, columns: [{ source: 0 }, { source: 0 }] }, 7, 3), /两次/);
  assert.throws(() => checkPlan({ headerRow: 2, columns: [{ source: 0, keep: false }] }, 7, 3), /至少/);
  const plan = checkPlan({ name: "销售", headerRow: 2, skipWhen: ["合计"], columns: [{ source: 1, name: "金额", type: "number" }, { source: 0, name: "客户", type: "relation" }, { source: 2, name: "备注", keep: false }] }, 7, 3);
  assert.equal(plan.columns[1].type, "text");
  const { columns, matrix } = applyPlan(rows, plan);
  assert.deepEqual(columns.map((c) => c.name), ["金额", "客户"]);
  assert.deepEqual(matrix, [["金额", "客户"], ["1,200", "甲"], ["300", "乙"]]);

  let reply = '{"headerRow": 2, "skipWhen": ["合计"], "columns": [{"source": 0, "name": "客户", "type": "text"}, {"source": 1, "name": "金额", "type": "number"}], "note": "去掉了标题和合计"}';
  const { svc } = service({}, async () => reply);
  const suggested = await svc.suggestImportPlan(p);
  assert.equal(suggested.name, "销售");
  assert.equal(suggested.note, "去掉了标题和合计");
  assert.deepEqual(suggested.columns.find((c) => c.source === 2), { source: 2, name: "备注", type: "text", keep: false });
  const tooMany = [rows[0], rows[1], rows[2], ...Array(20001).fill(["甲", "1", ""])];
  assert.throws(() => svc.importWithPlan(tooMany, suggested), /最多 20000 行/);
  assert.throws(() => svc.importPreview("超宽", [Array(121).fill("列")]), /最多 120 列/);
  assert.equal(svc.list().length, 0);
  const invalid = svc.importWithPlan([...rows, ["丙", "不是金额", ""]], suggested);
  assert.equal(invalid.skippedCells, 1);
  const t = svc.importWithPlan(rows, suggested);
  assert.equal(t.rows, 2);
  assert.deepEqual(svc.query(t.id, {}).rows.map((r) => r.values[t.columns[1].id]), [1200, 300]);
  reply = "不知道";
  await assert.rejects(svc.suggestImportPlan(p), /没能整理出可用的方案/);
});

test("view 聚合：补齐月份、拆分、筛选、占比、严格引用、AI 输出稳定 ID", async () => {
  const { svc } = service();
  const t = svc.createTable({ name: "订单", columns: [{ name: "订单号", type: "text" }, { name: "金额", type: "number", format: { style: "currency", symbol: "¥" } }, { name: "日期", type: "date" }, { name: "渠道", type: "select" }, { name: "状态", type: "select" }] });
  svc.insertRows(t.id, [
    { 订单号: "1", 金额: 100, 日期: "2026-01-05", 渠道: "线上", 状态: "已付" },
    { 订单号: "2", 金额: 50, 日期: "2026-01-20", 渠道: "线下", 状态: "已付" },
    { 订单号: "3", 金额: 30, 日期: "2026-03-02", 渠道: "线上", 状态: "待付" },
    { 订单号: "4", 金额: 200, 日期: "2026-03-09", 渠道: "线上", 状态: "已付" },
  ]);

  const col = (name: string) => t.columns.find(c => c.name === name)!.id;
  const chart = (query: Partial<Extract<ViewSpecV1['query'], { kind: 'aggregate' }>>, type: 'bar' | 'line' | 'share' = 'bar') => {
    const spec: ViewSpecV1 = { version: 1, source: { kind: 'table', tableId: t.id }, query: { kind: 'aggregate', groupBy: [{ columnId: col('日期'), bucket: 'month' }], metrics: [{ id: 'sum', fn: 'sum', columnId: col('金额') }], ...query }, presentation: { kind: 'chart', chartType: type } };
    const r = svc.view(spec);
    if (r.data.kind !== 'aggregate') throw Error();
    return r.data.chart;
  };
  const line = chart({}, 'line');
  assert.deepEqual(line.labels, ['2026-01', '2026-02', '2026-03']);
  assert.deepEqual(line.series[0].values, [150, 0, 230]);
  assert.equal(line.rows, 4);
  const split = chart({ seriesColumnId: col('渠道'), metrics: [{ id: 'n', fn: 'count' }], filters: [{ column: col('状态'), op: 'eq', value: '已付' }] });
  assert.deepEqual(split.series.map(s => [s.name, s.values]), [['线上', [1, 0, 1]], ['线下', [1, 0, 0]]]);
  const share = chart({ groupBy: [{ columnId: col('渠道') }] }, 'share');
  assert.deepEqual(share.series[0].values, [330, 50]);
  const top = chart({ groupBy: [{ columnId: col('订单号') }], groupLimit: 2 });
  assert.deepEqual(top.labels, ['4', '1']);
  assert.equal(top.more, 2);
  assert.throws(() => chart({ metrics: [{ id: 'bad', fn: 'sum', columnId: 'missing' }] }), ViewError);
  assert.throws(() => chart({ seriesColumnId: col('渠道') }, 'share'), ViewError);
  assert.throws(() => chart({ groupBy: [{ columnId: col('渠道'), bucket: 'month' }] }), ViewError);
  const tool = svc.tools().find(x => x.name === 'table_chart')!;
  const out = await tool.run({ table: '订单', type: 'line', x: '日期:month', y: [{ fn: 'sum', column: '金额' }] }, {} as never);
  const text = (out as { text: string }).text;
  const spec = parseView(/```view\n([\s\S]*?)\n```/.exec(text)![1]);
  assert.equal(spec.source.tableId, t.id);
  assert.equal(spec.query.kind, 'aggregate');
  assert.equal(svc.view(spec).data.kind, 'aggregate');

});

test("笔记里的 Markdown 表格转成表格：去掉行内标记、推断类型、重名加编号、不是表格时拒绝", async () => {
  const { plainCell } = await import("../src/tables/cells");
  assert.equal(plainCell("**加粗** `代码` [[笔记|别名]] [[项目#进度]] [文字](https://x.y) ~~删~~ ==亮== *斜* a_b_c<br>换行"), "加粗 代码 别名 项目 文字 删 亮 斜 a_b_c 换行");
  const { svc } = service();
  const md = "| 名称 | 金额 | 日期 | 备注 |\n| --- | ---: | :-: | --- |\n| **苹果** | 12.5 | 2026-12-01 | a\\|b |\n|  |  |  |  |\n| 香蕉 | 3 | 2026-12-02 | `x` |";
  const t = svc.fromMarkdown("水果", md);
  assert.equal(t.name, "水果");
  assert.deepEqual(t.columns.map((c) => [c.name, c.type]), [["名称", "text"], ["金额", "number"], ["日期", "date"], ["备注", "text"]]);
  const rows = svc.query(t.id, {}).rows;
  assert.equal(rows.length, 2, "空行跳过");
  assert.deepEqual(Object.values(rows[0].values), ["苹果", 12.5, "2026-12-01", "a|b"]);
  assert.equal(svc.fromMarkdown("水果", md).name, "水果 2");
  assert.throws(() => svc.fromMarkdown("x", "只是一段文字\n第二行"), /不是 Markdown 表格/);
});

test("修改记录：新增、修改、删除都记下来，各自能恢复；关联跟着回来；导入整张表不记", () => {
  const { svc } = service();
  const customers = svc.createTable({ name: "客户", columns: [{ name: "名称", type: "text" }, { name: "行业", type: "select" }] });
  const orders = svc.createTable({ name: "订单", columns: [{ name: "订单号", type: "text" }, { name: "金额", type: "number" }] });
  const rel = svc.addColumn(orders.id, { name: "客户", type: "relation", target: { table: "客户" }, single: true }).columns.find((c) => c.name === "客户")!;
  const inv = svc.get(customers.id)!.columns.find((c) => c.id === rel.inverse)!;
  const [c1] = svc.insertRows(customers.id, [{ 名称: "华东机械", 行业: "制造" }]);
  const [a1] = svc.insertRows(orders.id, [{ 订单号: "A001", 金额: 50000, 客户: "华东机械" }], { by: "assistant" });

  // 新增：记一条；客户那边因为关联跟着变的不另记
  let h = svc.history(orders.id);
  assert.equal(h.entries.length, 1);
  assert.equal(h.entries[0].action, "add");
  assert.equal(h.entries[0].actor, "assistant");
  assert.equal(h.entries[0].title, "A001");
  assert.deepEqual(h.entries[0].fields.map((f) => [f.name, f.value]), [["订单号", "A001"], ["金额", "50000"], ["客户", "华东机械"]]);
  assert.equal(svc.history(customers.id).entries.length, 1, "客户表只有自己那次新增");

  // 修改：只记变了的列，带改之前的值；没变的不记
  svc.updateRow(orders.id, a1.id, { 金额: 80000 });
  svc.updateRow(orders.id, a1.id, { 金额: 80000 });
  h = svc.history(orders.id);
  assert.equal(h.entries.length, 2);
  assert.equal(h.entries[0].action, "update");
  assert.equal(h.entries[0].actor, "user");
  assert.deepEqual(h.entries[0].fields.map((f) => [f.name, f.old, f.value]), [["金额", "50000", "80000"]]);
  // 恢复修改：改回去，原记录标成已恢复，恢复本身也记一条
  svc.restoreLog(orders.id, h.entries[0].n);
  assert.equal(svc.row(orders.id, a1.id)!.values[orders.columns[1].id], 50000);
  h = svc.history(orders.id);
  assert.equal(h.entries[0].actor, "restore");
  assert.equal(h.entries[1].undone, true);
  assert.throws(() => svc.restoreLog(orders.id, h.entries[1].n), /已经恢复过了/);

  // 删除：整行的值都留着；恢复后 id 不变，关联两边都回来
  svc.deleteRows(orders.id, [a1.id]);
  assert.equal(svc.row(orders.id, a1.id), null);
  assert.equal(svc.row(customers.id, c1.id)!.values[inv.id], undefined);
  h = svc.history(orders.id);
  assert.equal(h.entries[0].action, "delete");
  assert.equal(h.entries[0].restorable, true);
  svc.restoreLog(orders.id, h.entries[0].n);
  const back = svc.row(orders.id, a1.id)!;
  assert.equal(back.values[orders.columns[0].id], "A001");
  assert.deepEqual(back.values[rel.id], [c1.id]);
  assert.deepEqual(svc.row(customers.id, c1.id)!.values[inv.id], [a1.id]);
  assert.equal(svc.query(orders.id, {}).total, 1);

  // 只看一行的；翻页
  assert.ok(svc.history(orders.id, { row: a1.id }).entries.every((e) => e.rowId === a1.id));
  const page = svc.history(orders.id, { limit: 2 });
  assert.equal(page.entries.length, 2);
  assert.equal(page.more, true);
  assert.ok(svc.history(orders.id, { limit: 2, before: page.entries[1].n }).entries[0].n < page.entries[1].n);

  // 恢复新增 = 删掉那一行；行已经不在的修改不能恢复
  const [a2] = svc.insertRows(orders.id, [{ 订单号: "A002", 金额: 1 }]);
  svc.updateRow(orders.id, a2.id, { 金额: 2 });
  const addLog = svc.history(orders.id, { row: a2.id }).entries.find((e) => e.action === "add")!;
  svc.restoreLog(orders.id, addLog.n);
  assert.equal(svc.row(orders.id, a2.id), null);
  const upd = svc.history(orders.id, { row: a2.id }).entries.find((e) => e.action === "update")!;
  assert.equal(upd.restorable, false);
  assert.throws(() => svc.restoreLog(orders.id, upd.n), /这一行已经不在了/);
  assert.throws(() => svc.restoreLog(orders.id, 99999), /不存在/);

  // 列删了：记录还在，列名标成已删除
  svc.deleteColumn(orders.id, orders.columns[1].id);
  assert.ok(svc.history(orders.id).entries.some((e) => e.fields.some((f) => f.name === "（已删除的列）")));

  // 导入整张新表不记（几千行的导入不该淹没记录）
  const imp = svc.importNew("库存", [["名称", "数量"], ["甲", "1"], ["乙", "2"]]);
  assert.equal(svc.history(imp.id).entries.length, 0);
  // 往已有的表里追加：记成「导入文件」
  svc.appendMatrix(imp.id, [["名称", "数量"], ["丙", "3"]]);
  assert.deepEqual(svc.history(imp.id).entries.map((e) => [e.action, e.actor, e.title]), [["add", "import", "丙"]]);
});

test("记录建议：校验、去重、接受才写进表格、忽略、给提取用的表格概况", () => {
  const { svc, events } = service();
  const customers = svc.createTable({ name: "客户", columns: [{ name: "名称", type: "text" }, { name: "行业", type: "select", choices: [{ id: "x", name: "制造" }] }, { name: "预算", type: "number" }, { name: "翻倍", type: "formula", formula: "{预算}*2" }] });
  const [c1] = svc.insertRows(customers.id, [{ 名称: "华东机械", 行业: "制造", 预算: 100 }]);

  const ctx = svc.extractContext("今天和华东机械的王总聊了预算");
  assert.match(ctx, /表格「客户」/);
  assert.match(ctx, /行业（单选：制造）/);
  assert.match(ctx, /对话里提到的已有记录/);
  assert.match(ctx, /华东机械/);
  assert.doesNotMatch(ctx, /翻倍/, "公式列不让填");
  assert.doesNotMatch(svc.extractContext("随便聊聊"), /对话里提到的已有记录/);

  events.length = 0;
  const added = svc.suggestRows([
    { table: "客户", action: "add", values: { 名称: "星河科技", 行业: "软件", 预算: "20万", 翻倍: 5, 没有的列: 1 }, reason: "新客户" },
    { table: "客户", action: "update", row: "华东机械", values: { 预算: 300, 行业: "制造" }, reason: "预算涨了" },
    { table: "客户", action: "update", row: "没有这家", values: { 预算: 1 } },
    { table: "客户", action: "update", row: c1.id, values: { 预算: 100 } },
    { table: "不存在的表", action: "add", values: { 名称: "x" } },
  ], { source: "周会", conv: "CONV" });
  assert.deepEqual(added, { written: [], queued: [{ id: customers.id, name: "客户" }] });
  assert.ok(events.includes(customers.id));
  assert.equal(svc.query(customers.id, {}).total, 1, "建议不直接写进表格");
  assert.deepEqual(svc.suggestionCounts(), { [customers.id]: 2 });
  let list = svc.suggestions(customers.id);
  assert.equal(list.length, 2);
  const add = list.find((s) => s.action === "add")!;
  const upd = list.find((s) => s.action === "update")!;
  assert.deepEqual(add.fields.map((f) => f.name), ["名称", "行业", "预算"]);
  assert.equal(add.source, "周会");
  assert.equal(upd.rowId, c1.id);
  assert.equal(upd.rowTitle, "华东机械");
  assert.deepEqual(upd.fields.map((f) => [f.name, f.old, f.value]), [["预算", "100", "300"]], "和现在一样的列不提");

  // 同样的建议不重复；表里已经有的记录不再建议新增
  assert.deepEqual(svc.suggestRows([
    { table: "客户", action: "add", values: { 名称: "星河科技", 行业: "软件", 预算: "20万" } },
    { table: "客户", action: "add", values: { 名称: "华东机械" } },
  ], { source: "周会", conv: "CONV" }), { written: [], queued: [] });

  // 接受：写进表格，修改记录里是「接受建议」
  const row = svc.acceptSuggestion(customers.id, add.id);
  assert.equal(row.values[customers.columns[0].id], "星河科技");
  assert.equal(row.values[customers.columns[2].id], 200000);
  assert.equal(svc.history(customers.id).entries[0].actor, "suggestion");
  svc.acceptSuggestion(customers.id, upd.id);
  assert.equal(svc.row(customers.id, c1.id)!.values[customers.columns[2].id], 300);
  assert.deepEqual(svc.suggestionCounts(), {});
  assert.throws(() => svc.acceptSuggestion(customers.id, upd.id), /建议不存在/);

  // 忽略；要改的行删了
  svc.suggestRows([{ table: "客户", action: "update", row: "华东机械", values: { 预算: 500 } }, { table: "客户", action: "add", values: { 名称: "丙" } }], { source: "", conv: null });
  list = svc.suggestions(customers.id);
  svc.rejectSuggestion(customers.id, list.find((s) => s.action === "add")!.id);
  svc.deleteRows(customers.id, [c1.id]);
  list = svc.suggestions(customers.id);
  assert.equal(list.length, 1);
  assert.equal(list[0].missing, true);
  assert.throws(() => svc.acceptSuggestion(customers.id, list[0].id), /已经不在了/);

  // 直接写：校验过的马上写进表格（修改记录里是助理写的），不留建议
  const live = svc.insertRows(customers.id, [{ 名称: "甲", 预算: 1 }])[0];
  const direct = svc.suggestRows([
    { table: "客户", action: "add", values: { 名称: "丁", 预算: 7 } },
    { table: "客户", action: "update", row: "甲", values: { 预算: 9 } },
  ], { source: "", conv: null, direct: true });
  assert.deepEqual(direct, { written: [{ id: customers.id, name: "客户" }], queued: [] });
  assert.equal(svc.row(customers.id, live.id)!.values[customers.columns[2].id], 9);
  assert.ok(svc.query(customers.id, { search: "丁" }).total === 1);
  assert.deepEqual(svc.history(customers.id, { limit: 2 }).entries.map((e) => [e.action, e.actor]), [["update", "assistant"], ["add", "assistant"]]);
  assert.equal(svc.suggestions(customers.id).filter((x) => !x.missing).length, 0);
});

test("直接导入保留表头之后才出现的列，实时分享超限时拒绝返回", () => {
  const { svc } = service({});
  const t = svc.importNew("名单", [["姓名"], ...Array(201).fill(["甲"]), ["乙", "备注"]]);
  assert.equal(t.columns.length, 2);
  assert.deepEqual(svc.shareContent(t.id + ":" + t.views[0].id)?.table?.rows.at(-1), ["乙", "备注"]);
  const large = svc.importNew("大表", [["内容"], ...Array(70).fill(["甲".repeat(9000)])]);
  assert.throws(() => svc.shareContent(large.id + ":" + large.views[0].id), /分享内容过大/);
});

test("整批删除核对选择时的版本，确认期间有一行变化也不删除", () => {
  const { svc }=service();
  const table=svc.createTable({name:"选择测试",columns:[{name:"姓名",type:"text"}]});
  const rows=svc.insertRows(table.id,[{姓名:"甲"},{姓名:"乙"}]);
  const ids=rows.map(r=>r.id), revs=rows.map(r=>r.rev), seq=svc.seq();
  svc.updateRow(table.id,ids[0],{姓名:"丙"});
  assert.throws(()=>svc.deleteRows(table.id,ids,"user",revs),/所选行已变化/);
  const current=svc.query(table.id,{}).rows.map(r=>r.rev);
  assert.throws(()=>svc.deleteRows(table.id,ids,"user",current,seq),/所选行已变化/);
  assert.equal(svc.query(table.id,{}).total,2);
  assert.equal(svc.deleteRows(table.id,ids,"user",current,svc.seq()),2);
});

test("个人表格每页 300 行，边界及一万行不重不漏", () => {
  const {svc}=service();
  const table=svc.createTable({name:"分页",columns:[{name:"姓名",type:"text"}]});
  const ids:string[]=[];
  for (const total of [999,1000,1001,1100,10000]) {
    while (ids.length < total) {
      const start = ids.length;
      ids.push(...svc.insertRows(table.id, Array.from({length: Math.min(1000, total-start)}, (_,i) => ({姓名:"客户"+(i+start)}))).map(r=>r.id));
    }
    const loaded:string[]=[];
    while (loaded.length<total) {
      const page=svc.query(table.id,{offset:loaded.length,limit:300});
      assert.equal(page.total,total);
      assert.equal(page.rows.length,Math.min(300,total-loaded.length));
      loaded.push(...page.rows.map(r=>r.id));
    }
    assert.deepEqual(loaded,ids);
  }
});

test("超过 JS 安全整数范围的数值在数字列报错且导入时自动识别为文本 (#416)", () => {
  const { svc } = service();
  const t = svc.createTable({ name: "单号", columns: [{ name: "名称", type: "text" }, { name: "金额", type: "number" }] });
  assert.throws(() => svc.insertRows(t.id, [{ 名称: "A", 金额: "9007199254740993" }]), /超出整数安全范围/);
  assert.throws(() => svc.insertRows(t.id, [{ 名称: "A", 金额: "12345678901234567890" }]), /超出整数安全范围/);
  const imported = svc.importNew("订单号", [["订单号", "数量"], ["9007199254740993", "10"], ["9007199254740994", "20"]]);
  assert.equal(imported.columns[0].type, "text");
  assert.equal(imported.columns[1].type, "number");
  const rows = svc.query(imported.id, {}).rows;
  assert.equal(rows[0].values[imported.columns[0].id], "9007199254740993");
});


test("Excel 工作簿按原行关联，跨表引用、混合运算和汇总随源记录变化", async () => {
  const { makeXlsx } = await import("../src/export/xlsx");
  const { svc } = service();
  const data = makeXlsx([
    { name:"订单", rows:[
      ["产品","数量","单价","金额","总价","不能转换"],
      ["甲",3,"='价格 表'!$B2","=B2*C2","=SUM('价格 表'!$B$2:$B$3)","=VLOOKUP(A2,A:B,2,0)"],
      ["乙",4,"='价格 表'!$B3","=B3*C3","=SUM('价格 表'!$B$2:$B$3)",88],
    ] },
    { name:"价格 表",rows:[["产品","价格"],["同名",25],["同名",30]] },
  ],"测试");
  const send = async (path:string) => {
    const url = new URL("https://example.test/tables/"+path);
    const res = await svc.handleHTTP(new Request(url,{method:"POST",body:data}),url.pathname.slice(1).split("/"),url);
    const value = await res.json() as any;
    assert.equal(res.status,200,JSON.stringify(value));
    return value;
  };
  const preview = await send("import/preview?filename=test.xlsx");
  assert.deepEqual(preview.workbook,{sheets:["订单","价格 表"],linked:6,staticCells:1});
  const imported = await send("import?filename=test.xlsx&workbook=1");
  const [orders,prices] = imported.tableIds;
  const cols = svc.get(orders)!.columns;
  const values = () => svc.query(orders,{}).rows.map(r=>cols.slice(3,5).map(c=>r.values[c.id]));
  assert.deepEqual(values(),[[75,55],[120,55]]);
  svc.updateRow(prices,svc.rowsOf(prices)[0].id,{"价格":42});
  assert.deepEqual(values(),[[126,72],[120,72]]);
  assert.notEqual(cols[5].type,"formula");
  assert.equal(cols.filter(c=>c.type==="relation").length,2);
});

test("工作簿不链接外部、循环或缺失的引用，不覆盖手填值", async () => {
  const { makeXlsx } = await import("../src/export/xlsx");
  const { xlsxSheets } = await import("../src/attach/office");
  const { svc } = service();
  const sheets = await xlsxSheets(makeXlsx([
    {name:"A",rows:[["名","环","外部","缺失","手填"],["a","=B!B2","=[Other.xlsx]B!A2","=B!A8","=B!A2"],["b","=B!B2","=[Other.xlsx]B!A2","=B!A8","保留"]]},
    {name:"B",rows:[["名","环"],["b","=A!B2"]]},
  ],"test"));
  const result = svc.importWorkbook("test",sheets);
  assert.equal(result.summary.linked,0);
  assert.equal(result.summary.staticCells,8);
  const first = result.tables[0];
  assert.equal(svc.query(first.id,{}).rows[1].values[first.columns[4].id],"保留");
});

test("共享公式以实际行号平移，绝对行固定，跳过缺失行和隐藏表", async () => {
  const { ZipWriter } = await import("../src/export/zip");
  const zip = new ZipWriter();
  zip.add("xl/workbook.xml", '<workbook><sheets><sheet name="订单" r:id="a"/><sheet name="价目" r:id="b"/><sheet name="私密" state="veryHidden" r:id="c"/></sheets></workbook>');
  zip.add("xl/_rels/workbook.xml.rels", '<Relationships>'+["a","b","c"].map(id=>`<Relationship Id="${id}" Type="worksheet" Target="worksheets/${id}.xml"/>`).join("")+'</Relationships>');
  zip.add("xl/worksheets/a.xml", `<worksheet><sheetData>
    <row r="1"><c r="A1" t="str"><v>商品</v></c><c r="B1" t="str"><v>金额</v></c><c r="C1" t="str"><v>隐藏</v></c></row>
    <row r="2"><c r="A2" t="str"><v>甲</v></c><c r="B2"><f t="shared" si="1">价目!B2+价目!B$2</f><v>1</v></c><c r="C2"><f>私密!B2</f><v>7</v></c></row>
    <row r="5"><c r="A5" t="str"><v>乙</v></c><c r="B5"><f t="shared" si="1"/><v>2</v></c><c r="C5"><f>私密!B5</f><v>9</v></c></row>
  </sheetData></worksheet>`);
  for (const id of ["b","c"]) zip.add("xl/worksheets/"+id+".xml", `<worksheet><sheetData>
    <row r="1"><c r="B1" t="str"><v>价</v></c></row>
    <row r="2"><c r="B2"><v>12</v></c></row><row r="5"><c r="B5"><v>30</v></c></row>
  </sheetData></worksheet>`);
  const { svc } = service();
  const {workbook} = await svc.readMatrix(zip.finish(),"sample.xlsx");
  const {tables:[orders],summary} = svc.importWorkbook("sample",workbook!);
  assert.deepEqual(summary,{sheets:["订单","价目"],linked:2,staticCells:2});
  assert.deepEqual(svc.query(orders.id,{}).rows.map(r=>orders.columns.slice(1,3).map(c=>r.values[c.id])),[[24,7],[42,9]]);
});

test("Excel 精确查找按键动态匹配，支持改键和更新价格", async () => {
  const { makeXlsx } = await import("../src/export/xlsx");
  const { xlsxSheets } = await import("../src/attach/office");
  const { svc } = service();
  const sheets = await xlsxSheets(makeXlsx([
    {name:"订单",rows:[["产品","V","X"],["乙","=VLOOKUP(A2,价格!$A$2:$B$3,2,FALSE)","=_xlfn.XLOOKUP(A2,价格!A2:A3,价格!B2:B3)"]]},
    {name:"价格",rows:[["产品","价格"],["甲",12],["乙",20]]},
  ],"test"));
  const {tables:[order,prices],summary} = svc.importWorkbook("查找",sheets);
  assert.equal(summary.linked,2);
  const values = () => order.columns.slice(1,3).map(c=>svc.query(order.id,{}).rows[0].values[c.id]);
  assert.deepEqual(values(),[20,20]);
  svc.updateRow(order.id,svc.rowsOf(order.id)[0].id,{"产品":"甲"});
  assert.deepEqual(values(),[12,12]);
  svc.updateRow(prices.id,svc.rowsOf(prices.id)[0].id,{"价格":32});
  assert.deepEqual(values(),[32,32]);
});

test("工作簿往返保留跨页公式、关联、工作表顺序；视图导出只含一页",async()=>{
  const {makeXlsx} = await import("../src/export/xlsx");
  const {xlsxSheets} = await import("../src/attach/office");
  const {svc} = service();
  const {tables:[orders,prices]} = svc.importWorkbook("报价",await xlsxSheets(makeXlsx([
    {name:"订单",rows:[["品名","价格","合计","报价","查询"],["甲","=价格!B2","=SUM(价格!B2:B3)","=价格!B2*2","=VLOOKUP(A2,价格!A2:B3,2,FALSE)"]]},
    {name:"价格",rows:[["名称","价格"],["甲",12],["乙",20]]}
  ],"报价")));
  svc.createTable({name:"其他"});
  svc.renameSheet(prices.id,"O'Brien 价格");
  svc.updateRow(prices.id,svc.rowsOf(prices.id)[1].id,{"名称":"=1+1"});
  const file = svc.exportFile(orders.id,"xlsx");
  const sheets = await xlsxSheets(file.data);
  assert.deepEqual(sheets.map(s=>s.name),["订单","O'Brien 价格"]);
  assert.equal(sheets[1].formulas.length,0);
  assert.equal(sheets[1].rows[2][0],"=1+1");
  assert.equal(sheets[0].formulas[0].text,"'O''Brien 价格'!B2");
  assert.equal((await xlsxSheets(svc.exportFile(prices.id,"xlsx",{filters:[]}).data)).length,1);
  const {tables:[o,p],summary} = svc.importWorkbook("副本",sheets);
  assert.equal(summary.linked,4);
  assert.equal(o.columns.length,orders.columns.length);
  assert.notEqual(o.workbook?.id,orders.workbook?.id);
  svc.updateRow(p.id,svc.rowsOf(p.id)[0].id,{"价格":45});
  assert.deepEqual(svc.matrix(o.id).rows[0].slice(1,5),[45,65,90,45]);
  assert.equal(svc.matrix(orders.id).rows[0][1],12);
});

test("工作簿往返保留双向手动关联",async()=>{
  const {xlsxSheets} = await import("../src/attach/office");
  const {svc} = service();
  const a = svc.importNew("计划",[["名称"],["甲"]]);
  const b = svc.addSheet(a.id,"项目");
  const col = svc.addColumn(a.id,{type:"relation",name:"项目",target:{table:b.id},twoWay:true}).columns[1];
  const ids = svc.insertRows(b.id,[{[b.columns[0].id]:"X"},{[b.columns[0].id]:"Y"}]).map(r=>r.id);
  svc.updateRow(a.id,svc.rowsOf(a.id)[0].id,{[col.id]:ids});
  const {tables:[x,y]} = svc.importWorkbook("副本",await xlsxSheets(svc.exportFile(b.id,"xlsx").data));
  assert.equal(x.columns[1].inverse,y.columns.at(-1)!.id);
  assert.deepEqual(svc.rowsOf(x.id)[0].values[x.columns[1].id],svc.rowsOf(y.id).map(r=>r.id));
  svc.updateRow(x.id,svc.rowsOf(x.id)[0].id,{[x.columns[1].id]:[]});
  assert.ok(svc.rowsOf(y.id).every(r=>!r.values[y.columns.at(-1)!.id]));
});

test("调整行序后合计仍引用原记录，恢复同名工作表时避免重名",async()=>{
  const {makeXlsx} = await import("../src/export/xlsx");
  const {xlsxSheets} = await import("../src/attach/office");
  const {svc}=service();
  const {tables:[a,b]} = svc.importWorkbook("盘点",await xlsxSheets(makeXlsx([
    {name:"合计",rows:[["品名","数量"],["合计","=SUM(库存!B2:B3)"]]},
    {name:"库存",rows:[["品名","数量"],["甲",3],["乙",5],["丙",90]]}
  ],"盘点")));
  const rows=svc.rowsOf(b.id);
  svc.moveRows(b.id,[rows[2].id],rows[1].id);
  const {tables:[copy]}=svc.importWorkbook("副本",await xlsxSheets(svc.exportFile(a.id,"xlsx").data));
  assert.equal(svc.matrix(copy.id).rows[0][1],8);
  assert.equal(copy.columns[1].type,"formula");
  const c=svc.addSheet(a.id,"备注");
  svc.deleteTable(c.id);
  svc.renameWorkbook(a.id,"新盘点");
  svc.addSheet(a.id,"备注");
  const restored=svc.restoreTable(c.id);
  assert.equal(restored.workbook?.name,"新盘点");
  assert.equal(restored.workbook?.sheet,"备注 (2)");
});

test("目录按整本删除批次计数，旧的单页删除独立，过期的删除确认不影响新工作表",async()=>{
  const {svc}=service();
  const a=svc.createTable({name:"报价"});
  const b=svc.addSheet(a.id,"价格");
  const old=svc.addSheet(a.id,"旧版");
  svc.deleteTable(old.id);
  const single=svc.createTable({name:"保留"});
  const call=async(path:string,ids?:string[])=>{
    const url=new URL("https://local/tables"+path);
    return svc.handleHTTP(new Request(url,ids?{method:"DELETE",body:JSON.stringify({sheets:ids})}:{}),url.pathname.slice(1).split("/"),url);
  };
  const path="/"+b.id+"/workbook";
  assert.equal((await call(path,[b.id])).status,409);
  assert.equal(svc.list().length,3);
  assert.equal((await call(path,[b.id,a.id])).status,200);
  const page=await (await call("?directory=1")).json() as {tables:{id:string;columnCount:number}[];trash:{name:string;id:string}[]};
  assert.deepEqual(page.tables.map(t=>t.id),[single.id]);
  assert.equal(page.tables[0].columnCount,single.columns.length);
  assert.ok(!("columns" in page.tables[0]));
  assert.equal(page.trash.length,2);
  svc.restoreTable(page.trash.find(t=>t.name==="报价")!.id);
  assert.deepEqual(svc.sheets(svc.get(a.id)!).map(t=>t.id),[a.id,b.id]);
  assert.deepEqual(svc.trash().map(t=>t.id),[old.id]);
  assert.equal(svc.get(b.id)?.workbook?.trashBatch,undefined);
});

test("千分位可独立于货币和小数位设置，不修改数值",()=>{
  assert.equal(formatNumber(12345.678,{grouping:true}),"12,345.678");
  assert.equal(formatNumber(-12345.6,{grouping:true,decimals:2}),"-12,345.60");
  assert.equal(formatNumber(12345,{style:"currency",grouping:false}),"¥12345");
  assert.equal(formatNumber(12345,{style:"currency"}),"¥12,345");
  assert.equal(formatNumber(12345),"12345");
});

test("恢复工作表不会重建已被改写的公式，也不会猜测不明确的来源",async()=>{
  const {makeXlsx}=await import("../src/export/xlsx");
  const {xlsxSheets}=await import("../src/attach/office");
  const {svc}=service();
  const {tables:[src,items]}=svc.importWorkbook("范围",await xlsxSheets(makeXlsx([
    {name:"来源",rows:[["类别","成本"],["甲",8],["乙",90]]},
    {name:"产品",rows:[["分类","成本"],["甲","=INDEX(来源!B:B,MATCH(A2,来源!A:A,0))"]],
      lists:[{sqref:"A2",formula:"#REF!"}]}
  ],"范围")));
  const link=items.columns.find(c=>c.sheetRange)!;
  const formula=items.columns[1];
  svc.updateColumn(items.id,formula.id,{formula:"123"});
  svc.deleteColumn(items.id,link.id);
  svc.deleteTable(src.id);
  svc.restoreTable(src.id);
  assert.equal(svc.matrix(items.id).rows[0][1],123);
  assert.ok(!svc.get(items.id)!.columns.some(c=>c.id===link.id));
  const {missingSheetLinks}=await import("../src/tables/relink");
  const broken={...items,columns:items.columns.filter(c=>c.id!==link.id)};
  assert.equal(missingSheetLinks(broken,[src,{...src,id:"other"}])[0].target.id,src.id);
  const noHint={...broken,columns:broken.columns.map(c=>({...c,choiceRange:undefined}))};
  assert.deepEqual(missingSheetLinks(noHint,[src,{...src,id:"other"}]),[]);
  assert.equal(missingSheetLinks(noHint,[src])[0].range,false);
});

test("完整工作簿按稳定 ID 往返，合并保留本地修改，副本重定向关联，视图不携带快照",async()=>{
  const {makeXlsx}=await import("../src/export/xlsx");
  const {readZip}=await import("../src/attach/zip");
  const {currentBinding}=await import("../src/apps");
  const {svc}=service();
  const send=(to:TablesService,data:Uint8Array,filename:string,query="")=>{
    const url=new URL("https://example.org/tables/import?filename="+filename+query);
    return to.handleHTTP(new Request(url,{method:"POST",body:data}),["tables","import"],url);
  };
  const raw=makeXlsx([{name:"Orders",rows:[["Item","Cost"],["A","=Prices!B2"]]},
    {name:"Prices",rows:[["Item","Price"],["A",1234]]}],"Products");
  for(let i=0;i<2;i++)assert.equal((await send(svc,raw,"products.xlsx","&workbook=1")).status,200);
  assert.equal(svc.list().length,2);
  const [a,b]=svc.sheets(svc.list()[0]);
  const row=svc.rowsOf(b.id)[0].id,col=b.columns[1].id;
  svc.updateColumn(b.id,col,{format:{style:"plain",grouping:true,decimals:2}});
  svc.updateTable(b.id,{views:b.views.map(v=>({...v,widths:{[col]:145},paint:{["s/"+row+"/"+col]:{fill:"#ffeedd",ink:"#112233",align:"right"}}}))});
  assert.equal(readZip(svc.exportFile(a.id,"xlsx",{filters:[]}).data).has("ardelva/workbook.json"),false);
  for(const format of ["xlsx","ardelva"] as const){
    const {data,filename}=svc.exportFile(b.id,format);
    if(format==="xlsx"){
      const styles=await readZip(data).text("xl/styles.xml");
      assert.match(styles!,/#,##0.00/);
      assert.match(styles!,/FFFFEEDD/);
      assert.match(styles!,/horizontal="right"/);
    }
    const target=service().svc;
    const run=(q="")=>send(target,data,filename,q);
    assert.equal((await run()).status,200);
    const seq=target.seq();
    assert.equal((await run()).status,200);
    assert.equal(target.seq(),seq);
    assert.deepEqual(target.need(b.id).views,svc.need(b.id).views);
    const ref={id:b.id,name:b.name,seq,view:b.views[0].id,rows:[row],fields:{value:col}};
    target.updateRow(b.id,row,{Price:88});
    await run();
    assert.equal(target.matrix(a.id).rows[0][1],88);
    assert.equal((await run("&mode=restore")).status,400);
    assert.equal((await run("&mode=restore&confirm=1")).status,200);
    assert.deepEqual(currentBinding(target,ref).rows,[row]);
    assert.equal(target.matrix(a.id).rows[0][1],1234);
    const copied=await (await run("&mode=copy")).json() as {id:string};
    const [x,y]=target.sheets(target.need(copied.id));
    target.updateRow(y.id,target.rowsOf(y.id)[0].id,{Price:55});
    assert.equal(target.matrix(x.id).rows[0][1],55);
    assert.equal(target.matrix(a.id).rows[0][1],1234);
  }
});

test("原生工作簿一批内后续记录不合法时，整批回滚",async()=>{
  const {readZip}=await import("../src/attach/zip");
  const {ZipWriter}=await import("../src/export/zip");
  const {svc}=service();
  const t=svc.importNew("报价",[["SKU","金额"],["A","110"],["B","220"]]);
  const original=svc.exportFile(t.id,"ardelva").data;
  const doc=JSON.parse((await readZip(original).text("workbook.json"))!);
  doc.items.at(-1).values.c999999="bad";
  const zip=new ZipWriter();
  zip.add("workbook.json",JSON.stringify(doc));
  const target=service().svc;
  const url=new URL("https://example.org/tables/import?filename=sample.ardelva");
  const res=await target.handleHTTP(new Request(url,{method:"POST",body:zip.finish()}),["tables","import"],url);
  assert.equal(res.status,409);
  assert.equal(target.seq(),0);
  assert.equal(target.list().length,0);
});

test("普通 Excel 视图导出只传可见值和样式，可重新导入",async()=>{
  const {svc}=service();
  const t=svc.importNew("报价",[["SKU","金额"],["A","110"],["B","220"]]);
  const col=t.columns[1].id;
  svc.updateColumn(t.id,col,{format:{style:"percent",decimals:1}});
  svc.updateTable(t.id,{views:t.views.map(v=>({...v,widths:{[col]:140},paint:{["c/"+col]:{ink:"#cc2200",align:"center"}}}))});
  const file=svc.exportFile(t.id,"xlsx",{viewId:t.views[0].id,columns:t.columns.map(c=>c.id)});
  const target=service().svc;
  const url=new URL("https://example.org/tables/import?filename=sample.xlsx");
  const res=await target.handleHTTP(new Request(url,{method:"POST",body:file.data}),["tables","import"],url);
  assert.equal(res.status,200);
  const [copy]=target.list();
  const field=copy.columns[1];
  assert.equal(field.format?.style,"percent");
  assert.equal(field.format?.decimals,1);
  assert.equal(copy.views[0].widths?.[field.id],140);
  assert.deepEqual(copy.views[0].paint?.["c/"+field.id],{ink:"#CC2200",align:"center"});
});

test("Excel 标准合并区域和原生快照往返，副本重映射，视图导出和空白从属行",async()=>{
  const {readZip}=await import("../src/attach/zip");
  const {makeXlsx}=await import("../src/export/xlsx");
  const {projectMerges}=await import("../src/tables/merges");
  const {svc}=service();
  const t=svc.importNew("样例",[["名称","数量","金额"],["甲","11","12"],["乙","21","22"],["丙","31","32"]]);
  const ids=svc.rowsOf(t.id).map(r=>r.id),cols=t.columns.map(c=>c.id);
  const merges=[{rows:ids.slice(0,2),columns:cols.slice(0,2)},{rows:[ids[2]],columns:cols.slice(1)}];
  svc.updateTable(t.id,{views:[{...t.views[0],merges}]});
  const importFile=async(data:Uint8Array,params:string)=>{
    const url=new URL("https://example.org/tables/import?filename=test."+params);
    const res=await svc.handleHTTP(new Request(url,{method:"POST",body:data}),["tables","import"],url);
    assert.equal(res.status,200);
    return svc.need(((await res.json()) as {id:string}).id);
  };
  for(const format of ["ardelva","xlsx"] as const){
    const {data}=svc.exportFile(t.id,format);
    if(format==="xlsx"){
      const xml=await readZip(data).text("xl/worksheets/sheet1.xml");
      assert.match(xml!,/<mergeCell ref="A2:B3"/);
      assert.match(xml!,/<mergeCell ref="B4:C4"/);
    }
    const copy=await importFile(data,format+"&mode=copy");
    assert.notEqual(copy.id,t.id);
    assert.deepEqual(copy.views[0].merges?.[0].rows,svc.rowsOf(copy.id).slice(0,2).map(r=>r.id));
    assert.deepEqual(svc.matrix(copy.id).rows,svc.matrix(t.id).rows);
    assert.deepEqual((await importFile(data,format)).views[0].merges,merges);
  }
  const plain=svc.exportFile(t.id,"xlsx",{viewId:t.views[0].id,columns:cols});
  const copy=await importFile(plain.data,"xlsx");
  assert.equal(copy.views[0].merges?.length,2);
  const raw=makeXlsx([{name:"报价",rows:[["商品","数量"],["甲",1]],merges:[{left:0,right:0,top:0,bottom:1}]}],"报价");
  const mx=await svc.readMatrix(raw,"raw.xlsx");
  const plan=svc.importPreview("报价",mx.rows).plan;
  const sheet=await importFile(raw,"xlsx&plan="+encodeURIComponent(JSON.stringify(plan)));
  assert.deepEqual(projectMerges(sheet.views[0].merges,svc.rowsOf(sheet.id),sheet.columns),[{left:0,right:0,top:0,bottom:1}]);
});

test("插入、移动和删除同步调整固定选项、同页公式、跨页查找与轻应用绑定",async()=>{
  const {makeXlsx}=await import("../src/export/xlsx");
  const {xlsxSheets}=await import("../src/attach/office");
  const {currentBinding}=await import("../src/apps");
  const {svc}=service();
  const {tables:[src,dst]}=svc.importWorkbook("调整",await xlsxSheets(makeXlsx([
    {name:"分类",rows:[["类别","数值","合计"],["外",100,"=SUM(B3:B5)"],["甲",1],["乙",2],["丙",3],["其他",60]]},
    {name:"售价",rows:[["分类","单价","总计","直接"],["乙","=VLOOKUP(A2,分类!A3:B5,2,FALSE)","=SUM(分类!B3:B5)","=分类!B4"]],
      lists:[{sqref:"A2:A20",formula:"分类!$A$3:$A$5"}]}
  ],"调整")));
  const [outside,a,b,c]=svc.rowsOf(src.id);
  const [name,value]=src.columns;
  const ref={id:src.id,name:src.name,seq:svc.seq(),rows:[b.id],fields:{value:value.id}};
  const choices=(s=svc)=>s.rangeChoices(s.need(dst.id).columns[0].choiceRange!).map(x=>x.name);
  const vals=(s=svc)=>s.matrix(dst.id).rows[0].slice(1,4);
  assert.deepEqual(vals(),[2,6,2]);
  svc.insertRows(src.id,[{类别:"前",数值:200}],{before:a.id});
  assert.deepEqual(choices(),["甲","乙","丙"]);
  const [extra]=svc.insertRows(src.id,[{类别:"新",数值:4}],{after:a.id});
  assert.deepEqual(choices(),["甲","新","乙","丙"]);
  assert.deepEqual(vals(),[2,10,2]);
  assert.equal(svc.matrix(src.id).rows[0][2],10);
  svc.moveRows(src.id,[b.id],outside.id);
  assert.deepEqual(choices(),["乙","甲","新","丙"]);
  assert.deepEqual(vals(),[2,10,2]);
  svc.deleteRows(src.id,[extra.id]);
  assert.deepEqual(vals(),[2,6,2]);
  const cols=svc.addColumn(src.id,{name:"新列",type:"text"},undefined,name.id).columns;
  svc.reorderColumns(src.id,[value.id,name.id,...cols.filter(x=>x.id!==value.id && x.id!==name.id).map(x=>x.id)]);
  assert.deepEqual(currentBinding(svc,ref).fields,ref.fields);
  assert.deepEqual(choices(),["乙","甲","丙"]);
  assert.deepEqual(vals(),[2,6,2]);
  for(const format of ["xlsx","ardelva"] as const){
    const {data,filename}=svc.exportFile(dst.id,format);
    if(format==="xlsx"){
      const sheets=await xlsxSheets(data);
      assert.ok(sheets.at(-1)?.hidden);
      assert.match(sheets[1].lists![0].formula,/_Ardelva_Ranges/);
      assert.match(sheets[1].formulas.find(f=>f.col===3)!.text,/!A2$/);
    }
    const copy=service().svc;
    const url=new URL("https://example.org/tables/import?filename="+filename);
    const response=await copy.handleHTTP(new Request(url,{method:"POST",body:data}),["tables","import"],url);
    assert.equal(response.status,200,await response.text());
    assert.deepEqual(choices(copy),["乙","甲","丙"]);
    assert.deepEqual(vals(copy),[2,6,2]);
    assert.deepEqual(currentBinding(copy,ref).rows,[b.id]);
  }
  svc.deleteRows(src.id,[b.id]);
  assert.throws(()=>currentBinding(svc,ref));
  assert.deepEqual(vals(),["#N/A",4,"#REF!"]);
  svc.deleteRows(src.id,[a.id,c.id]);
  assert.throws(()=>choices(),/#REF!/);
  assert.deepEqual(vals(),["#REF!","#REF!","#REF!"]);
});

test("删除引用列后不能因同名新列而重定向",()=>{
  const {svc}=service();
  const t=svc.createTable({name:"本页",columns:[{name:"名称",type:"text"},{name:"金额",type:"number"},{name:"双倍",type:"formula",formula:"{金额}*2"}]});
  svc.insertRows(t.id,[{名称:"行",金额:2}]);
  svc.deleteColumn(t.id,t.columns[1].id);
  svc.addColumn(t.id,{name:"金额",type:"number"});
  assert.equal(svc.matrix(t.id).rows[0][1],"#REF!");
});

test("本列底部合计与横向求和跟随行列变化",async()=>{
  const {makeXlsx}=await import("../src/export/xlsx");
  const {xlsxSheets}=await import("../src/attach/office");
  const {svc}=service();
  const {tables:[t]}=svc.importWorkbook("合计",await xlsxSheets(makeXlsx([
    {name:"数据",rows:[["名称","一","二","和"],["甲",1,2,"=SUM(B2:C2)"],["乙",4,5],["合计","=SUM(B2:B3)"]]}
  ],"合计")));
  const [a]=svc.rowsOf(t.id);
  const [x]=svc.insertRows(t.id,[{名称:"新",一:3}],{after:a.id});
  assert.equal(svc.matrix(t.id).rows[3][1],8);
  const columns=svc.addColumn(t.id,{type:"number",name:"中"},t.columns[1].id).columns;
  svc.updateRow(t.id,a.id,{中:10});
  assert.equal(svc.matrix(t.id).rows[0][4],13);
  svc.deleteColumn(t.id,columns[2].id);
  svc.deleteRows(t.id,[x.id]);
  assert.equal(svc.matrix(t.id).rows[2][1],5);
  assert.equal(svc.matrix(t.id).rows[0][3],3);
});
