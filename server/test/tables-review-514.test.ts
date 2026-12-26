import test from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { TablesService, TableError } from "../src/tables/index";
import { sha256 } from "../src/oidc";
import {
  applyReplicaUpload,
  applyTablePage,
  tablePage,
  syncTables,
  version,
  type PendingOpMeta,
  type ReplicaRowEvent,
} from "../src/tables/replica";
import { evaluate, parseFormula, type EvalEnv, type RefResolver, type Val } from "../src/tables/formula";
import { syncTableFts } from "../src/tables/sqlPushdown";
import { ViewService } from "../src/views/service";
import { Spaces } from "../src/org/spaces";
import { SpaceTables } from "../src/org/spaceTables";
import { copyTables } from "../src/org/tableCopy";
import { TeamEngine } from "../src/org/teamEngine";
import { snapshot, pack, unpack, applyArchive } from "../src/tables/archive";
import { buildFillPlan, buildPastePlan } from "../web/ui/tableGridHelpers";
import { changeMerge } from "../web/ui/TableMerges";
import { dashboardChartToViewSpec } from "../web/ui/tableViewHelpers";
import type { Column, RowOut } from "../src/tables/types";

function makeSvc(opts: {
  complete?: (sys: string, usr: string, signal?: AbortSignal) => Promise<string>;
  onAutomationNotify?: (ev: { tableId: string; tableName: string; automationName: string; rowId: string; message: string }) => void;
  timeZone?: string;
} = {}) {
  const sql = fakeSql();
  const svc = new TablesService({
    sql,
    changed: () => {},
    timeZone: () => opts.timeZone ?? "Asia/Shanghai",
    lang: () => "zh",
    notes: () => [],
    doAddress: "a".repeat(64),
    complete: opts.complete,
    onAutomationNotify: opts.onAutomationNotify,
  });
  svc.init();
  return { svc, sql };
}

test("PR514 P0-01/P0-02/P1-10/P1-11: public form strictChoices, hidden-error sanitization, required normalization, idempotency, hash-only token, daily cap", async () => {
  const { svc, sql } = makeSvc();
  const t = svc.createTable({
    name: "公开收集",
    columns: [
      { name: "标题", type: "text", required: true },
      { name: "状态", type: "select", choices: [{ name: "待办", color: "blue" }] },
      { name: "标签", type: "multi", choices: [{ name: "紧急", color: "red" }] },
      { name: "评分", type: "rating", max: 5 },
      { name: "确认", type: "checkbox" },
      { name: "流水号", type: "auto_number", prefix: "FRM-", pad: 3 },
      { name: "内部必填列", type: "text", required: true },
      { name: "内部唯一默认列", type: "text", unique: true, defaultValue: "SECRET_DEFAULT_XYZ" },
    ],
  });
  const [cTitle, cStatus, cTags, cRating, cCheck, cAuto, cHiddenReq, cHiddenUniq] = t.columns;

  // Reject explicit empty fields[]
  await assert.rejects(
    () => svc.createForm(t.id, { title: "空表单", fields: [] }, "https://demo.ardelva.com"),
    (e: unknown) => e instanceof TableError && e.status === 400,
  );

  // Reject form hiding a required column without defaultValue
  await assert.rejects(
    () => svc.createForm(t.id, { title: "缺隐藏必填", fields: [{ columnId: cTitle.id, required: true }] }, "https://demo.ardelva.com"),
    (e: unknown) => e instanceof TableError && e.status === 400,
  );

  // Give hidden required column a default so form can be published
  svc.updateColumn(t.id, cHiddenReq.id, { defaultValue: "INTERNAL_OK" });

  const form = await svc.createForm(
    t.id,
    {
      title: "客户提交",
      fields: [
        { columnId: cTitle.id, required: true },
        { columnId: cStatus.id },
        { columnId: cTags.id },
        { columnId: cRating.id, required: true },
        { columnId: cCheck.id, required: true },
      ],
    },
    "https://demo.ardelva.com",
  );
  const token = form.shareKey!.split(".")[1];
  const hash = await sha256(token);

  // P2-13: Legacy token column stored empty (hash-only persistence)
  const storedToken = sql.exec<{ token: string }>("SELECT token FROM tbl_forms WHERE id = ?", form.id).one().token;
  assert.equal(storedToken, "");

  // P0-01: Unknown choice in select/multi rejected 400 with ZERO schema/row/autonum mutation
  assert.throws(
    () => svc.submitPublicForm(hash, { [cTitle.id]: "第一单", [cStatus.id]: "注入选项", [cRating.id]: 4, [cCheck.id]: true }),
    (e: unknown) => e instanceof TableError && e.status === 400,
  );
  assert.throws(
    () => svc.submitPublicForm(hash, { [cTitle.id]: "第一单", [cTags.id]: ["注入标签"], [cRating.id]: 4, [cCheck.id]: true }),
    (e: unknown) => e instanceof TableError && e.status === 400,
  );
  assert.equal(svc.get(t.id)!.columns.find((c) => c.id === cStatus.id)!.choices!.length, 1);
  assert.equal(svc.get(t.id)!.columns.find((c) => c.id === cTags.id)!.choices!.length, 1);
  assert.equal(svc.rowsOf(t.id).length, 0);

  // P1-10: Normalized required checks reject whitespace-only, rating:0, checkbox:false
  assert.throws(
    () => svc.submitPublicForm(hash, { [cTitle.id]: "   ", [cRating.id]: 4, [cCheck.id]: true }),
    (e: unknown) => e instanceof TableError && e.status === 400,
  );
  assert.throws(
    () => svc.submitPublicForm(hash, { [cTitle.id]: "有效", [cRating.id]: 0, [cCheck.id]: true }),
    (e: unknown) => e instanceof TableError && e.status === 400,
  );
  assert.throws(
    () => svc.submitPublicForm(hash, { [cTitle.id]: "有效", [cRating.id]: 3, [cCheck.id]: false }),
    (e: unknown) => e instanceof TableError && e.status === 400,
  );

  // First valid submission succeeds with auto_number = "FRM-001" (not burnt by failed attempts!)
  const first = svc.submitPublicForm(
    hash,
    { [cTitle.id]: "首条", [cStatus.id]: "待办", [cRating.id]: 5, [cCheck.id]: true },
    "req-abc-1",
  );
  assert.equal(svc.rowsOf(t.id).find((r) => r.id === first.rowId)!.values[cAuto.id], "FRM-001");

  // P1-11: Idempotent retry with same requestId returns same row without duplicating or triggering unique clash
  const retry = svc.submitPublicForm(
    hash,
    { [cTitle.id]: "首条", [cStatus.id]: "待办", [cRating.id]: 5, [cCheck.id]: true },
    "req-abc-1",
  );
  assert.equal(retry.rowId, first.rowId);
  assert.equal(svc.rowsOf(t.id).length, 1);

  // P0-02: Second distinct submission collides on hidden unique default column — error MUST NOT leak column name or default value
  let hiddenErr: unknown;
  try {
    svc.submitPublicForm(
      hash,
      { [cTitle.id]: "次条", [cStatus.id]: "待办", [cRating.id]: 5, [cCheck.id]: true },
      "req-abc-2",
    );
  } catch (e) {
    hiddenErr = e;
  }
  assert.ok(hiddenErr instanceof TableError);
  assert.equal((hiddenErr as TableError).status, 400);
  assert.ok(!(hiddenErr as Error).message.includes("内部唯一默认列"));
  assert.ok(!(hiddenErr as Error).message.includes("SECRET_DEFAULT_XYZ"));

  // Remove unique on hidden column & test daily quota cap (R2 P1-17)
  svc.updateColumn(t.id, cHiddenUniq.id, { unique: false });
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
  sql.exec("INSERT OR REPLACE INTO tbl_meta(k, v) VALUES(?, ?)", `form_day:${t.id}:${form.id}:${today}`, "500");
  assert.throws(
    () => svc.submitPublicForm(hash, { [cTitle.id]: "超额", [cRating.id]: 5, [cCheck.id]: true }, "req-over"),
    (e: unknown) => e instanceof TableError && e.status === 429,
  );
});

test("PR514 P0-03/P1-01/P1-02: offline replica authoritative auto_number, unique conflict, mtime preservation, server-side automation trigger", async () => {
  const srv = makeSvc();
  const a = makeSvc();
  const b = makeSvc();

  const t = srv.svc.createTable({
    name: "工单",
    columns: [
      { name: "单号", type: "auto_number", prefix: "TK-", pad: 3 },
      { name: "编码", type: "text", unique: true },
      { name: "状态", type: "select", choices: [{ name: "新建", color: "blue" }, { name: "已分派", color: "green" }] },
    ],
  });
  const [cAuto, cCode, cStatus] = t.columns;

  // Add a row_added automation that sets 状态 = 已分派
  srv.svc.createAutomation(t.id, {
    name: "自动分派",
    trigger: { type: "row_added" },
    action: { type: "set_field", columnId: cStatus.id, value: "已分派" },
  });

  const syncWithServer = async (client: ReturnType<typeof makeSvc>) => {
    const res = await syncTables(client.sql, async ({ since, items, batch }) => {
      if (!items) return tablePage(srv.sql, since);
      const rewritten: import("../src/tables/replica").Change[] = [];
      const rowEvents = new Map<string, ReplicaRowEvent>();
      const seq = applyReplicaUpload(srv.sql, since, items, batch, undefined, [], { rewritten, rowEvents });
      srv.svc.replicaCommitted();
      if (rowEvents.size) {
        srv.svc.onReplicaRowEvents([...rowEvents.values()]);
      }
      return { seq, items: rewritten, more: false };
    });
    client.svc.replicaCommitted();
    return res;
  };

  // Both replicas pull initial schema
  await syncWithServer(a);
  await syncWithServer(b);

  // Offline: both A and B insert a row — locally both start at TK-001
  const [rowA] = a.svc.insertRows(t.id, [{ [cCode.id]: "U-001", [cStatus.id]: "新建" }]);
  const [rowB] = b.svc.insertRows(t.id, [{ [cCode.id]: "U-002", [cStatus.id]: "新建" }]);
  assert.equal(rowA.values[cAuto.id], "TK-001");
  assert.equal(rowB.values[cAuto.id], "TK-001");

  // A syncs first -> gets authoritative TK-001, automation runs on server setting 状态=已分派
  await syncWithServer(a);
  // B syncs next -> server reassigns B's row to TK-002 and returns rewritten item
  await syncWithServer(b);
  await syncWithServer(a);

  const srvRows = srv.svc.rowsOf(t.id);
  assert.equal(srvRows.length, 2);
  const autoNums = srvRows.map((r) => r.values[cAuto.id]).sort();
  assert.deepEqual(autoNums, ["TK-001", "TK-002"]);
  // P1-01: Automation ran on server for both synced rows with actor="automation"
  assert.ok(srvRows.every((r) => r.values[cStatus.id] === "已分派"));
  const autoLogs = srv.sql.exec<{ actor: string }>("SELECT actor FROM tbl_row_log WHERE table_id = ? AND actor = 'automation'", t.id).toArray();
  assert.equal(autoLogs.length, 2);

  // P1-02: Replica mtime matches server authoritative mtime exactly
  const aRows = a.svc.rowsOf(t.id);
  for (const sr of srvRows) {
    const ar = aRows.find((r) => r.id === sr.id)!;
    assert.equal(ar.values[cAuto.id], sr.values[cAuto.id]);
    assert.equal(ar.mtime, sr.mtime);
  }

  // Unique conflict on offline replicas: BOTH A and B insert new code U-999 while offline -> A wins on server, B flags conflict & keeps local edit in tbl_meta
  a.svc.insertRows(t.id, [{ [cCode.id]: "U-999" }]);
  b.svc.insertRows(t.id, [{ [cCode.id]: "U-999" }]);
  await syncWithServer(a);
  const conflictRes = await syncWithServer(b);
  assert.ok(conflictRes.conflicts.length >= 1);
  assert.equal(srv.svc.rowsOf(t.id).length, 3);
});

test("PR514 P0-05 / R2 P1-15: aiFillColumn honors onlyEmpty with rowIds, detects concurrent human edit conflict, fast-aborts on 401/429", async () => {
  let resolveSlow!: (v: string) => void;
  let calls = 0;
  const { svc } = makeSvc({
    complete: async (_sys, usr) => {
      calls++;
      if (usr.includes("慢行")) {
        return await new Promise<string>((r) => { resolveSlow = r; });
      }
      return JSON.stringify({ value: "AI结果" });
    },
  });
  const t = svc.createTable({
    name: "AI表",
    columns: [
      { name: "标题", type: "text" },
      { name: "摘要", type: "text", ai: { prompt: "总结 {标题}" } },
    ],
  });
  const [cTitle, cSummary] = t.columns;
  const [r1, r2] = svc.insertRows(t.id, [
    { [cTitle.id]: "已有行", [cSummary.id]: "人工内容" },
    { [cTitle.id]: "慢行" },
  ]);

  // Explicit rowIds with onlyEmpty: true skips already-filled r1; concurrent edit on r2 triggers conflict skip
  const fillPromise = svc.aiFillColumn(t.id, cSummary.id, { rowIds: [r1.id, r2.id], onlyEmpty: true });
  await new Promise((r) => setTimeout(r, 15));
  // Human edits r2 while LLM is running
  svc.updateRow(t.id, r2.id, { [cSummary.id]: "人工抢先填写" });
  resolveSlow(JSON.stringify({ value: "过期的AI生成" }));

  const res = await fillPromise;
  assert.equal(calls, 1); // r1 was skipped by onlyEmpty:true
  assert.equal(res.filled, 0);
  assert.equal(res.conflicts, 1);
  assert.equal(svc.rowsOf(t.id).find((r) => r.id === r2.id)!.values[cSummary.id], "人工抢先填写");

  // Fast-abort on 401/429
  let errCalls = 0;
  const errSvc = makeSvc({
    complete: async () => {
      errCalls++;
      const err = new Error("API key invalid") as Error & { status?: number };
      err.status = 401;
      throw err;
    },
  });
  const t2 = errSvc.svc.createTable({
    name: "错误表",
    columns: [
      { name: "标题", type: "text" },
      { name: "摘要", type: "text", ai: { prompt: "总结 {标题}" } },
    ],
  });
  errSvc.svc.insertRows(t2.id, Array.from({ length: 10 }, (_, i) => ({ 标题: `项${i}` })));
  const errRes = await errSvc.svc.aiFillColumn(t2.id, t2.columns[1].id, { onlyEmpty: true });
  assert.equal(errRes.errorCode, "unauthorized");
  assert.ok(errRes.firstError?.includes("API key invalid"));
  assert.ok(errCalls <= 3); // bounded concurrency stopped immediately
});

