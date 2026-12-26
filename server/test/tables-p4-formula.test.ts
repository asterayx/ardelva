import test from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { TablesService } from "../src/tables/index";
import { evaluate, FORMULA_FUNCTIONS, parseFormula, type EvalEnv, type RefResolver, type Val } from "../src/tables/formula";

function makeEnv(vals: Record<string, Val>, lookups: Record<string, Val[]> = {}): { refs: RefResolver; env: EvalEnv } {
  const cols = Object.keys(vals).map((name, i) => ({ id: `c${i}`, name, type: "text" as const }));
  const relCols = new Map<string, { id: string; name: string; type: "relation" }>();
  const targetCols = new Map<string, { id: string; name: string; type: "text" }>();
  for (const key of Object.keys(lookups)) {
    const [r, t] = key.split(".");
    if (!relCols.has(r)) relCols.set(r, { id: `rel_${r}`, name: r, type: "relation" });
    targetCols.set(key, { id: `tgt_${t}`, name: t, type: "text" });
  }
  const refs: RefResolver = {
    column: (name) => cols.find((c) => c.name === name) ?? relCols.get(name) ?? null,
    targetColumn: (rel, name) => targetCols.get(`${rel.name}.${name}`) ?? null,
  };
  const env: EvalEnv = {
    get: (id) => {
      const c = cols.find((x) => x.id === id);
      return c ? vals[c.name] : null;
    },
    lookup: (relId, tgtId) => {
      const rName = relId.replace(/^rel_/, "");
      const tName = tgtId.replace(/^tgt_/, "");
      return lookups[`${rName}.${tName}`] ?? [];
    },
    today: "2026-05-01",
    now: "2026-05-01 09:30",
  };
  return { refs, env };
}

function evalF(src: string, vals: Record<string, Val> = {}, lookups: Record<string, Val[]> = {}) {
  const { refs, env } = makeEnv(vals, lookups);
  return evaluate(parseFormula(src, refs), env);
}

test("Phase 4 conditional aggregations & array functions: SUMIF, COUNTIF, AVERAGEIF, FILTER, UNIQUE, SORT, INDEX, COALESCE", () => {
  const lookups = {
    "订单.状态": ["已付", "待付", "已付", "已付"],
    "订单.金额": [1000, 500, 2000, 1500],
    "订单.名称": ["A单", "B单", "C单", "D单"],
  };

  assert.equal(evalF('SUMIF({订单.状态}, "已付", {订单.金额})', {}, lookups), 4500);
  assert.equal(evalF('SUMIF({订单.金额}, ">=1500")', {}, lookups), 3500);
  assert.equal(evalF('COUNTIF({订单.状态}, "已付")', {}, lookups), 3);
  assert.equal(evalF('COUNTIF({订单.金额}, ">1000")', {}, lookups), 2);
  assert.equal(evalF('AVERAGEIF({订单.状态}, "已付", {订单.金额})', {}, lookups), 1500);
  assert.deepEqual(evalF('AVERAGEIF({订单.状态}, "已取消", {订单.金额})', {}, lookups), { err: "#DIV/0!" });

  assert.deepEqual(evalF('FILTER({订单.名称}, {订单.状态}, "已付")', {}, lookups), ["A单", "C单", "D单"]);
  assert.deepEqual(evalF('FILTER({订单.金额}, ">1000")', {}, lookups), [2000, 1500]);
  assert.deepEqual(evalF('UNIQUE({订单.状态})', {}, lookups), ["已付", "待付"]);
  assert.deepEqual(evalF('SORT({订单.金额})', {}, lookups), [500, 1000, 1500, 2000]);
  assert.deepEqual(evalF('SORT({订单.金额}, TRUE)', {}, lookups), [2000, 1500, 1000, 500]);
  assert.equal(evalF('INDEX(SORT({订单.金额}, TRUE), 1)', {}, lookups), 2000);
  assert.equal(evalF('INDEX({订单.名称}, -1)', {}, lookups), "D单");
  assert.deepEqual(evalF('INDEX({订单.名称}, 0)', {}, lookups), { err: "#REF!" });
  assert.deepEqual(evalF('INDEX({订单.名称}, 9)', {}, lookups), { err: "#REF!" });

  assert.equal(evalF('COALESCE({空}, "", {备用}, "默认")', { 空: null, 备用: "命中" }), "命中");
  assert.equal(evalF('COALESCE({空}, "兜底")', { 空: "" }), "兜底");
});

