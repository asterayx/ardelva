import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { TablesService } from "../src/tables/index";
import { tablePage, valid as replicaValid } from "../src/tables/replica";
import { pack, snapshot, unpack } from "../src/tables/archive";
import { TableError, formatAttachmentRef, parseAttachmentRef, safeHref } from "../src/tables/engine";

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

test("Phase 3 business field types: url/email/phone/rating/progress/attachment validation & safeHref XSS rejection", () => {
  const { svc, sql } = makeService();
  assert.equal(safeHref("javascript:alert(1)"), null);
  assert.equal(safeHref("data:text/html,hi"), null);
  assert.equal(safeHref("example.com/path"), "https://example.com/path");
  assert.equal(safeHref("https://ardelva.com"), "https://ardelva.com");
  assert.deepEqual(parseAttachmentRef(formatAttachmentRef("att/123", "spec.pdf")), { key: "att/123", name: "spec.pdf" });

  const t = svc.createTable({
    name: "客户档案",
    columns: [
      { name: "客户名", type: "text" },
      { name: "官网", type: "url" },
      { name: "邮箱", type: "email" },
      { name: "电话", type: "phone" },
      { name: "星级", type: "rating", max: 5 },
      { name: "进度", type: "progress" },
      { name: "附件", type: "attachment" },
      { name: "编号", type: "auto_number", prefix: "CUS-", pad: 4 },
      { name: "创建时间", type: "created_time" },
      { name: "更新时间", type: "updated_time" },
    ],
  });
  const [cName, cUrl, cEmail, cPhone, cRating, cProg, cAtt, cAuto, cCreated, cUpdated] = t.columns;

  const [r1, r2] = svc.insertRows(t.id, [
    {
      客户名: "星辰科技",
      官网: "https://star.example.com",
      邮箱: "hi@star.example.com",
      电话: "+86 138-0000-0001",
      星级: 4,
      进度: "75%",
      附件: [formatAttachmentRef("att/k1", "合同.pdf")],
    },
    {
      客户名: "远航集团",
      官网: "voyage.example.com",
      星级: 5,
      进度: 100,
    },
  ]);

  assert.equal(r1.values[cName.id], "星辰科技");
  assert.equal(r1.values[cUrl.id], "https://star.example.com");
  assert.equal(r1.values[cEmail.id], "hi@star.example.com");
  assert.equal(r1.values[cPhone.id], "+86 138-0000-0001");
  assert.equal(r1.values[cRating.id], 4);
  assert.equal(r1.values[cProg.id], 75);
  assert.deepEqual(r1.values[cAtt.id], ["att/k1|合同.pdf"]);
  assert.equal(r1.values[cAuto.id], "CUS-0001");
  assert.equal(r2.values[cAuto.id], "CUS-0002");
  assert.match(String(r1.values[cCreated.id]), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.match(String(r1.values[cUpdated.id]), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

  // Invalid inputs rejected
  assert.throws(() => svc.insertRows(t.id, [{ 客户名: "坏网址", 官网: "javascript:alert(1)" }]), TableError);
  assert.throws(() => svc.insertRows(t.id, [{ 客户名: "坏邮箱", 邮箱: "not-an-email" }]), TableError);
  assert.throws(() => svc.insertRows(t.id, [{ 客户名: "坏评分", 星级: 9 }]), TableError);
  assert.throws(() => svc.insertRows(t.id, [{ 客户名: "坏进度", 进度: 150 }]), TableError);

  // Read-only auto_number cannot be overwritten by user edits
  const afterEdit = svc.updateRow(t.id, r1.id, { [cAuto.id]: "HACK-999", [cName.id]: "星辰科技2" });
  assert.equal(afterEdit.values[cAuto.id], "CUS-0001");
  assert.equal(afterEdit.values[cName.id], "星辰科技2");

  // Replica validation passes for definition + rows
  const page = tablePage(sql, 0);
  assert.ok(page.items.length >= 3);
  for (const item of page.items) assert.equal(replicaValid(item), true);
});

test("Phase 3 declarative Lookup & Rollup columns, LinkPicker candidates preview, and auto_number backfill", async () => {
  const { svc, sql } = makeService();
  const orders = svc.createTable({
    name: "订单",
    columns: [
      { name: "订单号", type: "text" },
      { name: "状态", type: "select", choices: [{ name: "已付", color: "green" }, { name: "待付", color: "orange" }] },
      { name: "金额", type: "number" },
    ],
  });
  const [o1, o2] = svc.insertRows(orders.id, [
    { 订单号: "ORD-1", 状态: "已付", 金额: 1200 },
    { 订单号: "ORD-2", 状态: "待付", 金额: 800 },
  ]);

  let customers = svc.createTable({
    name: "客户",
    columns: [
      { name: "名称", type: "text" },
    ],
  });
  customers = svc.addColumn(customers.id, { name: "关联订单", type: "relation", target: { table: orders.id } });
  const relCol = customers.columns.find((c) => c.name === "关联订单")!;
  customers = svc.addColumn(customers.id, {
    name: "订单状态",
    type: "lookup",
    lookup: { relationCol: relCol.id, targetCol: orders.columns[1].id },
  });
  customers = svc.addColumn(customers.id, {
    name: "累计消费",
    type: "rollup",
    rollup: { relationCol: relCol.id, targetCol: orders.columns[2].id, fn: "sum" },
    format: { style: "currency", symbol: "¥", decimals: 0 },
  });
  customers = svc.addColumn(customers.id, {
    name: "订单数",
    type: "rollup",
    rollup: { relationCol: relCol.id, fn: "count" },
  });

  const [c1] = svc.insertRows(customers.id, [{ 名称: "甲公司", 关联订单: [o1.id, o2.id] }]);
  const lookupCol = customers.columns.find((c) => c.name === "订单状态")!;
  const sumCol = customers.columns.find((c) => c.name === "累计消费")!;
  const cntCol = customers.columns.find((c) => c.name === "订单数")!;

  assert.deepEqual(c1.values[lookupCol.id], ["已付", "待付"]);
  assert.equal(c1.values[sumCol.id], 2000);
  assert.equal(c1.values[cntCol.id], 2);

  // Adding auto_number later backfills existing rows
  customers = svc.addColumn(customers.id, { name: "客户编号", type: "auto_number", prefix: "C", pad: 3 });
  const autoCol = customers.columns.find((c) => c.name === "客户编号")!;
  const qRes = svc.query(customers.id, {});
  assert.equal(qRes.rows[0].values[autoCol.id], "C001");

  // Candidates include up to 2 secondary preview fields
  const cands = svc.candidates(customers.id, relCol.id, "");
  assert.equal(cands.length, 2);
  assert.deepEqual(cands[0].preview, ["已付", "1200"]);

  // Archive pack/unpack works with lookup/rollup/auto_number
  const bytes = pack(snapshot(sql, [customers]));
  const unpacked = await unpack(bytes, true);
  assert.ok(unpacked && unpacked.names.length === 1);
});

test("Phase 3 column constraints (required, unique, defaultValue) and 2-level nested filterGroups", () => {
  const { svc, sql } = makeService();
  const t = svc.createTable({
    name: "任务台账",
    columns: [
      { name: "标题", type: "text", required: true, unique: true },
      { name: "优先级", type: "select", choices: [{ name: "高", color: "red" }, { name: "中", color: "blue" }, { name: "低", color: "gray" }], defaultValue: "中" },
      { name: "分值", type: "number", defaultValue: 10 },
      { name: "状态", type: "select", choices: [{ name: "待办", color: "gray" }, { name: "已完成", color: "green" }], defaultValue: "待办" },
    ],
  });
  const [cTitle, cPrio, cScore, cStatus] = t.columns;

  // Missing required field fails with 400
  assert.throws(() => svc.insertRows(t.id, [{ 优先级: "高" }]), (e: any) => e instanceof TableError && e.status === 400);

  // Default values auto-applied
  const [r1, r2, r3] = svc.insertRows(t.id, [
    { 标题: "任务A", 优先级: "高", 分值: 50, 状态: "待办" },
    { 标题: "任务B", 优先级: "低", 分值: 90, 状态: "待办" },
    { 标题: "任务C", 状态: "已完成" },
  ]);
  assert.equal(r3.values[cPrio.id], "中");
  assert.equal(r3.values[cScore.id], 10);

  // Duplicate unique value fails with 409 (case-insensitive)
  assert.throws(() => svc.insertRows(t.id, [{ 标题: "任务a" }]), (e: any) => e instanceof TableError && e.status === 409);
  assert.throws(() => svc.updateRow(t.id, r2.id, { [cTitle.id]: "任务A" }), (e: any) => e instanceof TableError && e.status === 409);
  // Updating same row with its own value succeeds
  svc.updateRow(t.id, r1.id, { [cTitle.id]: "任务A", [cScore.id]: 60 });

  // Nested filterGroups: 状态 == 待办 AND (优先级 == 高 OR 分值 >= 80)
  const updated = svc.updateTable(t.id, {
    views: [{
      ...t.views[0],
      match: "all",
      filters: [{ column: cStatus.id, op: "eq", value: "待办" }],
      filterGroups: [{
        match: "any",
        filters: [
          { column: cPrio.id, op: "eq", value: "高" },
          { column: cScore.id, op: "gte", value: 80 },
        ],
      }],
    }],
  });
  const q = svc.query(t.id, { view: updated.views[0].id });
  assert.equal(q.total, 2);
  assert.deepEqual(q.rows.map((r) => r.values[cTitle.id]), ["任务A", "任务B"]);

  // Replica validation passes with filterGroups
  const page = tablePage(sql, 0);
  const def = page.items.find((x) => "definition" in x);
  assert.ok(def && replicaValid(def));
});
