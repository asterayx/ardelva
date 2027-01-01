import test from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { TablesService, TableError } from "../src/tables/index";
import { sha256 } from "../src/oidc";
import { tablePage, valid as replicaValid } from "../src/tables/replica";

function makeSvc(opts: {
  complete?: (sys: string, usr: string) => Promise<string>;
  onAutomationNotify?: (ev: { tableId: string; tableName: string; automationName: string; rowId: string; message: string }) => void;
} = {}) {
  const sql = fakeSql();
  const svc = new TablesService({
    sql,
    changed: () => {},
    timeZone: () => "Asia/Shanghai",
    lang: () => "zh",
    notes: () => [],
    doAddress: "a".repeat(64),
    complete: opts.complete,
    onAutomationNotify: opts.onAutomationNotify,
  });
  svc.init();
  return { svc, sql };
}

test("Phase 6 Form View: public read hides unexposed columns, submit validates required & writes via SSOT with actor=form", async () => {
  const { svc } = makeSvc();
  const t = svc.createTable({
    name: "客户反馈",
    columns: [
      { name: "姓名", type: "text" },
      { name: "反馈内容", type: "text" },
      { name: "内部评分", type: "number" },
    ],
  });
  const [cName, cBody, cInternal] = t.columns;

  const created = await svc.createForm(
    t.id,
    {
      title: "产品体验收集",
      intro: "欢迎反馈建议",
      successMsg: "非常感谢！",
      fields: [
        { columnId: cName.id, required: true },
        { columnId: cBody.id },
      ],
    },
    "https://demo.ardelva.com",
  );
  assert.ok(created.url?.startsWith("https://demo.ardelva.com/f/#"));
  assert.ok(created.shareKey?.includes("."));
  const token = created.shareKey!.split(".")[1];
  const hash = await sha256(token);

  // Public read exposes only configured fields
  const pub = svc.readPublicForm(hash);
  assert.equal(pub.title, "产品体验收集");
  assert.deepEqual(pub.fields.map((f) => f.id), [cName.id, cBody.id]);
  assert.equal(pub.fields[0].required, true);

  // Missing required field fails with 400
  assert.throws(
    () => svc.submitPublicForm(hash, { [cBody.id]: "很棒" }),
    (e: unknown) => e instanceof TableError && e.status === 400,
  );

  // Submitting strips unexposed internal column and writes via SSOT insertRows (actor="form")
  const sub = svc.submitPublicForm(hash, {
    [cName.id]: "张三",
    [cBody.id]: "表格非常好用",
    [cInternal.id]: 999,
  });
  assert.equal(sub.ok, true);
  assert.equal(sub.successMsg, "非常感谢！");

  const q = svc.query(t.id, {});
  assert.equal(q.total, 1);
  assert.equal(q.rows[0].values[cName.id], "张三");
  assert.equal(q.rows[0].values[cBody.id], "表格非常好用");
  assert.equal(q.rows[0].values[cInternal.id], undefined, "unexposed internal column must not be writable via public form");

  const hist = svc.history(t.id, { row: sub.rowId });
  assert.equal(hist.entries[0].actor, "form");
  assert.equal(svc.listForms(t.id)[0].submitCount, 1);

  // Pausing form closes public read & submit
  svc.updateForm(t.id, created.id, { enabled: false });
  assert.throws(() => svc.readPublicForm(hash), (e: unknown) => e instanceof TableError && e.status === 404);
  assert.throws(() => svc.submitPublicForm(hash, { [cName.id]: "李四" }), (e: unknown) => e instanceof TableError && e.status === 404);
});