test("PR514 P0-06/P1-03/P1-09/P2-01/P2-15: restoreLog constraints & atomic batch rollback, auto_number conversion, batchWriteRows atomicity, ai:null clear, purgeExpired cascade", async () => {
  const { svc, sql } = makeSvc();
  const t = svc.createTable({
    name: "约束表",
    columns: [
      { name: "编号", type: "auto_number", prefix: "N-", pad: 2 },
      { name: "唯一码", type: "text", unique: true, required: true },
      { name: "备注", type: "text", ai: { prompt: "摘要 {唯一码}" } },
    ],
  });
  const [cAuto, cCode, cNote] = t.columns;

  // P2-01: Explicitly passing ai: null deletes AI config
  const cleared = svc.updateColumn(t.id, cNote.id, { ai: null });
  assert.equal(cleared.columns.find((c) => c.id === cNote.id)!.ai, undefined);

  // Insert r1 (auto="N-01", code=A) and r2 (auto="N-02", code=B)
  const [r1, r2] = svc.insertRows(t.id, [
    { [cCode.id]: "A", [cNote.id]: "n1" },
    { [cCode.id]: "B", [cNote.id]: "n2" },
  ]);
  assert.equal(r1.values[cAuto.id], "N-01");
  assert.equal(r2.values[cAuto.id], "N-02");

  const lastLogId = (tid: string) => sql.exec<{ n: number }>("SELECT COALESCE(max(n), 0) n FROM tbl_row_log WHERE table_id = ?", tid).one().n;
  const logIdsSince = (tid: string, after: number) =>
    sql.exec<{ n: number }>("SELECT n FROM tbl_row_log WHERE table_id = ? AND n > ? ORDER BY n", tid, after).toArray().map((r) => r.n);

  // Update r1 code A -> A2, then update r2 code B -> A; restoring r1's update back to A MUST fail 409!
  const beforeUpd1 = lastLogId(t.id);
  svc.updateRows(t.id, [{ id: r1.id, values: { [cCode.id]: "A2" } }]);
  const upd1LogIds = logIdsSince(t.id, beforeUpd1);

  svc.updateRows(t.id, [{ id: r2.id, values: { [cCode.id]: "A", [cNote.id]: "changed" } }]);
  assert.throws(
    () => svc.restoreLog(t.id, upd1LogIds[0]),
    (e: unknown) => e instanceof TableError && e.status === 409,
  );

  // P0-06: Atomic batch restore — [upd1 (will fail 409), valid update] must roll back EVERYTHING and leave undone=0
  const beforeUpd2 = lastLogId(t.id);
  svc.updateRows(t.id, [{ id: r1.id, values: { [cNote.id]: "after-note" } }]);
  const upd2LogIds = logIdsSince(t.id, beforeUpd2);
  assert.throws(
    () => svc.restoreLogs(t.id, [upd1LogIds[0], upd2LogIds[0]]),
    (e: unknown) => e instanceof TableError && e.status === 409,
  );
  // r1's note MUST NOT have been reverted because batch rolled back!
  assert.equal(svc.rowsOf(t.id).find((r) => r.id === r1.id)!.values[cNote.id], "after-note");
  const undoneCount = sql.exec<{ n: number }>("SELECT count(*) n FROM tbl_row_log WHERE n IN (?, ?) AND undone = 1", upd1LogIds[0], upd2LogIds[0]).one().n;
  assert.equal(undoneCount, 0);

  // P0-06: Delete r1 and restore it -> preserves original auto_number="N-01"
  const beforeDel = lastLogId(t.id);
  svc.deleteRows(t.id, [r1.id]);
  const delLogIds = logIdsSince(t.id, beforeDel);
  svc.restoreLog(t.id, delLogIds[0]);
  assert.equal(svc.rowsOf(t.id).find((r) => r.id === r1.id)!.values[cAuto.id], "N-01");

  // P1-09: batchWriteRows atomically rolls back updates when insert fails unique constraint
  assert.throws(
    () => svc.batchWriteRows(t.id, {
      updates: [{ id: r1.id, values: { [cNote.id]: "should-rollback" } }],
      inserts: [{ [cCode.id]: "A" }], // duplicate of r2
    }),
    (e: unknown) => e instanceof TableError && e.status === 409,
  );
  assert.equal(svc.rowsOf(t.id).find((r) => r.id === r1.id)!.values[cNote.id], "after-note");

  // P1-03: Converting existing text column to auto_number backfills ID-001..ID-003 deterministically
  const tConv = svc.createTable({
    name: "转换表",
    columns: [{ name: "名", type: "text" }, { name: "旧序号", type: "text" }],
  });
  svc.insertRows(tConv.id, [{ 名: "甲", 旧序号: "abc" }, { 名: "乙", 旧序号: "abc" }, { 名: "丙", 旧序号: "" }]);
  svc.updateColumn(tConv.id, tConv.columns[1].id, { type: "auto_number", prefix: "ID-", pad: 3 });
  assert.deepEqual(svc.rowsOf(tConv.id).map((r) => r.values[tConv.columns[1].id]), ["ID-001", "ID-002", "ID-003"]);
  const [r4] = svc.insertRows(tConv.id, [{ 名: "丁" }]);
  assert.equal(r4.values[tConv.columns[1].id], "ID-004");

  // P2-15: purgeExpired cascades forms, submissions, automations, logs, dedup, and meta
  svc.updateColumn(t.id, cCode.id, { required: false, unique: false });
  const f = await svc.createForm(t.id, { title: "将清理", fields: [{ columnId: cNote.id }] }, "https://demo.ardelva.com");
  const tok = f.shareKey!.split(".")[1];
  svc.submitPublicForm(await sha256(tok), { [cNote.id]: "x" }, "req-purge-1");
  const auto = svc.createAutomation(t.id, {
    name: "将清理规则",
    trigger: { type: "row_added" },
    action: { type: "notify", message: "hi" },
  });
  svc.insertRows(t.id, [{ [cNote.id]: "trigger" }]);
  svc.deleteTable(t.id);
  svc.purgeExpired(Date.now() + 40 * 86400_000);
  assert.equal(sql.exec<{ n: number }>("SELECT count(*) n FROM tbl_forms WHERE table_id = ?", t.id).one().n, 0);
  assert.equal(sql.exec<{ n: number }>("SELECT count(*) n FROM tbl_form_submissions WHERE form_id = ?", f.id).one().n, 0);
  assert.equal(sql.exec<{ n: number }>("SELECT count(*) n FROM tbl_automations WHERE table_id = ?", t.id).one().n, 0);
  assert.equal(sql.exec<{ n: number }>("SELECT count(*) n FROM tbl_automation_logs WHERE automation_id = ?", auto.id).one().n, 0);
  assert.equal(sql.exec<{ n: number }>("SELECT count(*) n FROM tbl_meta WHERE k LIKE ?", `autonum:${t.id}:%`).one().n, 0);
  assert.equal(sql.exec<{ n: number }>("SELECT count(*) n FROM tbl_meta WHERE k LIKE ?", `form_day:${t.id}:%`).one().n, 0);
});

test("PR514 P1-05/P1-06/R2 P1-1..4/P2-03: SQL pushdown vs Engine differential equivalence & bounded FTS", () => {
  const { svc, sql } = makeSvc();
  const t = svc.createTable({
    name: "等价性测试",
    columns: [
      { name: "Name", type: "text" },
      { name: "Amount", type: "number" },
      { name: "Done", type: "checkbox" },
      { name: "Tag", type: "text" },
    ],
  });
  const [cName, cAmt, cDone, cTag] = t.columns;
  svc.insertRows(t.id, [
    { [cName.id]: "张三\u3000", [cAmt.id]: 10, [cDone.id]: true, [cTag.id]: "2026-01-05 10:00" },
    { [cName.id]: "李四\u00a0", [cAmt.id]: null, [cDone.id]: false, [cTag.id]: "2026-01-05" },
    { [cName.id]: "ＡＢＣ公司", [cAmt.id]: 0, [cDone.id]: false, [cTag.id]: "alpha" },
    { [cName.id]: "École", [cAmt.id]: 20, [cDone.id]: true, [cTag.id]: "beta" },
    { [cName.id]: "ÉCOLE", [cAmt.id]: 30, [cDone.id]: false, [cTag.id]: "gamma" },
    { [cName.id]: "Яблоко", [cAmt.id]: 40, [cDone.id]: true, [cTag.id]: "delta" },
  ]);

  const checkEquiv = (label: string, q: Parameters<TablesService["query"]>[1]) => {
    const viaQuery = svc.query(t.id, q).rows.map((r) => r.id);
    const viaEngine = svc.engine().select(svc.get(t.id)!, q).map((r) => r.id);
    assert.deepEqual(viaQuery, viaEngine, `Mismatch for ${label}`);
  };

  // Case-insensitive / trimmed column names
  checkEquiv("case-insensitive col filter", { filters: [{ column: " name ", op: "contains", value: "张" }] });
  checkEquiv("case-insensitive col sort", { sorts: [{ column: " AMOUNT ", desc: true }] });
  // >100 values in `in` filter (uses json_each / safe fallback)
  checkEquiv("120-value IN filter", {
    filters: [{ column: cTag.id, op: "in", value: [...Array.from({ length: 118 }, (_, i) => `v${i}`), "alpha", "gamma"] }],
  });
  // Checkbox sort ASC & DESC
  checkEquiv("checkbox ASC", { sorts: [{ column: cDone.id, desc: false }] });
  checkEquiv("checkbox DESC", { sorts: [{ column: cDone.id, desc: true }] });
  // Full-width / NBSP / non-ASCII case folding & collation
  checkEquiv("full-width space eq", { filters: [{ column: cName.id, op: "eq", value: "张三" }] });
  checkEquiv("nbsp eq", { filters: [{ column: cName.id, op: "eq", value: "李四" }] });
  checkEquiv("non-ASCII case eq", { filters: [{ column: cName.id, op: "eq", value: "école" }] });
  checkEquiv("non-ASCII sort ASC", { sorts: [{ column: cName.id, desc: false }] });
  // Date-like text filter
  checkEquiv("date-like text eq", { filters: [{ column: cTag.id, op: "eq", value: "2026-01-05" }] });
  // Empty string on numeric column
  checkEquiv("numeric eq empty", { filters: [{ column: cAmt.id, op: "eq", value: "" }] });
  checkEquiv("numeric ne empty", { filters: [{ column: cAmt.id, op: "ne", value: "" }] });

  // P2-03: syncTableFts bounded per-table + handles rowid contraction cleanly
  assert.equal(syncTableFts(sql, t.id), true);
  // Simulate rowid contraction (e.g. after VACUUM/dump)
  sql.exec("INSERT OR REPLACE INTO tbl_meta(k, v) VALUES('fts_max_rowid', '999999')");
  assert.equal(syncTableFts(sql, t.id), true);
  assert.equal(svc.query(t.id, { search: "张三" }).rows.length, 1);
});

test("PR514 P1-12/R2 P1-5..7/P2-1..4: formula dates, ReDoS guard, streaming REGEXREPLACE, record-aligned lookups, escapes", () => {
  const refs: RefResolver = {
    column: (name) => name === "订单"
      ? { id: "rel_order", name: "订单", type: "relation" }
      : name === "文本"
        ? { id: "col_文本", name: "文本", type: "text" }
        : null,
    targetColumn: (_rel, name) => ({ id: `tgt_${name}`, name, type: "text" }),
  };
  const relEnv: EvalEnv = {
    get: (id) => (id === "col_文本" ? "abc" : null),
    lookup: (_rel, field) => {
      // Multi-value relation records: record 0 has tags ["A", "B"] & amount 100; record 1 has tags ["C"] & amount 600
      if (field === "tgt_标签") return [["A", "B"], ["C"]];
      if (field === "tgt_金额") return [100, 600];
      if (field === "tgt_品名") return ["苹果", "香蕉"];
      return [];
    },
    today: "2026-01-08",
    now: "2026-01-08 12:00",
  };
  const run = (expr: string): Val => evaluate(parseFormula(expr, refs), relEnv);

  // Strict invalid calendar dates
  assert.deepEqual(run('DATEFORMAT("2026-02-30", "YYYY-MM-DD")'), { err: "#VALUE!" });
  assert.deepEqual(run('DATEFORMAT("2026-02-31", "YYYY-MM-DD")'), { err: "#VALUE!" });
  assert.deepEqual(run('WORKDAY("2026-02-30", 5)'), { err: "#VALUE!" });
  assert.deepEqual(run('NETWORKDAYS("2026-02-30", "2026-03-05")'), { err: "#VALUE!" });
  assert.equal(run('DATEFORMAT("2024-02-29", "YYYY-MM-DD")'), "2024-02-29");

  // DATEFORMAT word boundaries + literal [...]
  assert.equal(run('DATEFORMAT("2026-01-08", "Date: YYYY-MM-DD")'), "Date: 2026-01-08");
  assert.equal(run('DATEFORMAT("2026-01-08", "[YYYY] YYYY-MM-DD")'), "YYYY 2026-01-08");

  // ReDoS guard: adjacent unbounded quantifiers rejected immediately (<50ms on 10k chars)
  const longA = "a".repeat(10_000) + "!";
  const t0 = Date.now();
  assert.deepEqual(run(`REGEXMATCH("${longA}", "a*a*b")`), { err: "#VALUE!" });
  assert.deepEqual(run(`REGEXMATCH("${longA}", ".*.*x")`), { err: "#VALUE!" });
  assert.deepEqual(run(`REGEXMATCH("${longA}", "\\w+\\w+\\w+@")`), { err: "#VALUE!" });
  assert.ok(Date.now() - t0 < 200);

  // REGEXREPLACE streaming output cap
  const bigStr = "a".repeat(3000);
  const bigRep = "x".repeat(20);
  assert.deepEqual(run(`REGEXREPLACE("${bigStr}", "a", "${bigRep}")`), { err: "#VALUE!" });

  // Record-aligned multi-value relation lookup in SUMIF/AVERAGEIF/COUNTIF/XLOOKUP/FILTER
  assert.equal(run('SUMIF({订单.标签}, "C", {订单.金额})'), 600);
  assert.equal(run('SUMIF({订单.标签}, "B", {订单.金额})'), 100);
  assert.equal(run('XLOOKUP("C", {订单.标签}, {订单.品名})'), "香蕉");
  assert.deepEqual(run('FILTER({订单.品名}, {订单.金额} > 500)'), ["香蕉"]);

  // COUNTIF scalar criteria precision: numeric > skips text; =0 doesn't match empty; TRUE matches true
  assert.equal(run('COUNTIF(FILTER({订单.品名}, {订单.金额} > 0), ">0")'), 0);
  assert.equal(run('IF(REGEXMATCH("a123", "\\d+"), "yes", "no")'), "yes");

  // Chinese smart quotes with escaped quote + legacy backslash escapes (preserves old demo behavior without turning \n/\t into control chars)
  assert.equal(run('LEN(“a\\"b”)'), 3);
  assert.equal(run('"C:\\new\\temp"'), "C:newtemp");
  assert.equal(run('"it\\\'s"'), "it's");
  assert.equal(run('"50\\%"'), "50%");
});