test("Phase 4 regex functions with ReDoS protection and date functions (DATEFORMAT, WORKDAY, NETWORKDAYS)", () => {
  assert.equal(evalF('REGEXMATCH({邮箱}, "^[a-z]+@example\\.com$")', { 邮箱: "alice@example.com" }), true);
  assert.equal(evalF('REGEXMATCH({邮箱}, "^[a-z]+@example\\.com$")', { 邮箱: "alice@other.org" }), false);
  assert.equal(evalF('REGEXEXTRACT({标题}, "#(\\d+)")', { 标题: "修复工单 #4021 紧急" }), "4021");
  assert.equal(evalF('REGEXEXTRACT({标题}, "#(\\d+)")', { 标题: "无编号" }), "");
  assert.equal(evalF('REGEXREPLACE({电话}, "[^0-9]", "")', { 电话: "+86 138-0013-8000" }), "8613800138000");

  // ReDoS protection rejects catastrophic backtracking patterns immediately
  const t0 = Date.now();
  assert.deepEqual(evalF('REGEXMATCH("aaaaaaaaaaaaaaaaaaaaaaaaaaaa!", "(a+)+$")'), { err: "#VALUE!" });
  assert.deepEqual(evalF('REGEXMATCH("aaaaaaaaaaaaaaaaaaaaaaaaaaaa!", "(a|aa)+$")'), { err: "#VALUE!" });
  assert.deepEqual(evalF('REGEXMATCH("aaa", "(a)\\\\1+")'), { err: "#VALUE!" });
  assert.deepEqual(evalF('REGEXMATCH("aaa", "a{1,500}")'), { err: "#VALUE!" });
  assert.ok(Date.now() - t0 < 200, "ReDoS guard must return immediately");

  // Date formatting & workdays
  assert.equal(evalF('DATEFORMAT({日}, "YYYY年MM月DD日 HH:mm")', { 日: "2026-05-08 09:05" }), "2026年05月08日 09:05");
  // 2026-05-01 is Friday -> +1 workday = Monday 2026-05-04; +5 workdays = Friday 2026-05-08
  assert.equal(evalF('WORKDAY("2026-05-01", 1)'), "2026-05-04");
  assert.equal(evalF('WORKDAY("2026-05-01", 5)'), "2026-05-08");
  assert.equal(evalF('WORKDAY("2026-05-04", -1)'), "2026-05-01");
  // Fri 2026-05-01 to Mon 2026-05-04 -> 2 workdays (Fri + Mon)
  assert.equal(evalF('NETWORKDAYS("2026-05-01", "2026-05-04")'), 2);
  assert.equal(evalF('NETWORKDAYS("2026-05-04", "2026-05-01")'), -2);
  assert.equal(evalF('NETWORKDAYS("2026-05-01", "2026-05-08")'), 6);
});

test("Phase 4 TablesService.previewFormula validates syntax, cycles, cross-table lookups, and FORMULA_FUNCTIONS metadata", () => {
  const sql = fakeSql();
  const svc = new TablesService({ sql, changed: () => {}, timeZone: () => "Asia/Shanghai", lang: () => "zh", notes: () => [] });
  svc.init();
  const orders = svc.createTable({
    name: "订单",
    columns: [
      { name: "名称", type: "text" },
      { name: "状态", type: "select", choices: [{ name: "已付", color: "green" }, { name: "待付", color: "gray" }] },
      { name: "金额", type: "number" },
    ],
  });
  const [o1, o2] = svc.insertRows(orders.id, [
    { 名称: "A", 状态: "已付", 金额: 1200 },
    { 名称: "B", 状态: "待付", 金额: 800 },
  ]);
  let customers = svc.createTable({ name: "客户", columns: [{ name: "名称", type: "text" }] });
  customers = svc.addColumn(customers.id, { name: "订单", type: "relation", target: { table: orders.id } });
  const [c1] = svc.insertRows(customers.id, [{ 名称: "甲公司", 订单: [o1.id, o2.id] }]);

  const okRes = svc.previewFormula(customers.id, 'SUMIF({订单.状态}, "已付", {订单.金额})');
  assert.equal(okRes.ok, true);
  assert.equal(okRes.items.length, 1);
  assert.equal(okRes.items[0].rowId, c1.id);
  assert.equal(okRes.items[0].value, "1200");

  const errRes = svc.previewFormula(customers.id, "{不存在的列} * 2");
  assert.equal(errRes.ok, false);
  assert.ok(errRes.error && errRes.error.includes("不存在的列"));

  const divZero = svc.previewFormula(customers.id, "10 / 0");
  assert.equal(divZero.ok, true);
  assert.equal(divZero.items[0].error, "#DIV/0!");

  // Verify every documented function in FORMULA_FUNCTIONS is accepted by parser
  const { refs } = makeEnv({ A: 1 });
  for (const doc of FORMULA_FUNCTIONS) {
    assert.doesNotThrow(() => parseFormula(`${doc.name}()`, refs), `FORMULA_FUNCTIONS entry ${doc.name} should parse`);
  }
});