test("Phase 6 AI Autofill Column: Column.ai passes replica validation, constrains select enum, and supports undo via restoreLogs", async () => {
  let calls = 0;
  const { svc, sql } = makeSvc({
    complete: async (_sys, user) => {
      calls++;
      if (user.includes("云原生")) return JSON.stringify({ value: "科技" });
      return JSON.stringify({ value: "金融" });
    },
  });
  const t = svc.createTable({
    name: "线索池",
    columns: [
      { name: "公司简介", type: "text" },
      {
        name: "行业分类",
        type: "select",
        choices: [{ name: "科技", color: "blue" }, { name: "金融", color: "green" }],
        ai: { prompt: "根据 {公司简介} 判断所属行业", autoOnAdd: true },
      },
    ],
  });
  const [cIntro, cCat] = t.columns;

  // Replica validation accepts Column.ai
  const page = tablePage(sql, -1, 100);
  assert.ok(page.items.every((it) => replicaValid(it)), "table with Column.ai must pass replica.valid()");

  const [r1, r2, r3] = svc.insertRows(t.id, [
    { [cIntro.id]: "一家云原生基础设施创业公司" },
    { [cIntro.id]: "全国性商业银行" },
    { [cIntro.id]: "已有分类的公司", [cCat.id]: "科技" },
  ]);

  // Fill only empty cells
  const res = await svc.aiFillColumn(t.id, cCat.id, { onlyEmpty: true });
  assert.equal(calls, 2, "only the 2 empty cells should invoke model");
  assert.equal(res.filled, 2);
  assert.equal(res.logIds.length, 2);

  const after = svc.query(t.id, {});
  assert.equal(after.rows.find((r) => r.id === r1.id)!.values[cCat.id], "科技");
  assert.equal(after.rows.find((r) => r.id === r2.id)!.values[cCat.id], "金融");
  assert.equal(after.rows.find((r) => r.id === r3.id)!.values[cCat.id], "科技");

  // Full atomic undo via restoreLogs reverts AI filled cells
  svc.restoreLogs(t.id, res.logIds);
  const undone = svc.query(t.id, {});
  assert.equal(undone.rows.find((r) => r.id === r1.id)!.values[cCat.id] ?? null, null);
  assert.equal(undone.rows.find((r) => r.id === r2.id)!.values[cCat.id] ?? null, null);
});

test("Phase 6 Automations: row_added, field_changed, date_approaching, and loop-depth guard <= 2", () => {
  const notifications: { automationName: string; rowId: string; message: string }[] = [];
  const { svc } = makeSvc({
    onAutomationNotify: (ev) => notifications.push({ automationName: ev.automationName, rowId: ev.rowId, message: ev.message }),
  });
  const t = svc.createTable({
    name: "项目管理",
    columns: [
      { name: "项目", type: "text" },
      { name: "阶段", type: "select", choices: [{ name: "进行中", color: "blue" }, { name: "已完成", color: "green" }] },
      { name: "复核", type: "text" },
      { name: "截止日", type: "date" },
    ],
  });
  const [cProj, cStage, cReview, cDue] = t.columns;

  // Rule 1: row_added -> set_field 复核 = "待启动:{项目}"
  svc.createAutomation(t.id, {
    name: "新建初始化",
    trigger: { type: "row_added" },
    action: { type: "set_field", columnId: cReview.id, value: "待启动:{项目}" },
  });

  // Rule 2: field_changed(阶段 == 已完成) -> notify
  svc.createAutomation(t.id, {
    name: "完成通知",
    trigger: { type: "field_changed", columnId: cStage.id, equals: "已完成" },
    action: { type: "notify", message: "项目「{项目}」已完成" },
  });

  // Rule 3 & 4: ping-pong rules to verify loop-depth guard terminates cleanly
  svc.createAutomation(t.id, {
    name: "循环A",
    trigger: { type: "field_changed", columnId: cReview.id },
    action: { type: "set_field", columnId: cStage.id, value: "进行中" },
  });
  svc.createAutomation(t.id, {
    name: "循环B",
    trigger: { type: "field_changed", columnId: cStage.id, equals: "进行中" },
    action: { type: "set_field", columnId: cReview.id, value: "已推进:{项目}" },
  });

  // Insert row triggers Rule 1 -> triggers Rule 3 -> triggers Rule 4 -> stops at depth 2!
  const todayIso = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
  const [r1] = svc.insertRows(t.id, [{ [cProj.id]: "官网改版", [cDue.id]: todayIso }]);
  assert.equal(r1.values[cStage.id], "进行中");
  assert.ok(String(r1.values[cReview.id]).includes("官网改版"));

  // Update 阶段 -> 已完成 triggers Rule 2 notification
  svc.updateRow(t.id, r1.id, { [cStage.id]: "已完成" });
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].message, "项目「官网改版」已完成");

  // Date approaching rule
  svc.createAutomation(t.id, {
    name: "到期提醒",
    trigger: { type: "date_approaching", columnId: cDue.id, daysBefore: 3 },
    action: { type: "notify", message: "即将到期：{项目}" },
  });
  const dateRes = svc.runDateAutomations(t.id);
  assert.equal(dateRes.triggered, 1);
  assert.equal(notifications[1].message, "即将到期：官网改版");

  const { automations, logs } = svc.listAutomations(t.id);
  assert.equal(automations.length, 5);
  assert.ok(logs.length >= 3);
});