test("PR514 P1-04/P1-08/P1-11/P0-07/R2 P1-10: team copy & read-only enforcement, ViewService filterGroups, date automation dedup, grid helpers", async () => {
  // P1-08: ViewService filterGroups + dashboardChartToViewSpec sanitization
  const { svc } = makeSvc();
  const t = svc.createTable({
    name: "销售",
    columns: [
      { name: "地区", type: "select", choices: [{ name: "华东", color: "blue" }, { name: "华北", color: "green" }] },
      { name: "金额", type: "number" },
      { name: "截止", type: "date" },
    ],
  });
  const [cReg, cAmt, cDate] = t.columns;
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
  svc.insertRows(t.id, [
    { [cReg.id]: "华东", [cAmt.id]: 100, [cDate.id]: today },
    { [cReg.id]: "华东", [cAmt.id]: 500, [cDate.id]: today },
    { [cReg.id]: "华北", [cAmt.id]: 300, [cDate.id]: today },
  ]);

  const vs = new ViewService(svc);
  const spec = dashboardChartToViewSpec(
    t.id,
    undefined,
    { id: "c1", chartType: "bar", groupBy: cReg.id, fn: "sum", metricCol: cAmt.id },
    t.columns,
    {
      filters: [{ column: cAmt.id, op: "gt", value: undefined }], // incomplete UI filter should be stripped
      filterGroups: [{ id: "g1", match: "any", filters: [{ column: cAmt.id, op: "gte", value: 300 }] }],
    },
  );
  const viewRes = vs.execute(spec);
  assert.equal(viewRes.data.kind, "aggregate");
  if (viewRes.data.kind === "aggregate") {
    assert.equal(viewRes.data.chart.rows, 2); // 500 and 300 only
  }

  // P1-11: Date automation dedup prevents repeated triggers on same bizDate
  const notified: string[] = [];
  const autoSvc = makeSvc({ onAutomationNotify: (ev) => notified.push(ev.message) });
  const td = autoSvc.svc.createTable({
    name: "任务",
    columns: [{ name: "名", type: "text" }, { name: "截止", type: "date" }],
  });
  autoSvc.svc.insertRows(td.id, [{ 名: "发版", 截止: today }]);
  autoSvc.svc.createAutomation(td.id, {
    name: "到期提醒",
    trigger: { type: "date_approaching", columnId: td.columns[1].id, daysBefore: 1 },
    action: { type: "notify", message: "任务 {名} 即将到期" },
  });
  assert.equal(autoSvc.svc.runDateAutomations().triggered, 1);
  assert.equal(autoSvc.svc.runDateAutomations().triggered, 0); // deduped!
  assert.equal(notified.length, 1);

  // P1-04: Team copy preserves extended column specs & TeamEngine enforces read-only columns
  const src = makeSvc();
  const base = src.svc.createTable({
    name: "项目",
    columns: [{ name: "名", type: "text" }, { name: "预算", type: "number" }],
  });
  const main = src.svc.createTable({
    name: "明细",
    columns: [
      { name: "编号", type: "auto_number", prefix: "D-", pad: 3 },
      { name: "星级", type: "rating", max: 7, required: true },
      { name: "编码", type: "text", unique: true },
      { name: "关联项目", type: "relation", target: { table: base.id } },
      { name: "创建时间", type: "created_time" },
    ],
  });
  const relId = main.columns.find((c) => c.type === "relation")!.id;
  src.svc.addColumn(main.id, { name: "项目预算", type: "lookup", lookup: { relationCol: relId, targetCol: base.columns[1].id } });
  const orgDb = fakeSql();
  orgDb.exec(`CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  orgDb.exec("INSERT INTO members VALUES('owner','Owner','active')");
  const spaces = new Spaces(orgDb, () => {}, true);
  spaces.ensureCommon("owner");
  const common = orgDb.exec<{ space: string }>("SELECT space FROM space_categories WHERE category='common'").one().space;
  const copiedIds = copyTables(orgDb, "owner", common, [
    { meta: src.svc.get(base.id)!, rows: src.svc.rowsOf(base.id) },
    { meta: src.svc.get(main.id)!, rows: src.svc.rowsOf(main.id) },
  ]);
  const te = new TeamEngine(orgDb, copiedIds[1], "owner", true);
  const copiedDef = te.visible()!;
  const copiedAuto = copiedDef.columns.find((c) => c.type === "auto_number")!;
  const copiedRating = copiedDef.columns.find((c) => c.type === "rating")!;
  const copiedLookup = copiedDef.columns.find((c) => c.type === "lookup")!;
  assert.equal(copiedAuto.prefix, "D-");
  assert.equal(copiedAuto.pad, 3);
  assert.equal(copiedAuto.access, "read");
  assert.equal(copiedRating.max, 7);
  assert.equal(copiedRating.required, true);
  assert.ok(copiedLookup.lookup);
  assert.equal(copiedLookup.access, "read");
  // TeamEngine.normalize rejects writing read-only columns
  assert.throws(() => te.normalize(copiedAuto, "99"), /没有操作权限/);
  assert.throws(() => te.normalize(copiedLookup, "hack"), /没有操作权限/);

  // P0-07 / R2 P1-9 / R2 P1-10 / R2 P2-8: Grid helper boundaries
  const cols: Column[] = [
    { id: "c1", name: "标题", type: "text" },
    { id: "c2", name: "数值", type: "number" },
    { id: "c3", name: "日期", type: "date" },
  ];
  const sampleRows: RowOut[] = [
    { id: "r1", rev: 1, seq: 1, created: 1, mtime: 1, links: {}, values: { c1: "A", c2: 10, c3: "2026-01-01" } },
    { id: "r2", rev: 1, seq: 2, created: 2, mtime: 2, links: {}, values: { c1: "B", c2: 20, c3: "2026-01-02" } },
  ];
  const pasteNoAppend = buildPastePlan([["X"], ["Y"], ["Z"]], { row: 1, col: 0 }, sampleRows, cols, () => true, 500, false);
  assert.equal(pasteNoAppend.updates.length, 1);
  assert.equal(pasteNoAppend.inserts.length, 0);
  assert.equal(pasteNoAppend.truncatedRows, 2);

  // Horizontal fill across mismatched column types skips incompatible columns
  const hFill = buildFillPlan(
    { start: { row: 0, col: 0 }, end: { row: 0, col: 0 } },
    { start: { row: 0, col: 0 }, end: { row: 0, col: 2 } },
    sampleRows,
    cols,
    () => true,
  );
  assert.equal(hFill.appliedCells, 0);

  // Cross-frozen merge rejected when multi-column freeze (>1) is active, while default 1-column sticky permits (0,0)-(1,1) merge
  const mCols: Column[] = [
    { id: "c000001", name: "标题", type: "text" },
    { id: "c000002", name: "数值", type: "number" },
    { id: "c000003", name: "日期", type: "date" },
  ];
  const mRows: RowOut[] = [
    { id: "r000000001", rev: 1, seq: 1, created: 1, mtime: 1, links: {}, values: { c000001: "A", c000002: 10 } },
    { id: "r000000002", rev: 1, seq: 2, created: 2, mtime: 2, links: {}, values: { c000001: "B", c000002: 20 } },
  ];
  assert.doesNotThrow(
    () => changeMerge({ row: "r000000001", col: "c000001" }, { row: "r000000002", col: "c000002" }, [], mRows, mCols, 1),
  );
  assert.throws(
    () => changeMerge({ row: "r000000001", col: "c000001" }, { row: "r000000001", col: "c000003" }, [], mRows, mCols, 2),
    /冻结|frozen/,
  );
});

// MARK: Round-2 Regression Tests (R2-P0-01 .. R2-P2-02)

test("PR514 R2-P0-01 & R2-P1-04: DO transactionSync without SAVEPOINT + unique value swap undo & redo", () => {
  const rawSql = fakeSql();
  // Simulate Cloudflare Durable Objects SQLite: forbid SAVEPOINT / BEGIN TRANSACTION statements
  const doSql: SqlStorage = {
    ...rawSql,
    exec(query: string, ...args: unknown[]) {
      if (/\b(SAVEPOINT|BEGIN\s+TRANSACTION)\b/i.test(query)) {
        throw new Error("To execute a transaction, please use storage.transactionSync() instead of SQL SAVEPOINT");
      }
      return rawSql.exec(query, ...args);
    },
  } as SqlStorage;
  const doAtomic = <T>(work: () => T): T => {
    rawSql.exec("SAVEPOINT do_tx");
    try {
      const res = work();
      rawSql.exec("RELEASE do_tx");
      return res;
    } catch (e) {
      rawSql.exec("ROLLBACK TO do_tx");
      rawSql.exec("RELEASE do_tx");
      throw e;
    }
  };
  const svc = new TablesService({
    sql: doSql,
    atomic: doAtomic,
    changed: () => {},
    timeZone: () => "Asia/Shanghai",
    lang: () => "zh",
    notes: () => [],
    doAddress: "b".repeat(64),
  });
  svc.init();

  const t = svc.createTable({
    name: "DO恢复表",
    columns: [
      { name: "编号", type: "auto_number", prefix: "T-" },
      { name: "唯一键", type: "text", unique: true, required: true },
    ],
  });
  const [cAuto, cKey] = t.columns;
  const [r1, r2] = svc.insertRows(t.id, [{ [cKey.id]: "A" }, { [cKey.id]: "B" }]);
  assert.equal(r1.values[cAuto.id], "T-1");
  assert.equal(r2.values[cAuto.id], "T-2");

  const lastLogId = () => rawSql.exec<{ n: number }>("SELECT COALESCE(max(n), 0) n FROM tbl_row_log WHERE table_id = ?", t.id).one().n;
  const logsSince = (after: number) =>
    rawSql.exec<{ n: number }>("SELECT n FROM tbl_row_log WHERE table_id = ? AND n > ? ORDER BY n", t.id, after).toArray().map((r) => r.n);

  // R2-P0-01: Single delete restoreLog in DO mode must NOT execute SAVEPOINT and must succeed
  const beforeDel = lastLogId();
  svc.deleteRows(t.id, [r1.id]);
  const delLogs = logsSince(beforeDel);
  const restored = svc.restoreLog(t.id, delLogs[0]);
  assert.equal(restored.ok, true);
  assert.equal(svc.rowsOf(t.id).find((r) => r.id === r1.id)!.values[cAuto.id], "T-1");

  // R2-P1-04: Valid unique swap A,B -> B,A can be undone AND redone atomically via restoreLogs
  const beforeSwap = lastLogId();
  svc.updateRows(t.id, [
    { id: r1.id, values: { [cKey.id]: "B" } },
    { id: r2.id, values: { [cKey.id]: "A" } },
  ]);
  const swapLogs = logsSince(beforeSwap);
  assert.equal(swapLogs.length, 2);
  assert.equal(svc.rowsOf(t.id).find((r) => r.id === r1.id)!.values[cKey.id], "B");
  assert.equal(svc.rowsOf(t.id).find((r) => r.id === r2.id)!.values[cKey.id], "A");

  const undoRes = svc.restoreLogs(t.id, swapLogs);
  assert.equal(undoRes.restored, 2);
  assert.equal(svc.rowsOf(t.id).find((r) => r.id === r1.id)!.values[cKey.id], "A");
  assert.equal(svc.rowsOf(t.id).find((r) => r.id === r2.id)!.values[cKey.id], "B");

  const redoRes = svc.restoreLogs(t.id, undoRes.logIds);
  assert.equal(redoRes.restored, 2);
  assert.equal(svc.rowsOf(t.id).find((r) => r.id === r1.id)!.values[cKey.id], "B");
  assert.equal(svc.rowsOf(t.id).find((r) => r.id === r2.id)!.values[cKey.id], "A");

  // Failed batch restore rolls back cleanly in DO mode
  const beforeFail = lastLogId();
  svc.deleteRows(t.id, [r1.id]);
  const delAgainLogs = logsSince(beforeFail);
  svc.insertRows(t.id, [{ [cKey.id]: "B" }]); // occupies unique value "B"
  assert.throws(
    () => svc.restoreLogs(t.id, delAgainLogs),
    (e: unknown) => e instanceof TableError && e.status === 409,
  );
  assert.equal(svc.rowsOf(t.id).find((r) => r.id === r1.id), undefined);
});

test("PR514 R2-P0-02: chunked sync for 250/251/500/501 rows + lost final receipt reconciliation without duplicates or re-triggers", async () => {
  for (const rowCount of [250, 251, 500, 501]) {
    const server = makeSvc();
    const client = makeSvc();
    const t = server.svc.createTable({
      name: `大批量${rowCount}`,
      columns: [
        { name: "编号", type: "auto_number", prefix: "B-" },
        { name: "名称", type: "text" },
      ],
    });
    const send = async (input: { since: number; items?: any[]; batch?: any }) => {
      if (!input.items) return tablePage(server.sql, input.since);
      const rewritten: any[] = [];
      const seq = applyReplicaUpload(server.sql, input.since, input.items, input.batch, undefined, [], { rewritten });
      return { seq, more: false, items: rewritten };
    };
    await syncTables(client.sql, send);
    client.svc.replicaCommitted();
    const rowsInput = Array.from({ length: rowCount }, (_, i) => ({ 名称: `行${i + 1}` }));
    client.svc.insertRows(t.id, rowsInput);
    const res = await syncTables(client.sql, send);
    client.svc.replicaCommitted();
    server.svc.replicaCommitted();
    assert.equal(res.conflicts.length, 0);
    assert.equal(server.svc.rowsOf(t.id).length, rowCount);
    assert.equal(client.svc.rowsOf(t.id).length, rowCount);
    const serverNums = new Set(server.svc.rowsOf(t.id).map((r) => r.values[t.columns[0].id]));
    assert.equal(serverNums.size, rowCount);
  }

  // Lost final chunk receipt after server commit: reconcile without duplicate writes or duplicate automation triggers
  const server = makeSvc();
  const client = makeSvc();
  let triggeredCount = 0;
  const serverWithAuto = new TablesService({
    sql: server.sql,
    changed: () => {},
    timeZone: () => "Asia/Shanghai",
    lang: () => "zh",
    notes: () => [],
    doAddress: "c".repeat(64),
    onAutomationNotify: () => { triggeredCount++; },
  });
  serverWithAuto.init();
  const t = serverWithAuto.createTable({
    name: "丢回执表",
    columns: [{ name: "编号", type: "auto_number", prefix: "L-" }, { name: "名", type: "text" }],
  });
  serverWithAuto.createAutomation(t.id, {
    name: "新增通知",
    trigger: { type: "row_added" },
    action: { type: "notify", message: "新增 {名}" },
  });
  let dropFinalOnce = true;
  const sendWithDrop = async (input: { since: number; items?: any[]; batch?: any; opId?: string }) => {
    if (!input.items) return tablePage(server.sql, input.since, input.opId);
    const rewritten: any[] = [];
    const rowEvents = new Map<string, ReplicaRowEvent>();
    const alreadyCommitted = { value: false };
    const seq = applyReplicaUpload(server.sql, input.since, input.items, input.batch, undefined, [], {
      rewritten,
      rowEvents,
      opId: input.opId,
      alreadyCommitted,
    });
    if (seq !== input.since && !alreadyCommitted.value) {
      serverWithAuto.replicaCommitted();
      if (rowEvents.size) serverWithAuto.onReplicaRowEvents([...rowEvents.values()]);
    }
    const isFinalChunk = !input.batch || input.batch.index === input.batch.total - 1;
    if (isFinalChunk && dropFinalOnce) {
      dropFinalOnce = false;
      throw new Error("Simulated network drop after server commit");
    }
    return { seq, more: false, items: rewritten };
  };

  await syncTables(client.sql, sendWithDrop);
  client.svc.replicaCommitted();
  client.svc.insertRows(t.id, Array.from({ length: 251 }, (_, i) => ({ 名: `记录${i + 1}` })));
  const res1 = await syncTables(client.sql, sendWithDrop);
  client.svc.replicaCommitted();
  assert.equal(res1.conflicts.length, 0);
  assert.equal(serverWithAuto.rowsOf(t.id).length, 251);
  assert.equal(client.svc.rowsOf(t.id).length, 251);
  assert.equal(triggeredCount, 251);

  // Subsequent sync must be a clean no-op (no re-upload, no duplicate trigger)
  const res2 = await syncTables(client.sql, sendWithDrop);
  assert.equal(res2.conflicts.length, 0);
  assert.equal(serverWithAuto.rowsOf(t.id).length, 251);
  assert.equal(triggeredCount, 251);
});

test("PR514 R2-P0-03: text -> auto_number column conversion syncs deterministically and converges across replicas", async () => {
  const server = makeSvc();
  const repA = makeSvc();
  const repB = makeSvc();
  const send = async (input: { since: number; items?: any[]; batch?: any }) => {
    if (!input.items) return tablePage(server.sql, input.since);
    const rewritten: any[] = [];
    const seq = applyReplicaUpload(server.sql, input.since, input.items, input.batch, undefined, [], { rewritten });
    if (seq !== input.since) server.svc.replicaCommitted();
    return { seq, more: false, items: rewritten };
  };

  const t = server.svc.createTable({
    name: "改型表",
    columns: [{ name: "标题", type: "text" }, { name: "旧号", type: "text" }],
  });
  const [cTitle, cNum] = t.columns;
  server.svc.insertRows(t.id, [
    { [cTitle.id]: "一", [cNum.id]: "abc" },
    { [cTitle.id]: "二", [cNum.id]: "abc" },
  ]);

  await syncTables(repA.sql, send);
  repA.svc.replicaCommitted();
  await syncTables(repB.sql, send);
  repB.svc.replicaCommitted();

  // Replica A converts cNum from text to auto_number (prefix Z) -> gets Z1, Z2 locally
  repA.svc.updateColumn(t.id, cNum.id, { type: "auto_number", prefix: "Z" });
  assert.deepEqual(repA.svc.rowsOf(t.id).map((r) => r.values[cNum.id]), ["Z1", "Z2"]);

  // Sync Replica A -> server MUST NOT revert to "abc", "abc"!
  const syncA = await syncTables(repA.sql, send);
  repA.svc.replicaCommitted();
  assert.equal(syncA.conflicts.length, 0);
  assert.deepEqual(server.svc.rowsOf(t.id).map((r) => r.values[cNum.id]), ["Z1", "Z2"]);
  assert.deepEqual(repA.svc.rowsOf(t.id).map((r) => r.values[cNum.id]), ["Z1", "Z2"]);

  // Replica B pulls and converges identically
  const syncB = await syncTables(repB.sql, send);
  repB.svc.replicaCommitted();
  assert.equal(syncB.conflicts.length, 0);
  assert.deepEqual(repB.svc.rowsOf(t.id).map((r) => r.values[cNum.id]), ["Z1", "Z2"]);
});

test("PR514 R2-P0-04: stale undo frame blocked by field/row precondition without overwriting newer synced edit", async () => {
  const server = makeSvc();
  const repA = makeSvc();
  const repB = makeSvc();
  const send = async (input: { since: number; items?: any[]; batch?: any }) => {
    if (!input.items) return tablePage(server.sql, input.since);
    const rewritten: any[] = [];
    const seq = applyReplicaUpload(server.sql, input.since, input.items, input.batch, undefined, [], { rewritten });
    if (seq !== input.since) server.svc.replicaCommitted();
    return { seq, more: false, items: rewritten };
  };

  const t = server.svc.createTable({ name: "协同撤销", columns: [{ name: "内容", type: "text" }] });
  const cText = t.columns[0];
  const [row] = server.svc.insertRows(t.id, [{ [cText.id]: "first" }]);
  await syncTables(repA.sql, send);
  repA.svc.replicaCommitted();
  await syncTables(repB.sql, send);
  repB.svc.replicaCommitted();

  // A edits first -> "A edit" and records log ID, then syncs
  const beforeA = repA.sql.exec<{ n: number }>("SELECT COALESCE(max(n), 0) n FROM tbl_row_log WHERE table_id = ?", t.id).one().n;
  repA.svc.updateRow(t.id, row.id, { [cText.id]: "A edit" });
  const aLogId = repA.sql.exec<{ n: number }>("SELECT n FROM tbl_row_log WHERE table_id = ? AND n > ?", t.id, beforeA).one().n;
  await syncTables(repA.sql, send);
  repA.svc.replicaCommitted();

  // B pulls "A edit", edits to "B edit", and syncs
  await syncTables(repB.sql, send);
  repB.svc.replicaCommitted();
  repB.svc.updateRow(t.id, row.id, { [cText.id]: "B edit" });
  await syncTables(repB.sql, send);
  repB.svc.replicaCommitted();

  // A pulls "B edit", then tries to undo A's stale log -> MUST fail 409 and preserve "B edit" + undone=0
  await syncTables(repA.sql, send);
  repA.svc.replicaCommitted();
  assert.equal(repA.svc.rowsOf(t.id).find((r) => r.id === row.id)!.values[cText.id], "B edit");
  assert.throws(
    () => repA.svc.restoreLogs(t.id, [aLogId]),
    (e: unknown) => e instanceof TableError && e.status === 409,
  );
  assert.equal(repA.svc.rowsOf(t.id).find((r) => r.id === row.id)!.values[cText.id], "B edit");
  assert.equal(repA.sql.exec<{ undone: number }>("SELECT undone FROM tbl_row_log WHERE n = ?", aLogId).one().undone, 0);

  // Also test undoing an "add" after subsequent edit -> MUST fail 409
  const beforeAdd = server.sql.exec<{ n: number }>("SELECT COALESCE(max(n), 0) n FROM tbl_row_log WHERE table_id = ?", t.id).one().n;
  const [addedRow] = server.svc.insertRows(t.id, [{ [cText.id]: "init" }]);
  const addLogId = server.sql.exec<{ n: number }>("SELECT n FROM tbl_row_log WHERE table_id = ? AND n > ?", t.id, beforeAdd).one().n;
  server.svc.updateRow(t.id, addedRow.id, { [cText.id]: "edited later" });
  assert.throws(
    () => server.svc.restoreLogs(t.id, [addLogId]),
    (e: unknown) => e instanceof TableError && e.status === 409,
  );
  assert.equal(server.svc.rowsOf(t.id).find((r) => r.id === addedRow.id)!.values[cText.id], "edited later");
});

test("PR514 R2-P0-05: archive merge enforces unique constraints and arbitrates colliding auto_numbers", async () => {
  const libA = makeSvc();
  const libB = makeSvc();
  const t = libA.svc.createTable({
    name: "归档表",
    columns: [
      { name: "编号", type: "auto_number" },
      { name: "唯一值", type: "text", unique: true },
    ],
  });
  const [cAuto, cUniq] = t.columns;
  libA.svc.insertRows(t.id, [{ [cUniq.id]: "seed" }]);

  // Copy initial archive from libA to libB
  const initBytes = pack(snapshot(libA.sql, [libA.svc.get(t.id)!]));
  const initUnpacked = await unpack(initBytes, true);
  assert.ok(initUnpacked);
  let idSeq = 0;
  const genId = (p: string) => `${p}${String(++idSeq).padStart(9, "0")}`;
  applyArchive(libB.svc, libB.sql, initUnpacked.book, "restore", genId);
  libB.svc.replicaCommitted();

  // Case 1: Both add row with SAME unique value "common" and auto_number "2" -> merge MUST fail 409 and preserve libB
  libA.svc.insertRows(t.id, [{ [cUniq.id]: "common" }]);
  libB.svc.insertRows(t.id, [{ [cUniq.id]: "common" }]);
  const conflictBytes = pack(snapshot(libA.sql, [libA.svc.get(t.id)!]));
  const conflictUnpacked = await unpack(conflictBytes, true);
  assert.ok(conflictUnpacked);
  assert.throws(() => {
    libB.sql.exec("SAVEPOINT merge_test");
    try {
      applyArchive(libB.svc, libB.sql, conflictUnpacked.book, "merge", genId);
      libB.sql.exec("RELEASE merge_test");
    } catch (e) {
      libB.sql.exec("ROLLBACK TO merge_test");
      libB.sql.exec("RELEASE merge_test");
      throw e;
    }
  }, (e: unknown) => e instanceof TableError && e.status === 409);
  libB.svc.replicaCommitted();
  assert.equal(libB.svc.rowsOf(t.id).length, 2);

  // Case 2: Different unique values but colliding auto_number "2" -> merge succeeds and re-numbers incoming row to "3"
  const libC = makeSvc();
  const init2 = await unpack(initBytes, true);
  applyArchive(libC.svc, libC.sql, init2!.book, "restore", genId);
  libC.svc.replicaCommitted();
  libC.svc.insertRows(t.id, [{ [cUniq.id]: "unique-c" }]);
  const mergeUnpacked = await unpack(conflictBytes, true);
  applyArchive(libC.svc, libC.sql, mergeUnpacked!.book, "merge", genId);
  libC.svc.replicaCommitted();
  const mergedRows = libC.svc.rowsOf(t.id);
  assert.equal(mergedRows.length, 3);
  const autoNums = mergedRows.map((r) => r.values[cAuto.id]);
  assert.equal(new Set(autoNums).size, 3);
  assert.deepEqual(autoNums.sort(), ["1", "2", "3"]);
});

test("PR514 R2-P1-01: synced tombstone restore preserves original auto_number and does not re-trigger row_added or autoOnAdd", async () => {
  const server = makeSvc();
  const client = makeSvc();
  let autoAddedCount = 0;
  let aiAddedCount = 0;
  const serverSvc = new TablesService({
    sql: server.sql,
    changed: () => {},
    timeZone: () => "Asia/Shanghai",
    lang: () => "zh",
    notes: () => [],
    doAddress: "d".repeat(64),
    onAutomationNotify: () => { autoAddedCount++; },
    onRowAddedAi: (ev) => { aiAddedCount += ev.rowIds.length; },
  });
  serverSvc.init();
  const t = serverSvc.createTable({
    name: "恢复编号表",
    columns: [
      { name: "编号", type: "auto_number" },
      { name: "标题", type: "text" },
      { name: "摘要", type: "text", ai: { prompt: "摘要 {标题}", autoOnAdd: true } },
    ],
  });
  const [cAuto, cTitle] = t.columns;
  serverSvc.createAutomation(t.id, {
    name: "新增提醒",
    trigger: { type: "row_added" },
    action: { type: "notify", message: "新增 {标题}" },
  });
  const send = async (input: { since: number; items?: any[]; batch?: any }) => {
    if (!input.items) return tablePage(server.sql, input.since);
    const rewritten: any[] = [];
    const rowEvents = new Map<string, ReplicaRowEvent>();
    const seq = applyReplicaUpload(server.sql, input.since, input.items, input.batch, undefined, [], { rewritten, rowEvents });
    if (seq !== input.since) {
      serverSvc.replicaCommitted();
      if (rowEvents.size) serverSvc.onReplicaRowEvents([...rowEvents.values()]);
    }
    return { seq, more: false, items: rewritten };
  };

  const [r1] = serverSvc.insertRows(t.id, [{ [cTitle.id]: "一" }, { [cTitle.id]: "二" }]);
  assert.equal(r1.values[cAuto.id], "1");
  const baseAuto = autoAddedCount;
  const baseAi = aiAddedCount;

  await syncTables(client.sql, send);
  client.svc.replicaCommitted();

  // Delete r1 locally and sync tombstone to server
  const beforeDel = client.sql.exec<{ n: number }>("SELECT COALESCE(max(n), 0) n FROM tbl_row_log WHERE table_id = ?", t.id).one().n;
  client.svc.deleteRows(t.id, [r1.id]);
  const delLog = client.sql.exec<{ n: number }>("SELECT n FROM tbl_row_log WHERE table_id = ? AND n > ?", t.id, beforeDel).one().n;
  await syncTables(client.sql, send);
  client.svc.replicaCommitted();
  assert.equal(serverSvc.rowsOf(t.id).length, 1);

  // Restore r1 locally -> gets original "1", sync back to server -> MUST stay "1" (NOT "3") and MUST NOT re-trigger automations/AI
  client.svc.restoreLog(t.id, delLog);
  assert.equal(client.svc.rowsOf(t.id).find((r) => r.id === r1.id)!.values[cAuto.id], "1");
  await syncTables(client.sql, send);
  client.svc.replicaCommitted();
  assert.equal(serverSvc.rowsOf(t.id).find((r) => r.id === r1.id)!.values[cAuto.id], "1");
  assert.equal(client.svc.rowsOf(t.id).find((r) => r.id === r1.id)!.values[cAuto.id], "1");
  assert.equal(autoAddedCount, baseAuto);
  assert.equal(aiAddedCount, baseAi);
});

test("PR514 R2-P1-02: team tables enforce required, unique, auto_number, created_time across addRow/append/cell/acceptCell/restoreRow", () => {
  const src = makeSvc();
  const main = src.svc.createTable({
    name: "团队约束表",
    columns: [
      { name: "编号", type: "auto_number", prefix: "TM-", pad: 2 },
      { name: "编码", type: "text", required: true, unique: true },
      { name: "创建时间", type: "created_time" },
    ],
  });
  const [cAuto, cCode, cCreated] = main.columns;
  src.svc.insertRows(main.id, [{ [cCode.id]: "INIT-1" }]);

  const orgDb = fakeSql();
  orgDb.exec(`CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  orgDb.exec("INSERT INTO members VALUES('owner','Owner','active'),('member','Member','active')");
  const spaces = new Spaces(orgDb, () => {}, true);
  spaces.ensureCommon("owner");
  const common = orgDb.exec<{ space: string }>("SELECT space FROM space_categories WHERE category='common'").one().space;
  const [teamTableId] = copyTables(orgDb, "owner", common, [
    { meta: src.svc.get(main.id)!, rows: src.svc.rowsOf(main.id) },
  ]);

  const ownerSt = new SpaceTables(orgDb, teamTableId, "owner", true);
  // 1. Empty addRow rejected because 编码 is required
  assert.throws(() => ownerSt.change("addRow", {}, true), /必填/);
  // 2. Duplicate unique value rejected on addRow
  assert.throws(() => ownerSt.change("addRow", { cells: { [cCode.id]: "init-1" } }, true), /唯一/);
  // 3. Valid addRow allocates TM-02 and sets real non-zero created_time
  const added = ownerSt.change("addRow", { cells: { [cCode.id]: "NEW-2" } }, true) as { id: string };
  assert.ok(added.id);
  const sheet = ownerSt.read();
  const newRow = sheet.rows.find((r) => r.id === added.id)!;
  assert.equal(newRow.cells[cAuto.id], "TM-02");
  assert.ok(newRow.display?.[cCreated.id] && newRow.display[cCreated.id].startsWith("20"));
  // 4. Editing cell to existing unique value rejected (409)
  assert.throws(
    () => ownerSt.change("cell", { row: added.id, field: cCode.id, value: "INIT-1", version: 0 }, true),
    /唯一/,
  );
  // 5. Append enforces required/unique and allocates TM-03
  assert.throws(() => ownerSt.change("append", { rows: [{ [cCode.id]: "NEW-2" }] }, true), /唯一/);
  ownerSt.change("append", { rows: [{ [cCode.id]: "APP-3" }] }, true);
  const sheet2 = ownerSt.read();
  assert.equal(sheet2.rows.find((r) => r.cells[cCode.id] === "APP-3")!.cells[cAuto.id], "TM-03");
  // 6. Delete row & re-use unique code -> restoreRow MUST fail 409
  const rev0 = Math.max(0, ...Object.values(newRow.versions));
  ownerSt.change("deleteRow", { row: added.id, rev: rev0, deleted: 0 }, true);
  ownerSt.change("addRow", { cells: { [cCode.id]: "NEW-2" } }, true);
  const delRow = orgDb.exec<{ deleted: number }>("SELECT deleted FROM space_rows WHERE item=? AND id=?", teamTableId, added.id).one();
  assert.throws(() => ownerSt.change("restoreRow", { row: added.id, rev: rev0, deleted: delRow.deleted }, true), /唯一/);
});

test("PR514 R2-P1-03: concurrent view edit vs delete produces recoverable conflict instead of silent drop", async () => {
  const server = makeSvc();
  const repA = makeSvc();
  const repB = makeSvc();
  const send = async (input: { since: number; items?: any[]; batch?: any }) => {
    if (!input.items) return tablePage(server.sql, input.since);
    const rewritten: any[] = [];
    const seq = applyReplicaUpload(server.sql, input.since, input.items, input.batch, undefined, [], { rewritten });
    if (seq !== input.since) server.svc.replicaCommitted();
    return { seq, more: false, items: rewritten };
  };

  const t = server.svc.createTable({ name: "视图并发", columns: [{ name: "名", type: "text" }] });
  const v2 = { id: "v_second", name: "第二视图", filters: [], sorts: [], hidden: [], layout: "grid" as const };
  server.svc.updateTable(t.id, { views: [...t.views, v2] });

  await syncTables(repA.sql, send);
  repA.svc.replicaCommitted();
  await syncTables(repB.sql, send);
  repB.svc.replicaCommitted();

  // Device A edits v2 to layout="cards" offline
  const aMeta = repA.svc.get(t.id)!;
  repA.svc.updateTable(t.id, {
    views: aMeta.views.map((v) => (v.id === v2.id ? { ...v, layout: "cards" } : v)),
  });
  // Device B deletes v2 and syncs first
  const bMeta = repB.svc.get(t.id)!;
  repB.svc.updateTable(t.id, { views: bMeta.views.filter((v) => v.id !== v2.id) });
  await syncTables(repB.sql, send);

  // Device A syncs -> MUST record a conflict (NOT silently drop A's edit!)
  const resA = await syncTables(repA.sql, send);
  assert.equal(resA.conflicts.length, 1);
  const storedConflicts = repA.sql.exec<{ k: string }>("SELECT k FROM tbl_meta WHERE k LIKE 'conflict.%'").toArray();
  assert.ok(storedConflicts.length >= 1);
});

test("PR514 R2-P1-05 & R2-P1-06: failed automation does not write dedup + autoOnAdd batches all 31+ rows with persistent job status", async () => {
  // R2-P1-05: Failed unique set_field does NOT mark dedup; releasing value allows same-day retry
  const { svc } = makeSvc();
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
  const t = svc.createTable({
    name: "自动化重试",
    columns: [
      { name: "唯一状态", type: "text", unique: true },
      { name: "截止", type: "date" },
    ],
  });
  const [cUniq, cDate] = t.columns;
  const [rHold, rTarget] = svc.insertRows(t.id, [
    { [cUniq.id]: "URGENT" },
    { [cUniq.id]: "OLD", [cDate.id]: today },
  ]);
  svc.createAutomation(t.id, {
    name: "临期抢占唯一值",
    trigger: { type: "date_approaching", columnId: cDate.id, daysBefore: 1 },
    action: { type: "set_field", columnId: cUniq.id, value: "URGENT" },
  });
  const firstRun = svc.runDateAutomations(t.id);
  assert.equal(firstRun.matched, 1);
  assert.equal(firstRun.triggered, 0);
  assert.equal(firstRun.failed, 1);
  assert.equal(svc.rowsOf(t.id).find((r) => r.id === rTarget.id)!.values[cUniq.id], "OLD");

  // Release "URGENT" and retry same day -> MUST succeed now!
  svc.updateRow(t.id, rHold.id, { [cUniq.id]: "FREE" });
  const secondRun = svc.runDateAutomations(t.id);
  assert.equal(secondRun.matched, 1);
  assert.equal(secondRun.triggered, 1);
  assert.equal(secondRun.failed, 0);
  assert.equal(svc.rowsOf(t.id).find((r) => r.id === rTarget.id)!.values[cUniq.id], "URGENT");
  // Third run is deduped because second run succeeded
  const thirdRun = svc.runDateAutomations(t.id);
  assert.equal(thirdRun.triggered, 0);

  // R2-P1-06: autoOnAdd with 31 rows schedules across batches of 30 and fills ALL 31 rows
  let aiCalls = 0;
  const aiSvc = makeSvc({
    complete: async (_sys, usr) => {
      aiCalls++;
      const m = /标题:\s*(\S+)/.exec(usr);
      return JSON.stringify({ value: `已填:${m?.[1] ?? aiCalls}` });
    },
  });
  const ta = aiSvc.svc.createTable({
    name: "批量AI表",
    columns: [
      { name: "标题", type: "text" },
      { name: "摘要", type: "text", ai: { prompt: "总结 {标题}", autoOnAdd: true } },
    ],
  });
  const added31 = aiSvc.svc.insertRows(ta.id, Array.from({ length: 31 }, (_, i) => ({ 标题: `项${i + 1}` })));
  const jobRes = await aiSvc.svc.runAutoOnAddAi(ta.id, ta.columns[1].id, added31.map((r) => r.id));
  assert.equal(jobRes.status, "done");
  assert.equal(jobRes.total, 31);
  assert.equal(jobRes.processed, 31);
  assert.equal(jobRes.filled, 31);
  assert.equal(aiCalls, 31);
  const persisted = aiSvc.svc.aiFillJob(jobRes.jobId);
  assert.ok(persisted);
  assert.equal(persisted.filled, 31);
  assert.equal(aiSvc.svc.rowsOf(ta.id).every((r) => typeof r.values[ta.columns[1].id] === "string"), true);
});

test("PR514 R2-P2-01 & R2-P2-02: stored Unicode U+212A Kelvin matches ASCII query & legacy formula escapes preserved outside REGEX*", () => {
  // R2-P2-01: Stored Kelvin (U+212A) searched/filtered with ASCII "kelvin" matches Engine.select (incl. pagination & summaries)
  const { svc } = makeSvc();
  const t = svc.createTable({
    name: "Unicode测试",
    columns: [{ name: "词条", type: "text" }],
  });
  const cWord = t.columns[0];
  svc.insertRows(t.id, [
    { [cWord.id]: "\u212Aelvin" }, // Kelvin
    { [cWord.id]: "Celsius" },
    { [cWord.id]: "Kelvin-2" },
  ]);
  for (const q of [
    { search: "kelvin" },
    { search: "kelvin", offset: 1, limit: 1 },
    { filters: [{ column: cWord.id, op: "eq" as const, value: "kelvin" }] },
    { filters: [{ column: cWord.id, op: "contains" as const, value: "kelvin" }] },
    { search: "kelvin", summaries: { [cWord.id]: "count" as const } },
  ]) {
    const qRes = svc.query(t.id, q);
    const engAll = svc.engine().select(svc.get(t.id)!, q);
    assert.equal(qRes.total, engAll.length);
    const off = q.offset ?? 0;
    const lim = q.limit ?? 200;
    assert.deepEqual(qRes.rows.map((r) => r.id), engAll.slice(off, off + lim).map((r) => r.id));
  }

  // R2-P2-02: Ordinary string literals keep legacy demo escape semantics; REGEX* pattern literals preserve regex escapes
  const refs: RefResolver = { column: () => null, targetColumn: () => null };
  const env: EvalEnv = { get: () => null, lookup: () => [], today: "2026-01-01", now: "2026-01-01 00:00" };
  const ev = (expr: string) => evaluate(parseFormula(expr, refs), env);
  assert.equal(ev('"\\d"'), "d");
  assert.equal(ev('"\\s"'), "s");
  assert.equal(ev('"\\."'), ".");
  assert.equal(ev('CONCAT("a", "\\d", "\\.")'), "ad.");
  assert.equal(ev('REGEXMATCH("a123", "\\d+")'), true);
  assert.equal(ev('REGEXMATCH("a123", "\\\\d+")'), true);
  assert.equal(ev('REGEXEXTRACT("v1.2", "\\d\\.\\d")'), "1.2");
  assert.equal(ev('REGEXEXTRACT("v1.2", "\\\\d\\\\.\\\\d")'), "1.2");
  assert.equal(ev('REGEXREPLACE("a 1 b 2", "\\s+", "-")'), "a-1-b-2");
});

// MARK: PR #514 Round-3 复审回归测试（先复现再修复）

test("PR514 R3-P0-01: large-receipt paginated pull applies table and row purges and fails safely without advancing cursor on midway error", async () => {
  const server = makeSvc();
  const client = makeSvc();

  // 1. Create trashed+expired tables (T_old, T_old2) and a table with a trashed+expired row (T_row) plus main auto-number table (T_main)
  const tOld = server.svc.createTable({ name: "待过期表", columns: [{ name: "名", type: "text" }] });
  const [oldRow] = server.svc.insertRows(tOld.id, [{ [tOld.columns[0].id]: "旧数据" }]);
  server.svc.deleteTable(tOld.id);

  const tOld2 = server.svc.createTable({ name: "待过期表2", columns: [{ name: "名", type: "text" }] });
  const [oldRow2] = server.svc.insertRows(tOld2.id, [{ [tOld2.columns[0].id]: "旧数据2" }]);
  server.svc.deleteTable(tOld2.id);

  const tRow = server.svc.createTable({ name: "行过期表", columns: [{ name: "名", type: "text" }] });
  const [delRow, keepRow] = server.svc.insertRows(tRow.id, [
    { [tRow.columns[0].id]: "待物理删除行" },
    { [tRow.columns[0].id]: "保留行" },
  ]);
  server.svc.deleteRows(tRow.id, [delRow.id]);

  const tMain = server.svc.createTable({
    name: "大回执表",
    columns: [
      { name: "编号", type: "auto_number", prefix: "B-", pad: 3 },
      { name: "正文", type: "text" },
    ],
  });
  const cBody = tMain.columns[1];

  // Mark T_old and delRow as already expired (31 days ago); keep T_old2 un-expired until step 2
  const expiredTs = Date.now() - 31 * 86_400_000;
  server.sql.exec("UPDATE tbl_tables SET mtime = ? WHERE id = ?", expiredTs, tOld.id);
  server.sql.exec("UPDATE tbl_rows SET mtime = ? WHERE id = ?", expiredTs, delRow.id);

  let purgeOnNextPull = false;
  let failPullPageNumber = 0;
  let pullCount = 0;
  let sawMoreTrue = 0;

  const send = async (input: { since: number; items?: any[]; batch?: any; opId?: string }) => {
    if (!input.items) {
      if (purgeOnNextPull) {
        purgeOnNextPull = false;
        server.svc.purgeExpired();
      }
      pullCount++;
      if (failPullPageNumber && pullCount === failPullPageNumber) {
        throw new Error("simulated midway pull network error");
      }
      return tablePage(server.sql, input.since, input.opId);
    }
    const rewritten: any[] = [];
    const alreadyCommitted = { value: false };
    const seq = applyReplicaUpload(server.sql, input.since, input.items, input.batch, undefined, [], {
      rewritten,
      opId: input.opId,
      alreadyCommitted,
    });
    if (seq !== input.since && !alreadyCommitted.value) server.svc.replicaCommitted();
    const dedup = new Map<string, any>();
    for (const r of rewritten) dedup.set(r.id, r);
    const receipt = [...dedup.values()];
    const tooBig = receipt.length > 0 && new TextEncoder().encode(JSON.stringify(receipt)).length > 1_500_000;
    if (tooBig) {
      sawMoreTrue++;
      purgeOnNextPull = true;
    }
    return { seq, more: tooBig, items: tooBig ? [] : receipt };
  };

  // Initial sync so client has T_old, oldRow, T_old2, oldRow2, delRow, keepRow, T_main
  await syncTables(client.sql, send);
  client.svc.replicaCommitted();
  assert.equal(client.sql.exec("SELECT 1 FROM tbl_tables WHERE id = ?", tOld.id).toArray().length, 1);
  assert.equal(client.sql.exec("SELECT 1 FROM tbl_rows WHERE id = ?", oldRow.id).toArray().length, 1);
  assert.equal(client.sql.exec("SELECT 1 FROM tbl_rows WHERE id = ?", delRow.id).toArray().length, 1);

  // Part A: Direct large-receipt (more:true) paginated pull with table + row purges occurring between upload and pull
  const payload = "x".repeat(7_500);
  client.svc.insertRows(
    tMain.id,
    Array.from({ length: 220 }, (_, i) => ({ [cBody.id]: `A-${i}:${payload}` })),
  );
  const resA = await syncTables(client.sql, send);
  client.svc.replicaCommitted();
  assert.equal(resA.conflicts.length, 0);
  assert.equal(sawMoreTrue, 1, "expected large receipt more:true branch");

  // Server purged T_old and delRow; client MUST also have purged them (table, rows, row_log, base.*)
  assert.equal(server.sql.exec("SELECT 1 FROM tbl_tables WHERE id = ?", tOld.id).toArray().length, 0);
  assert.equal(server.sql.exec("SELECT 1 FROM tbl_rows WHERE id = ?", delRow.id).toArray().length, 0);
  assert.equal(client.sql.exec("SELECT 1 FROM tbl_tables WHERE id = ?", tOld.id).toArray().length, 0, "purged table must be removed locally");
  assert.equal(client.sql.exec("SELECT 1 FROM tbl_rows WHERE table_id = ?", tOld.id).toArray().length, 0, "purged table rows must be removed locally");
  assert.equal(client.sql.exec("SELECT 1 FROM tbl_row_log WHERE table_id = ?", tOld.id).toArray().length, 0, "purged table row_log must be removed locally");
  assert.equal(client.sql.exec("SELECT 1 FROM tbl_meta WHERE k = ?", `base.${tOld.id}`).toArray().length, 0);
  assert.equal(client.sql.exec("SELECT 1 FROM tbl_meta WHERE k = ?", `base.${oldRow.id}`).toArray().length, 0);
  assert.equal(client.sql.exec("SELECT 1 FROM tbl_rows WHERE id = ?", delRow.id).toArray().length, 0, "purged row must be removed locally");
  assert.equal(client.sql.exec("SELECT 1 FROM tbl_meta WHERE k = ?", `base.${delRow.id}`).toArray().length, 0);
  assert.equal(client.sql.exec("SELECT 1 FROM tbl_rows WHERE id = ?", keepRow.id).toArray().length, 1);
  assert.equal(client.svc.rowsOf(tMain.id).length, 220);

  // Part B: Midway failure during multi-page large-receipt pull must NOT advance sync.remote past unapplied events
  server.sql.exec("UPDATE tbl_tables SET mtime = ? WHERE id = ?", expiredTs, tOld2.id);
  client.svc.insertRows(
    tMain.id,
    Array.from({ length: 260 }, (_, i) => ({ [cBody.id]: `B-${i}:${payload}` })),
  );
  pullCount = 0;
  failPullPageNumber = 3; // pull #1 = initial download, pull #2 = 1st page of post-upload pull (250 items, more:true), pull #3 = 2nd page fails midway
  const remoteBefore = Number(client.sql.exec<{ v: string }>("SELECT v FROM tbl_meta WHERE k = 'sync.remote'").one().v);
  await assert.rejects(() => syncTables(client.sql, send), /simulated midway pull network error/);
  const remoteAfterFail = Number(client.sql.exec<{ v: string }>("SELECT v FROM tbl_meta WHERE k = 'sync.remote'").one().v);
  assert.equal(remoteAfterFail, remoteBefore, "midway failure must not advance sync.remote past unapplied events");

  // Retry sync cleanly -> must reconcile via opId and converge completely, purging T_old2 + oldRow2 with zero conflicts/duplicates
  failPullPageNumber = 0;
  const resB = await syncTables(client.sql, send);
  client.svc.replicaCommitted();
  assert.equal(resB.conflicts.length, 0);
  assert.equal(client.sql.exec("SELECT 1 FROM tbl_tables WHERE id = ?", tOld2.id).toArray().length, 0, "purged table 2 must be removed on retry");
  assert.equal(client.sql.exec("SELECT 1 FROM tbl_rows WHERE table_id = ?", tOld2.id).toArray().length, 0);
  assert.equal(client.sql.exec("SELECT 1 FROM tbl_meta WHERE k = ?", `base.${oldRow2.id}`).toArray().length, 0);
  assert.equal(client.svc.rowsOf(tMain.id).length, 480);
  assert.equal(server.svc.rowsOf(tMain.id).length, 480);

  // Repeat incremental sync: clean no-op with zero residue
  const res3 = await syncTables(client.sql, send);
  assert.equal(res3.conflicts.length, 0);
  assert.equal(client.sql.exec("SELECT 1 FROM tbl_tables WHERE id = ?", tOld.id).toArray().length, 0);
  assert.equal(client.sql.exec("SELECT 1 FROM tbl_tables WHERE id = ?", tOld2.id).toArray().length, 0);
});

test("PR514 R3-P1-01: lost final receipt with row_added set_field & AI backfill reconciles with zero false conflicts; real concurrent edits still conflict", async () => {
  const server = makeSvc();
  const client = makeSvc();

  const t = server.svc.createTable({
    name: "回填对账表",
    columns: [
      { name: "A", type: "text" },
      { name: "B", type: "text" },
      { name: "C", type: "text", ai: { prompt: "生成摘要", autoOnAdd: true } },
      { name: "N", type: "auto_number", prefix: "N-", pad: 3 },
    ],
  });
  const [cA, cB, cC, cN] = t.columns;

  // Configure automation: row_added -> set_field(B, "yes")
  server.svc.createAutomation(t.id, {
    name: "自动填充B",
    trigger: { type: "row_added" },
    action: { type: "set_field", columnId: cB.id, value: "yes" },
    enabled: true,
  });

  let dropFinalOnce = true;
  let blockPullDuringError = true;
  let aiCallCount = 0;

  const runServerAiBackfill = (tableId: string, rowIds: string[]) => {
    for (const rid of rowIds) {
      aiCallCount++;
      server.svc.updateRow(tableId, rid, { [cC.id]: `AI:${rid.slice(-4)}` });
    }
  };

  const send = async (input: { since: number; items?: any[]; batch?: any; opId?: string }) => {
    if (!input.items) {
      if (blockPullDuringError) throw new Error("network still down");
      return tablePage(server.sql, input.since, input.opId);
    }
    const rewritten: any[] = [];
    const rowEvents = new Map<string, ReplicaRowEvent>();
    const seq = applyReplicaUpload(server.sql, input.since, input.items, input.batch, undefined, [], {
      rewritten,
      rowEvents,
      opId: input.opId,
    });
    if (seq !== input.since) {
      server.svc.replicaCommitted();
      if (rowEvents.size) {
        server.svc.onReplicaRowEvents([...rowEvents.values()]);
        for (const ev of rowEvents.values()) {
          if (ev.added.length) runServerAiBackfill(ev.tableId, ev.added.map((r) => r.id));
        }
      }
    }
    const isFinal = !input.batch || input.batch.index === input.batch.total - 1;
    if (isFinal && dropFinalOnce) {
      dropFinalOnce = false;
      blockPullDuringError = true;
      throw new Error("simulated lost final receipt");
    }
    return { seq, more: false, items: rewritten };
  };

  // Initial sync
  blockPullDuringError = false;
  await syncTables(client.sql, send);
  client.svc.replicaCommitted();

  // Offline add 251 rows (2 chunks: 250 + 1)
  client.svc.insertRows(
    t.id,
    Array.from({ length: 251 }, (_, i) => ({ [cA.id]: `item-${i}` })),
  );

  // First sync: server commits all 251 rows + runs set_field(B="yes") + runs AI backfill(C), then drops final receipt & network stays down
  await assert.rejects(
    () => syncTables(client.sql, send),
    /simulated lost final receipt/,
  );
  assert.equal(server.svc.rowsOf(t.id).length, 251);
  assert.equal(aiCallCount, 251);

  // Network recovers -> retry syncTables: MUST reconcile cleanly via stable opId receipt with ZERO conflicts, ZERO duplicate rows/triggers, and full B="yes" + AI values on client!
  blockPullDuringError = false;
  const retry = await syncTables(client.sql, send);
  client.svc.replicaCommitted();
  assert.equal(retry.conflicts.length, 0, "lost final receipt with automation/AI backfill must produce 0 false conflicts");
  assert.equal(server.svc.rowsOf(t.id).length, 251, "no duplicate rows on server");
  assert.equal(client.svc.rowsOf(t.id).length, 251, "exact 251 rows on client");
  assert.equal(aiCallCount, 251, "AI backfill must not re-trigger on retry");

  const sRows = new Map(server.svc.rowsOf(t.id).map((r) => [r.id, r]));
  for (const cr of client.svc.rowsOf(t.id)) {
    const sr = sRows.get(cr.id)!;
    assert.ok(sr);
    assert.equal(cr.values[cB.id], "yes");
    assert.equal(cr.values[cC.id], sr.values[cC.id]);
    assert.equal(cr.values[cN.id], sr.values[cN.id]);
  }
  const dedupCount = server.sql.exec<{ n: number }>("SELECT COUNT(*) n FROM tbl_automation_dedup").one().n;
  assert.equal(dedupCount, 251, "automation must fire exactly once per row");

  // Control case: REAL concurrent edit on the same field MUST still produce a recoverable conflict!
  const targetRow = client.svc.rowsOf(t.id)[0];
  server.svc.updateRow(t.id, targetRow.id, { [cA.id]: "server-concurrent-edit" });
  client.svc.updateRow(t.id, targetRow.id, { [cA.id]: "client-concurrent-edit" });
  const concRes = await syncTables(client.sql, send);
  client.svc.replicaCommitted();
  assert.equal(concRes.conflicts.length, 1, "real concurrent edit must still produce a recoverable conflict");
  assert.equal(concRes.conflicts[0].id, targetRow.id);
  assert.equal(client.svc.rowsOf(t.id).find((r) => r.id === targetRow.id)!.values[cA.id], "server-concurrent-edit");
  const conflictMeta = client.sql.exec<{ v: string }>("SELECT v FROM tbl_meta WHERE k LIKE ?", `conflict.${targetRow.id}.%`).toArray();
  assert.equal(conflictMeta.length, 1, "local conflicting edit must be preserved in tbl_meta for recovery");
});

test("PR514 R3-P1-02: acceptCell re-validates unique constraint on approval and preserves pending proposal on conflict", () => {
  const src = makeSvc();
  const main = src.svc.createTable({
    name: "审批唯一表",
    columns: [
      { name: "编码", type: "text", required: true, unique: true },
      { name: "备注", type: "text" },
    ],
  });
  const [cCode, cNote] = main.columns;
  src.svc.insertRows(main.id, [{ [cCode.id]: "A-001" }, { [cCode.id]: "A-002" }]);

  const orgDb = fakeSql();
  orgDb.exec(`CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  orgDb.exec("INSERT INTO members VALUES('owner','Owner','active'),('editor1','Editor','active')");
  const spaces = new Spaces(orgDb, () => {}, true);
  spaces.ensureCommon("owner");
  const common = orgDb.exec<{ space: string }>("SELECT space FROM space_categories WHERE category='common'").one().space;
  const [teamTableId] = copyTables(orgDb, "owner", common, [
    { meta: src.svc.get(main.id)!, rows: src.svc.rowsOf(main.id) },
  ]);

  const ownerSt = new SpaceTables(orgDb, teamTableId, "owner", true);
  const editorSt = new SpaceTables(orgDb, teamTableId, "editor1", false);

  // Enable approval on 编码 column
  ownerSt.change(
    "columns",
    { ownOnly: false, access: { [cCode.id]: "edit", [cNote.id]: "edit" }, approval: { [cCode.id]: true, [cNote.id]: false }, remind: "" },
    true,
  );

  // Non-admin editor cannot directly set approval-gated field in addRow
  assert.throws(() => editorSt.change("addRow", { cells: { [cCode.id]: "A-003" } }, true), /无权|403|权限/);

  const rows0 = ownerSt.read().rows;
  const row1 = rows0.find((r) => r.cells[cCode.id] === "A-001")!;
  const row2 = rows0.find((r) => r.cells[cCode.id] === "A-002")!;

  // Editor proposes changing row1 from A-001 -> A-999 (currently unused -> enters space_pending)
  const propRes = editorSt.change("cell", { row: row1.id, field: cCode.id, value: "A-999", version: 0 }, true) as { pending?: boolean };
  assert.equal(propRes.pending, true);
  const pending1 = ownerSt.read().pending;
  assert.equal(pending1.length, 1);

  // Before approval, admin takes A-999 on row2!
  ownerSt.change("cell", { row: row2.id, field: cCode.id, value: "A-999", version: 0 }, true);

  // Admin tries to approve editor's pending proposal -> MUST fail 409 unique conflict AND preserve the pending record!
  assert.throws(
    () => ownerSt.change("acceptCell", { id: pending1[0].id, reason: "ok" }, true),
    (e: any) => e?.status === 409 && /唯一/.test(e?.message ?? ""),
  );
  const afterFailSheet = ownerSt.read();
  assert.equal(afterFailSheet.pending.length, 1, "failed acceptCell must keep pending proposal intact");
  assert.equal(afterFailSheet.rows.find((r) => r.id === row1.id)!.cells[cCode.id], "A-001", "row1 must stay unchanged on failed approval");

  // Once row2 frees A-999, re-running acceptCell succeeds and removes pending proposal
  ownerSt.change("cell", { row: row2.id, field: cCode.id, value: "A-002-NEW", version: 1 }, true);
  ownerSt.change("acceptCell", { id: pending1[0].id, reason: "approved" }, true);
  const afterPassSheet = ownerSt.read();
  assert.equal(afterPassSheet.pending.length, 0);
  assert.equal(afterPassSheet.rows.find((r) => r.id === row1.id)!.cells[cCode.id], "A-999");
});

test("PR514 R4-P1-01: persisted pendingOp survives discarded SQLite snapshot across remote unrelated changes, next-day audit, and real local edits", async () => {
  const cloneSvc = (src: ReturnType<typeof makeSvc>) => {
    const dst = makeSvc();
    for (const tbl of ["tbl_tables", "tbl_rows", "tbl_meta", "tbl_removed"]) {
      dst.sql.exec(`DELETE FROM ${tbl}`);
      for (const r of src.sql.exec<Record<string, unknown>>(`SELECT * FROM ${tbl}`).toArray()) {
        const cols = Object.keys(r);
        dst.sql.exec(
          `INSERT INTO ${tbl}(${cols.join(",")}) VALUES(${cols.map(() => "?").join(",")})`,
          ...cols.map((c) => r[c]),
        );
      }
    }
    dst.svc.replicaCommitted();
    return dst;
  };

  async function runScenario(mode: "remote_change" | "next_day_audit" | "real_local_edit") {
    const server = makeSvc();
    const t = server.svc.createTable({
      name: "持久化对账表",
      columns: [
        { name: "编号", type: "auto_number", prefix: "P-", pad: 3 },
        { name: "A", type: "text" },
        { name: "B", type: "text" },
      ],
    });
    const [, cA, cB] = t.columns;
    server.svc.createAutomation(t.id, {
      name: "新增回填B",
      trigger: { type: "row_added" },
      action: { type: "set_field", columnId: cB.id, value: "yes" },
    });

    let persistedSnapshot = makeSvc();
    let persistedPendingOp: PendingOpMeta | null = null;
    let offlineAfterDrop = false;
    let dropFinalOnce = true;
    let autoExecCount = 0;

    const send = async (input: { since: number; items?: any[]; batch?: any; opId?: string }) => {
      if (offlineAfterDrop) throw new Error("network still offline");
      if (!input.items) return tablePage(server.sql, input.since, input.opId);
      const rewritten: any[] = [];
      const rowEvents = new Map<string, ReplicaRowEvent>();
      const alreadyCommitted = { value: false };
      const seq = applyReplicaUpload(server.sql, input.since, input.items, input.batch, undefined, [], {
        rewritten,
        rowEvents,
        opId: input.opId,
        alreadyCommitted,
      });
      if (seq !== input.since && !alreadyCommitted.value) {
        server.svc.replicaCommitted();
        if (rowEvents.size) {
          server.svc.onReplicaRowEvents([...rowEvents.values()]);
          for (const ev of rowEvents.values()) autoExecCount += ev.added.length;
        }
      }
      const isFinal = !input.batch || input.batch.index === input.batch.total - 1;
      if (isFinal && dropFinalOnce) {
        dropFinalOnce = false;
        offlineAfterDrop = true; // immediate reconciliation pull also fails, matching real prolonged disconnect
        throw new Error("lost final receipt");
      }
      return { seq, more: false, items: rewritten };
    };

    // Initial sync
    await syncTables(persistedSnapshot.sql, send);
    persistedSnapshot.svc.replicaCommitted();

    // Client offline inserts 251 rows into persisted snapshot
    const inserted = persistedSnapshot.svc.insertRows(
      t.id,
      Array.from({ length: 251 }, (_, i) => ({ [cA.id]: `项-${i + 1}` })),
    );

    // Server creates an unrelated table -> advances remote seq before client syncs!
    server.svc.createTable({ name: "无关表", columns: [{ name: "名", type: "text" }] });

    // Round 1: open temporary copy of persistedSnapshot, persist pendingOp before upload, drop receipt & discard temp SQLite!
    const tempDb = cloneSvc(persistedSnapshot);
    await assert.rejects(
      () =>
        syncTables(tempDb.sql, send, false, {
          pendingOp: persistedPendingOp,
          persistPendingOp: (op) => {
            persistedPendingOp = op;
            return true;
          },
        }),
      /lost final receipt/,
    );
    assert.ok(persistedPendingOp, "pendingOp must be persisted via external writer before upload");
    // Discard tempDb! persistedSnapshot still has pre-sync sync.remote and NO sync.pending_op inside SQLite!
    assert.equal(persistedSnapshot.sql.exec("SELECT 1 FROM tbl_meta WHERE k = 'sync.pending_op'").toArray().length, 0);
    assert.equal(server.svc.rowsOf(t.id).length, 251);
    assert.equal(autoExecCount, 251);

    // For real_local_edit scenario, user edits row 0 locally BEFORE retry
    if (mode === "real_local_edit") {
      persistedSnapshot.svc.updateRow(t.id, inserted[0].id, { [cB.id]: "local-override" });
    }

    // Network comes back; reopen from persistedSnapshot and retry (with audit=true for next_day_audit)
    offlineAfterDrop = false;
    const retryDb = cloneSvc(persistedSnapshot);
    const res = await syncTables(retryDb.sql, send, mode === "next_day_audit", {
      pendingOp: persistedPendingOp,
      persistPendingOp: (op) => {
        persistedPendingOp = op;
        return true;
      },
    });
    retryDb.svc.replicaCommitted();
    persistedSnapshot = retryDb;
    persistedPendingOp = null;

    assert.equal(server.svc.rowsOf(t.id).length, 251, `${mode}: no duplicate server rows`);
    assert.equal(persistedSnapshot.svc.rowsOf(t.id).length, 251, `${mode}: all 251 rows present locally`);
    assert.equal(autoExecCount, 251, `${mode}: automation must not re-trigger on retry`);

    if (mode === "real_local_edit") {
      assert.equal(res.conflicts.length, 1, "locally edited row after failed upload must produce 1 real conflict");
      assert.equal(res.conflicts[0].id, inserted[0].id);
      const conflictRows = persistedSnapshot.sql.exec("SELECT k FROM tbl_meta WHERE k LIKE 'conflict.%'").toArray();
      assert.equal(conflictRows.length, 1);
    } else {
      assert.equal(res.conflicts.length, 0, `${mode}: zero false conflicts on snapshot recovery`);
      const rows = persistedSnapshot.svc.rowsOf(t.id);
      assert.ok(rows.every((r) => r.values[cB.id] === "yes"), `${mode}: server set_field backfill adopted`);
    }

    // Follow-up sync is a clean no-op
    const res2 = await syncTables(persistedSnapshot.sql, send, false, { pendingOp: persistedPendingOp });
    assert.equal(res2.conflicts.length, 0);
    assert.equal(autoExecCount, 251);
  }

  await runScenario("remote_change");
  await runScenario("next_day_audit");
  await runScenario("real_local_edit");
});

test("PR514 R5-P0-01: native apiBridge Store contract persists pendingOp via sqlite+catalog before chunk 0, sends upload, reconciles after lost receipt, and clears atomically", async () => {
  const { configureSqlEngine, syncNativeTables, prepare, sqlAdapter, commitLocal } = await import("../web/lib/deviceCore");
  const initSqlJs = (await import("sql.js")).default;
  const SQL = await initSqlJs();
  configureSqlEngine(Promise.resolve(SQL));

  const server = makeSvc();
  let autoCount = 0;
  const t = server.svc.createTable({
    name: "原生桥接表",
    columns: [
      { name: "编号", type: "auto_number", prefix: "N-", pad: 2 },
      { name: "内容", type: "text" },
    ],
  });
  const [, cContent] = t.columns;
  const [initRow] = server.svc.insertRows(t.id, [{ [cContent.id]: "first" }]);
  server.svc.createAutomation(t.id, {
    name: "新增通知",
    trigger: { type: "row_added" },
    action: { type: "notify", message: "{内容}" },
  });

  // 严格镜像 server/web/embed/apiBridge.ts L45-55 的 Store 契约：
  // 1) read 只读 sqlite；2) write 必须同时提供 sqlite + catalog，校验 account/revision 并更新状态
  let state: { account: string; revision: number; sqlite?: Uint8Array; catalog?: string; definitions?: Record<string, string> } = {
    account: "acct-1",
    revision: 1,
  };
  let writeCount = 0;
  let pendingOpSeenBeforeFirstChunk = false;
  let firstChunkSent = false;
  let dropFinalOnce = false;
  let offlineAfterDrop = false;

  const makeBridgeStore = (expectedAccount = "acct-1") => ({
    read: async (k: string) => (k === "sqlite" ? state.sqlite : undefined),
    write: async (changes: Map<string, unknown>, catalog?: string, definitions?: Record<string, string>) => {
      const db = changes.get("sqlite") as Uint8Array | undefined;
      if (!db || !catalog) throw new Error("表格更新失败");
      if (state.account !== expectedAccount) throw new Error("登录身份已更新");
      writeCount++;
      state = {
        account: state.account,
        revision: state.revision + 1,
        sqlite: new Uint8Array(db),
        catalog,
        definitions,
      };
    },
  });

  const inspectPersistedPendingOp = async () => {
    if (!state.sqlite) return null;
    const d = new SQL.Database(state.sqlite);
    try {
      const rows = sqlAdapter(d).exec<{ v: string }>("SELECT v FROM tbl_meta WHERE k = 'sync.pending_op'").toArray();
      return rows[0]?.v ? JSON.parse(rows[0].v) : null;
    } finally {
      d.close();
    }
  };

  const send = async (input: any) => {
    if (offlineAfterDrop) throw new Error("offline");
    if (!input.items) return tablePage(server.sql, input.since, input.opId);
    // 验证发出首片时，桥接 Store 磁盘快照已包含 sync.pending_op
    firstChunkSent = true;
    if (await inspectPersistedPendingOp()) pendingOpSeenBeforeFirstChunk = true;
    const rewritten: any[] = [];
    const rowEvents = new Map<string, ReplicaRowEvent>();
    const alreadyCommitted = { value: false };
    const seq = applyReplicaUpload(server.sql, input.since, input.items, input.batch, undefined, [], {
      rewritten,
      rowEvents,
      opId: input.opId,
      alreadyCommitted,
    });
    if (seq !== input.since && !alreadyCommitted.value) {
      server.svc.replicaCommitted();
      if (rowEvents.size) {
        server.svc.onReplicaRowEvents([...rowEvents.values()]);
        for (const ev of rowEvents.values()) autoCount += ev.added.length;
      }
    }
    const isFinal = !input.batch || input.batch.index === input.batch.total - 1;
    if (isFinal && dropFinalOnce) {
      dropFinalOnce = false;
      offlineAfterDrop = true;
      throw new Error("lost native receipt");
    }
    return { seq, more: false, items: rewritten };
  };

  const localEdit = async (fn: (svc: TablesService) => void) => {
    const d = new SQL.Database(state.sqlite);
    try {
      await prepare(d);
      const svc = new TablesService({ sql: sqlAdapter(d), changed: () => {}, timeZone: () => "Asia/Shanghai", lang: () => "zh", notes: () => [] });
      svc.init();
      fn(svc);
      await commitLocal(makeBridgeStore(), d, new Map([["sqlite", d.export()]]), true);
    } finally {
      d.close();
    }
  };

  // 1. 首次同步拉取 "first"
  await syncNativeTables(makeBridgeStore(), send);
  assert.ok(state.sqlite && state.catalog);
  assert.equal(await inspectPersistedPendingOp(), null);

  // 2. 本地修改 first -> second 并同步：不得抛出“表格更新失败”，首片前凭据已落盘且上传成功、完成后原子清除
  await localEdit((svc) => svc.updateRow(t.id, initRow.id, { [cContent.id]: "second" }));
  const writesBefore = writeCount;
  await syncNativeTables(makeBridgeStore(), send);
  assert.equal(firstChunkSent, true, "first upload chunk must be sent");
  assert.equal(pendingOpSeenBeforeFirstChunk, true, "pendingOp must be persisted to bridge sqlite before chunk 0");
  assert.ok(writeCount >= writesBefore + 2, "bridge store must receive pre-upload persist and post-commit clear writes");
  assert.equal(server.svc.rowsOf(t.id).find((r) => r.id === initRow.id)?.values[cContent.id], "second");
  assert.equal(await inspectPersistedPendingOp(), null, "pendingOp must be cleared atomically after commit");

  // 3. 本地新增 + 删除 + 丢回执 + 离线重开重试：凭据留在 sqlite，重试零冲突零重复触发，落盘后清除
  let addedId = "";
  await localEdit((svc) => {
    const [added] = svc.insertRows(t.id, [{ [cContent.id]: "native-add" }]);
    addedId = added.id;
    svc.deleteRows(t.id, [initRow.id]);
  });
  dropFinalOnce = true;
  await assert.rejects(() => syncNativeTables(makeBridgeStore(), send), /lost native receipt/);
  assert.ok(await inspectPersistedPendingOp(), "pendingOp must remain persisted after lost receipt");
  assert.equal(autoCount, 1);

  // 重开后网络恢复，重试对账收敛
  offlineAfterDrop = false;
  const retryRes = await syncNativeTables(makeBridgeStore(), send);
  assert.equal(retryRes.conflicts.length, 0);
  assert.equal(autoCount, 1, "no duplicate automation trigger on native retry");
  assert.equal(await inspectPersistedPendingOp(), null, "pendingOp cleared after authoritative reconciliation");
  assert.deepEqual(
    server.svc.rowsOf(t.id).map((r) => [r.id, r.values[cContent.id]]),
    [[addedId, "native-add"]],
  );

  // 4. 账号切换隔离仍受保护
  await localEdit((svc) => svc.updateRow(t.id, addedId, { [cContent.id]: "acct-check" }));
  state.account = "acct-2";
  await assert.rejects(() => syncNativeTables(makeBridgeStore("acct-1"), send), /登录身份已更新/);
});

test("PR514 R5-P0-02: post-drop local revert to original value, undo, edit to third, concurrent device edit, audit retry, and over-budget fallback", async () => {
  const cloneSvc = (src: ReturnType<typeof makeSvc>) => {
    const dst = makeSvc();
    for (const tbl of ["tbl_tables", "tbl_rows", "tbl_meta", "tbl_removed"]) {
      dst.sql.exec(`DELETE FROM ${tbl}`);
      for (const r of src.sql.exec<Record<string, unknown>>(`SELECT * FROM ${tbl}`).toArray()) {
        const cols = Object.keys(r);
        dst.sql.exec(
          `INSERT INTO ${tbl}(${cols.join(",")}) VALUES(${cols.map(() => "?").join(",")})`,
          ...cols.map((c) => r[c]),
        );
      }
    }
    dst.svc.replicaCommitted();
    return dst;
  };

  async function runPostDropCase(kind: "revert_first" | "undo_first" | "edit_third" | "other_device_fourth" | "audit_revert_first" | "no_snapshot_conflict") {
    const server = makeSvc();
    const t = server.svc.createTable({ name: "回退基线表", columns: [{ name: "值", type: "text" }] });
    const [cVal] = t.columns;
    const [row] = server.svc.insertRows(t.id, [{ [cVal.id]: "first" }]);

    let persisted = makeSvc();
    let persistedPendingOp: PendingOpMeta | null = null;
    let dropFinalOnce = true;
    let offline = false;

    const send = async (input: { since: number; items?: any[]; batch?: any; opId?: string }) => {
      if (offline) throw new Error("offline");
      if (!input.items) return tablePage(server.sql, input.since, input.opId);
      const rewritten: any[] = [];
      const alreadyCommitted = { value: false };
      const seq = applyReplicaUpload(server.sql, input.since, input.items, input.batch, undefined, [], {
        rewritten,
        opId: input.opId,
        alreadyCommitted,
      });
      if (seq !== input.since && !alreadyCommitted.value) server.svc.replicaCommitted();
      const isFinal = !input.batch || input.batch.index === input.batch.total - 1;
      if (isFinal && dropFinalOnce) {
        dropFinalOnce = false;
        offline = true;
        throw new Error("lost final receipt");
      }
      return { seq, more: false, items: rewritten };
    };

    // 1. 初始同步：双方均为 first
    await syncTables(persisted.sql, send);
    persisted.svc.replicaCommitted();

    // 2. 本地改 first -> second，上传提交成功但丢回执并丢弃临时库
    persisted.svc.updateRow(t.id, row.id, { [cVal.id]: "second" });
    const temp = cloneSvc(persisted);
    await assert.rejects(
      () =>
        syncTables(temp.sql, send, false, {
          pendingOp: persistedPendingOp,
          persistPendingOp: (op) => {
            persistedPendingOp = kind === "no_snapshot_conflict" ? { opId: op.opId, baseSeq: op.baseSeq, itemHashes: op.itemHashes } : op;
            return true;
          },
        }),
      /lost final receipt/,
    );
    assert.equal(server.svc.rowsOf(t.id)[0].values[cVal.id], "second");
    assert.ok(persistedPendingOp);

    // 3. 丢回执后在持久化副本上继续本地编辑（或另一设备也在服务端编辑）
    if (kind === "revert_first" || kind === "audit_revert_first" || kind === "no_snapshot_conflict") {
      persisted.svc.updateRow(t.id, row.id, { [cVal.id]: "first" });
    } else if (kind === "undo_first") {
      // 通过历史撤销恢复为 first
      const logId = persisted.sql.exec<{ n: number }>("SELECT MAX(n) n FROM tbl_row_log WHERE row_id = ?", row.id).one().n;
      persisted.svc.restoreLog(t.id, logId);
      assert.equal(persisted.svc.rowsOf(t.id)[0].values[cVal.id], "first");
    } else if (kind === "edit_third") {
      persisted.svc.updateRow(t.id, row.id, { [cVal.id]: "third" });
    } else if (kind === "other_device_fourth") {
      server.svc.updateRow(t.id, row.id, { [cVal.id]: "fourth" });
      persisted.svc.updateRow(t.id, row.id, { [cVal.id]: "first" });
    }

    // 4. 恢复网络并从持久化副本重试
    offline = false;
    const retryDb = cloneSvc(persisted);
    const res = await syncTables(retryDb.sql, send, kind === "audit_revert_first", {
      pendingOp: persistedPendingOp,
      persistPendingOp: (op) => {
        persistedPendingOp = op;
        return true;
      },
    });
    retryDb.svc.replicaCommitted();
    persisted = retryDb;
    persistedPendingOp = null;

    if (kind === "other_device_fourth") {
      assert.equal(res.conflicts.length, 1, "concurrent edit by another device must produce 1 recoverable conflict");
      assert.equal(persisted.sql.exec("SELECT k FROM tbl_meta WHERE k LIKE 'conflict.%'").toArray().length, 1);
      assert.equal(server.svc.rowsOf(t.id)[0].values[cVal.id], "fourth");
    } else if (kind === "no_snapshot_conflict") {
      assert.equal(res.conflicts.length, 1, "missing submitted snapshot must fail safe to recoverable conflict instead of silent overwrite");
      assert.equal(persisted.sql.exec("SELECT k FROM tbl_meta WHERE k LIKE 'conflict.%'").toArray().length, 1);
    } else if (kind === "edit_third") {
      assert.equal(res.conflicts.length, 0);
      assert.equal(server.svc.rowsOf(t.id)[0].values[cVal.id], "third");
      assert.equal(persisted.svc.rowsOf(t.id)[0].values[cVal.id], "third");
    } else {
      // revert_first / undo_first / audit_revert_first: 最后一次编辑 first 必须被保留并同步到服务端
      assert.equal(res.conflicts.length, 0, `${kind}: revert back to first must be cleanly preserved`);
      assert.equal(server.svc.rowsOf(t.id)[0].values[cVal.id], "first", `${kind}: server must converge to first`);
      assert.equal(persisted.svc.rowsOf(t.id)[0].values[cVal.id], "first", `${kind}: local must keep first`);
    }
  }

  await runPostDropCase("revert_first");
  await runPostDropCase("undo_first");
  await runPostDropCase("edit_third");
  await runPostDropCase("other_device_fourth");
  await runPostDropCase("audit_revert_first");
  await runPostDropCase("no_snapshot_conflict");
});

test("PR514 R6-P0-01: dropped receipt retry preserves independent remote additions, deletions, multi-select, relation, and new local 3rd-col edits on Web and Native bridge", async () => {
  const cloneSvc = (src: ReturnType<typeof makeSvc>) => {
    const dst = makeSvc();
    for (const tbl of ["tbl_tables", "tbl_rows", "tbl_meta", "tbl_removed"]) {
      dst.sql.exec(`DELETE FROM ${tbl}`);
      for (const r of src.sql.exec<Record<string, unknown>>(`SELECT * FROM ${tbl}`).toArray()) {
        const cols = Object.keys(r);
        dst.sql.exec(
          `INSERT INTO ${tbl}(${cols.join(",")}) VALUES(${cols.map(() => "?").join(",")})`,
          ...cols.map((c) => r[c]),
        );
      }
    }
    dst.svc.replicaCommitted();
    return dst;
  };

  async function runWebCase(mode: "no_local_edit" | "edit_third_col" | "remote_delete_and_edit_third") {
    const server = makeSvc();
    const targetTbl = server.svc.createTable({ name: "关联目标", columns: [{ name: "名", type: "text" }] });
    const [rel1, rel2] = server.svc.insertRows(targetTbl.id, [
      { [targetTbl.columns[0].id]: "R1" },
      { [targetTbl.columns[0].id]: "R2" },
    ]);
    const t = server.svc.createTable({
      name: "独立列保留表",
      columns: [
        { name: "A", type: "text" },
        { name: "B", type: "text" },
        { name: "C", type: "text" },
        { name: "D", type: "text" },
        { name: "标签", type: "multi", choices: [{ name: "t1" }, { name: "t2" }] },
        { name: "关联", type: "relation", target: { table: targetTbl.id } },
      ],
    });
    const [cA, cB, cC, cD, cTags, cRel] = t.columns;
    const [row] = server.svc.insertRows(t.id, [
      {
        [cA.id]: "first",
        ...(mode === "remote_delete_and_edit_third" ? { [cD.id]: "old-D" } : {}),
        [cTags.id]: ["t1"],
        [cRel.id]: [rel1.id],
      },
    ]);

    let persisted = makeSvc();
    let persistedPendingOp: PendingOpMeta | null = null;
    let dropFinalOnce = true;
    let offline = false;

    const send = async (input: { since: number; items?: any[]; batch?: any; opId?: string }) => {
      if (offline) throw new Error("offline");
      if (!input.items) return tablePage(server.sql, input.since, input.opId);
      const rewritten: any[] = [];
      const alreadyCommitted = { value: false };
      const seq = applyReplicaUpload(server.sql, input.since, input.items, input.batch, undefined, [], {
        rewritten,
        opId: input.opId,
        alreadyCommitted,
      });
      if (seq !== input.since && !alreadyCommitted.value) server.svc.replicaCommitted();
      const isFinal = !input.batch || input.batch.index === input.batch.total - 1;
      if (isFinal && dropFinalOnce) {
        dropFinalOnce = false;
        offline = true;
        throw new Error("lost final receipt");
      }
      return { seq, more: false, items: rewritten };
    };

    // 1. 初始同步
    await syncTables(persisted.sql, send);
    persisted.svc.replicaCommitted();

    // 2. 设备一离线改 A=second；设备二先提交 B=from B、标签、关联（以及删除 D）
    persisted.svc.updateRow(t.id, row.id, { [cA.id]: "second" });
    server.svc.updateRow(t.id, row.id, {
      [cB.id]: "from B",
      ...(mode === "remote_delete_and_edit_third" ? { [cD.id]: null } : {}),
      [cTags.id]: ["t1", "t2"],
      [cRel.id]: [rel1.id, rel2.id],
    });

    // 3. 设备一在临时副本上拉取合并并上传：服务端已同时落库 A=second & B=from B，但最终回执丢失
    const temp = cloneSvc(persisted);
    await assert.rejects(
      () =>
        syncTables(temp.sql, send, false, {
          pendingOp: persistedPendingOp,
          persistPendingOp: (op) => {
            persistedPendingOp = op;
            return true;
          },
        }),
      /lost final receipt/,
    );
    assert.equal(server.svc.rowsOf(t.id)[0].values[cA.id], "second");
    assert.equal(server.svc.rowsOf(t.id)[0].values[cB.id], "from B");

    // 4. 按模式在旧持久化副本上决定是否新增本地第三列编辑
    if (mode === "edit_third_col" || mode === "remote_delete_and_edit_third") {
      persisted.svc.updateRow(t.id, row.id, { [cC.id]: "from C" });
    }

    // 5. 网络恢复后重试：不得清空 B，也不得复活已删 D，所有独立修改与多选/关系列全部保留
    offline = false;
    const retryDb = cloneSvc(persisted);
    const res = await syncTables(retryDb.sql, send, false, {
      pendingOp: persistedPendingOp,
      persistPendingOp: (op) => {
        persistedPendingOp = op;
        return true;
      },
    });
    retryDb.svc.replicaCommitted();

    assert.equal(res.conflicts.length, 0, `${mode}: must have 0 conflicts`);
    for (const [label, svc] of [
      ["server", server.svc],
      ["client", retryDb.svc],
    ] as const) {
      const v = svc.rowsOf(t.id).find((r) => r.id === row.id)!.values;
      assert.equal(v[cA.id], "second", `${mode} (${label}): A preserved`);
      assert.equal(v[cB.id], "from B", `${mode} (${label}): remote B must NOT be cleared`);
      assert.deepEqual(v[cTags.id], ["t1", "t2"], `${mode} (${label}): multi_select preserved`);
      assert.deepEqual(v[cRel.id], [rel1.id, rel2.id], `${mode} (${label}): relation preserved`);
      if (mode === "edit_third_col" || mode === "remote_delete_and_edit_third") {
        assert.equal(v[cC.id], "from C", `${mode} (${label}): local 3rd col C preserved`);
      }
      if (mode === "remote_delete_and_edit_third") {
        assert.equal(v[cD.id] ?? null, null, `${mode} (${label}): remote deletion of D must NOT be resurrected`);
      }
    }
  }

  await runWebCase("no_local_edit");
  await runWebCase("edit_third_col");
  await runWebCase("remote_delete_and_edit_third");

  // 原生 apiBridge Store 路径实测（含无新编辑与新增第三列编辑两种情况）
  const { configureSqlEngine, syncNativeTables, prepare, sqlAdapter, commitLocal } = await import("../web/lib/deviceCore");
  const initSqlJs = (await import("sql.js")).default;
  const SQL = await initSqlJs();
  configureSqlEngine(Promise.resolve(SQL));

  for (const editThird of [false, true]) {
    const server = makeSvc();
    const t = server.svc.createTable({
      name: "原生独立列保留表",
      columns: [
        { name: "A", type: "text" },
        { name: "B", type: "text" },
        { name: "C", type: "text" },
      ],
    });
    const [cA, cB, cC] = t.columns;
    const [row] = server.svc.insertRows(t.id, [{ [cA.id]: "first" }]);

    let state: { sqlite?: Uint8Array; catalog?: string } = {};
    const store = {
      read: async (k: string) => (k === "sqlite" ? state.sqlite : undefined),
      write: async (changes: Map<string, unknown>, catalog?: string) => {
        const db = changes.get("sqlite") as Uint8Array | undefined;
        if (!db || !catalog) throw new Error("表格更新失败");
        state = { sqlite: new Uint8Array(db), catalog };
      },
    };
    let dropFinalOnce = false;
    let offline = false;
    const send = async (input: any) => {
      if (offline) throw new Error("offline");
      if (!input.items) return tablePage(server.sql, input.since, input.opId);
      const rewritten: any[] = [];
      const alreadyCommitted = { value: false };
      const seq = applyReplicaUpload(server.sql, input.since, input.items, input.batch, undefined, [], {
        rewritten,
        opId: input.opId,
        alreadyCommitted,
      });
      if (seq !== input.since && !alreadyCommitted.value) server.svc.replicaCommitted();
      const isFinal = !input.batch || input.batch.index === input.batch.total - 1;
      if (isFinal && dropFinalOnce) {
        dropFinalOnce = false;
        offline = true;
        throw new Error("lost native receipt");
      }
      return { seq, more: false, items: rewritten };
    };
    const localEdit = async (fn: (svc: TablesService) => void) => {
      const d = new SQL.Database(state.sqlite);
      try {
        await prepare(d);
        const svc = new TablesService({ sql: sqlAdapter(d), changed: () => {}, timeZone: () => "Asia/Shanghai", lang: () => "zh", notes: () => [] });
        svc.init();
        fn(svc);
        await commitLocal(store, d, new Map([["sqlite", d.export()]]), true);
      } finally {
        d.close();
      }
    };

    await syncNativeTables(store, send);
    await localEdit((svc) => svc.updateRow(t.id, row.id, { [cA.id]: "second" }));
    server.svc.updateRow(t.id, row.id, { [cB.id]: "from B" });

    dropFinalOnce = true;
    await assert.rejects(() => syncNativeTables(store, send), /lost native receipt/);
    if (editThird) {
      await localEdit((svc) => svc.updateRow(t.id, row.id, { [cC.id]: "native C" }));
    }

    offline = false;
    const res = await syncNativeTables(store, send);
    assert.equal(res.conflicts.length, 0);
    assert.equal(server.svc.rowsOf(t.id)[0].values[cA.id], "second");
    assert.equal(server.svc.rowsOf(t.id)[0].values[cB.id], "from B");
    if (editThird) assert.equal(server.svc.rowsOf(t.id)[0].values[cC.id], "native C");

    const checkDb = new SQL.Database(state.sqlite);
    try {
      const localSvc = new TablesService({ sql: sqlAdapter(checkDb), changed: () => {}, timeZone: () => "Asia/Shanghai", lang: () => "zh", notes: () => [] });
      localSvc.init();
      const lv = localSvc.rowsOf(t.id)[0].values;
      assert.equal(lv[cA.id], "second");
      assert.equal(lv[cB.id], "from B");
      if (editThird) assert.equal(lv[cC.id], "native C");
    } finally {
      checkDb.close();
    }
  }
});

test("PR514 R6-P0-02: expired/pruned commit receipt at Day 6/8/30 never silently drops local revert or undo (covers cleanup, other device edit, full audit, and unreached server)", async () => {
  const cloneSvc = (src: ReturnType<typeof makeSvc>) => {
    const dst = makeSvc();
    for (const tbl of ["tbl_tables", "tbl_rows", "tbl_meta", "tbl_removed"]) {
      dst.sql.exec(`DELETE FROM ${tbl}`);
      for (const r of src.sql.exec<Record<string, unknown>>(`SELECT * FROM ${tbl}`).toArray()) {
        const cols = Object.keys(r);
        dst.sql.exec(
          `INSERT INTO ${tbl}(${cols.join(",")}) VALUES(${cols.map(() => "?").join(",")})`,
          ...cols.map((c) => r[c]),
        );
      }
    }
    dst.svc.replicaCommitted();
    return dst;
  };

  type ExpiryCase = {
    name: string;
    daysLater: number;
    action: "revert" | "undo" | "none";
    audit?: boolean;
    otherDeviceEdit?: "unrelated_table" | "same_row_other_value" | "same_row_second_unreached" | "same_row_reverted_first";
    expectConflict: boolean;
    expectAuthoritative: string;
    expectConflictVal?: string;
  };

  const cases: ExpiryCase[] = [
    { name: "day6_control_revert", daysLater: 6, action: "revert", otherDeviceEdit: "unrelated_table", expectConflict: false, expectAuthoritative: "first" },
    { name: "day6_control_undo", daysLater: 6, action: "undo", otherDeviceEdit: "unrelated_table", expectConflict: false, expectAuthoritative: "first" },
    { name: "day8_pruned_revert", daysLater: 8, action: "revert", otherDeviceEdit: "unrelated_table", expectConflict: true, expectAuthoritative: "second", expectConflictVal: "first" },
    { name: "day8_pruned_undo", daysLater: 8, action: "undo", otherDeviceEdit: "unrelated_table", expectConflict: true, expectAuthoritative: "second", expectConflictVal: "first" },
    { name: "day8_pruned_audit", daysLater: 8, action: "revert", audit: true, otherDeviceEdit: "unrelated_table", expectConflict: true, expectAuthoritative: "second", expectConflictVal: "first" },
    { name: "day8_pruned_other_edit", daysLater: 8, action: "revert", otherDeviceEdit: "same_row_other_value", expectConflict: true, expectAuthoritative: "other-device", expectConflictVal: "first" },
    { name: "day8_pruned_remote_reverted_to_first", daysLater: 8, action: "none", otherDeviceEdit: "same_row_reverted_first", expectConflict: true, expectAuthoritative: "first", expectConflictVal: "second" },
    { name: "day30_pruned_revert", daysLater: 30, action: "revert", otherDeviceEdit: "unrelated_table", expectConflict: true, expectAuthoritative: "second", expectConflictVal: "first" },
    { name: "day30_pruned_audit", daysLater: 30, action: "revert", audit: true, otherDeviceEdit: "unrelated_table", expectConflict: true, expectAuthoritative: "second", expectConflictVal: "first" },
    { name: "unreached_server_other_wrote_second", daysLater: 1, action: "revert", otherDeviceEdit: "same_row_second_unreached", expectConflict: true, expectAuthoritative: "second", expectConflictVal: "first" },
  ];

  const realNow = Date.now;
  let fakeNow = Date.UTC(2026, 0, 1, 0, 0, 0);
  Date.now = () => fakeNow;
  try {
    for (const c of cases) {
      fakeNow = Date.UTC(2026, 0, 1, 0, 0, 0);
      const server = makeSvc();
      const t = server.svc.createTable({ name: `凭据过期_${c.name}`, columns: [{ name: "值", type: "text" }] });
      const [cVal] = t.columns;
      const [row] = server.svc.insertRows(t.id, [{ [cVal.id]: "first" }]);
      const otherTbl = server.svc.createTable({ name: "无关表", columns: [{ name: "名", type: "text" }] });

      let persisted = makeSvc();
      const dev2 = makeSvc();
      let persistedPendingOp: PendingOpMeta | null = null;
      let failBeforeServer = c.otherDeviceEdit === "same_row_second_unreached";
      let dropFinalOnce = !failBeforeServer;
      let offline = false;

      const send = async (input: { since: number; items?: any[]; batch?: any; opId?: string }) => {
        if (offline) throw new Error("offline");
        if (!input.items) return tablePage(server.sql, input.since, input.opId);
        if (failBeforeServer) {
          failBeforeServer = false;
          offline = true;
          throw new Error("failed before reaching server");
        }
        const rewritten: any[] = [];
        const alreadyCommitted = { value: false };
        const seq = applyReplicaUpload(server.sql, input.since, input.items, input.batch, undefined, [], {
          rewritten,
          opId: input.opId,
          alreadyCommitted,
        });
        if (seq !== input.since && !alreadyCommitted.value) server.svc.replicaCommitted();
        const isFinal = !input.batch || input.batch.index === input.batch.total - 1;
        if (isFinal && dropFinalOnce) {
          dropFinalOnce = false;
          offline = true;
          throw new Error("lost final receipt");
        }
        return { seq, more: false, items: rewritten };
      };

      const sendDev2 = async (input: { since: number; items?: any[]; batch?: any; opId?: string }) => {
        if (!input.items) return tablePage(server.sql, input.since, input.opId);
        const rewritten: any[] = [];
        const seq = applyReplicaUpload(server.sql, input.since, input.items, input.batch, undefined, [], {
          rewritten,
          opId: input.opId,
        });
        if (seq !== input.since) server.svc.replicaCommitted();
        return { seq, more: false, items: rewritten };
      };

      await syncTables(persisted.sql, send);
      persisted.svc.replicaCommitted();
      await syncTables(dev2.sql, sendDev2);
      dev2.svc.replicaCommitted();

      // 设备一改 first -> second，上传后丢回执（或未到达服务端）
      persisted.svc.updateRow(t.id, row.id, { [cVal.id]: "second" });
      const temp = cloneSvc(persisted);
      await assert.rejects(
        () =>
          syncTables(temp.sql, send, false, {
            pendingOp: persistedPendingOp,
            persistPendingOp: (op) => {
              persistedPendingOp = op;
              return true;
            },
          }),
        /lost final receipt|failed before reaching server/,
      );
      assert.ok(persistedPendingOp);

      // 设备一离线改回 first（或通过撤销恢复 first，或保持无本地新编辑）
      if (c.action === "undo") {
        const logId = persisted.sql.exec<{ n: number }>("SELECT MAX(n) n FROM tbl_row_log WHERE row_id = ?", row.id).one().n;
        persisted.svc.restoreLog(t.id, logId);
        assert.equal(persisted.svc.rowsOf(t.id)[0].values[cVal.id], "first");
      } else if (c.action === "revert") {
        persisted.svc.updateRow(t.id, row.id, { [cVal.id]: "first" });
        assert.equal(persisted.svc.rowsOf(t.id)[0].values[cVal.id], "first");
      }

      // 推进时间并由设备二提交变更（第 8 / 30 天会触发服务端 tbl_replica_commits 清理）
      fakeNow += c.daysLater * 86_400_000;
      await syncTables(dev2.sql, sendDev2);
      dev2.svc.replicaCommitted();
      if (c.otherDeviceEdit === "unrelated_table") {
        dev2.svc.insertRows(otherTbl.id, [{ [otherTbl.columns[0].id]: `d2-${c.daysLater}` }]);
      } else if (c.otherDeviceEdit === "same_row_other_value") {
        dev2.svc.updateRow(t.id, row.id, { [cVal.id]: "other-device" });
      } else if (c.otherDeviceEdit === "same_row_second_unreached") {
        dev2.svc.updateRow(t.id, row.id, { [cVal.id]: "second" });
      } else if (c.otherDeviceEdit === "same_row_reverted_first") {
        dev2.svc.updateRow(t.id, row.id, { [cVal.id]: "first" });
      }
      await syncTables(dev2.sql, sendDev2);
      dev2.svc.replicaCommitted();

      // 设备一重新上线重试（增量或全量审计）
      offline = false;
      const retryDb = cloneSvc(persisted);
      const res = await syncTables(retryDb.sql, send, !!c.audit, {
        pendingOp: persistedPendingOp,
        persistPendingOp: (op) => {
          persistedPendingOp = op;
          return true;
        },
      });
      retryDb.svc.replicaCommitted();

      assert.equal(server.svc.rowsOf(t.id)[0].values[cVal.id], c.expectAuthoritative, `${c.name}: server authoritative value`);
      assert.equal(retryDb.svc.rowsOf(t.id)[0].values[cVal.id], c.expectAuthoritative, `${c.name}: client authoritative value`);
      if (c.expectConflict) {
        const expectedConflictVal = c.expectConflictVal ?? "first";
        assert.equal(res.conflicts.length, 1, `${c.name}: must preserve 1 recoverable conflict instead of silently overwriting`);
        assert.equal((res.conflicts[0] as any).values[cVal.id], expectedConflictVal, `${c.name}: conflict payload must keep '${expectedConflictVal}'`);
        const savedConflicts = retryDb.sql.exec<{ v: string }>("SELECT v FROM tbl_meta WHERE k LIKE 'conflict.%'").toArray();
        assert.equal(savedConflicts.length, 1, `${c.name}: conflict must be persisted in tbl_meta`);
        assert.equal(JSON.parse(savedConflicts[0].v).values[cVal.id], expectedConflictVal);
      } else {
        assert.equal(res.conflicts.length, 0, `${c.name}: control case must converge cleanly with 0 conflicts`);
      }
    }
  } finally {
    Date.now = realNow;
  }
});



