import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fakeSql } from "./memory-helpers";
import { trError } from "../src/i18n";
import { langFromAcceptLanguage } from "../src/notes/lang";
import { Spaces } from "../src/org/spaces";
import { TablesService, localTableTools } from "../src/tables";
import { LightApps, AppError } from "../src/apps";
import { applyOps } from "../src/configsync";
import { emptyConfig, newMessage, type Provider } from "../src/types";
import { OpenAIClient, resetLearnedResponseFormatForTest } from "../src/llm/openai";
import { ViewError } from "../src/views/protocol";

const serverSrc = (rel: string) => readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), "utf8");

function makeTables() {
  const events: (string | null)[] = [];
  const sql = fakeSql();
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

function makeSpaces(enterprise = false) {
  const db = fakeSql();
  db.exec(`CREATE TABLE kv(key TEXT PRIMARY KEY,val TEXT);
    CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY,name TEXT);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('owner','Owner','active'),('alice','Alice','active'),('bob','Bob','active')");
  const audits: { actor: string; action: string; id: string }[] = [];
  const spaces = new Spaces(db, (actor, action, id) => audits.push({ actor, action, id }), enterprise);
  return { db, spaces, audits };
}

// 1. #450: English login/auth error localization
test("#450: trError translates pre-DO auth errors and gateway.ts wires reqLang + trError", () => {
  const idxSrc = serverSrc("gateway.ts");
  assert.match(idxSrc, /export function reqLang\(req: Request\): Lang/);
  assert.match(idxSrc, /req\.headers\.get\("x-ardelva-lang"\)/);
  assert.match(idxSrc, /trError\(lang,\s*"登录请求无效"\)/);
  assert.match(idxSrc, /trError\(lang,\s*auth\.error\)/);
  assert.match(idxSrc, /trError\(lang,\s*"登录账号已切换"\)/);
  assert.match(idxSrc, /trError\(lang,\s*"登录已失效，请重新登录"\)/);
  assert.match(idxSrc, /trError\(lang,\s*"缺少请求头 x-ardelva"\)/);
  assert.match(idxSrc, /trError\(lang,\s*"跨站请求被拒绝"\)/);

  assert.equal(langFromAcceptLanguage("en-US,en;q=0.9"), "en");
  assert.equal(langFromAcceptLanguage("zh-CN,zh;q=0.9,en;q=0.8"), "zh");
  assert.equal(langFromAcceptLanguage(null), null);

  const keys = [
    "未授权：令牌无效",
    "未登录",
    "登录请求无效",
    "登录账号已切换",
    "跨站请求被拒绝",
    "缺少请求头 x-ardelva",
    "团队通信未启用",
    "组织不存在或无权访问",
    "请使用本机个人知识库",
    "空间名称已存在",
    "每次回复最多工具轮数至少为 1",
  ];
  for (const k of keys) {
    const translated = trError("en", k);
    assert.notEqual(translated, k, `expected English translation for "${k}"`);
    assert.ok(!/\p{Script=Han}/u.test(translated), `translation for "${k}" should not contain Han chars: ${translated}`);
  }
  const llmTranslated = trError("en", "模型请求失败（HTTP 400：bad request），请检查模型配置或稍后重试");
  assert.ok(llmTranslated.includes("Model request failed") && llmTranslated.includes("HTTP 400"));

  // Also verify agent.ts catches AssistError & LLMError in /light-apps/* and wires localTableTools()
  const agentSrc = serverSrc("agent.ts");
  assert.match(agentSrc, /this\.localLibrary \? \(run\.localLibraryId \? localTableTools\(\) : \[\]\) : this\.getTables\.tools\(\)/);
  assert.match(agentSrc, /if \(error instanceof AssistError\)/);
  assert.match(agentSrc, /if \(error instanceof LLMError\)/);
});

// 2. #451: /spaces/names and /spaces/templates work when ORG_SINGLE !== "on" (enterprise = false)
test("#451: GET /spaces/names and /spaces/templates work when enterprise=false", () => {
  const { spaces } = makeSpaces(false);
  const { id } = spaces.run("owner", "POST", ["spaces"], { name: "产品研发", all: true }) as { id: string };
  spaces.run("owner", "POST", ["spaces", id, "create"], { kind: "note", title: "路线图", text: "Q1" });
  spaces.run("owner", "POST", ["spaces", id, "create"], { kind: "note", title: "模板/周报", text: "# 周报" });

  const names = spaces.run("alice", "GET", ["spaces", "names"], {}) as Array<{ title: string; room: string }>;
  assert.equal(names.length, 2);
  assert.ok(names.some((n) => n.title === "路线图" && n.room === "产品研发"));

  const templates = spaces.run("alice", "GET", ["spaces", "templates"], {}) as Array<{ title: string }>;
  assert.equal(templates.length, 1);
  assert.equal(templates[0].title, "模板/周报");
});

// 3. #366: Team space rename
test("#366: POST /spaces/:id/rename renames space with version check, duplicate check, and distinct audit action", () => {
  const { spaces, audits } = makeSpaces(true);
  spaces.ensureCommon("owner");
  const listBefore = spaces.run("owner", "GET", ["spaces"], {}) as { spaces: Array<{ id: string; category: string; version: number }> };
  const common = listBefore.spaces.find((s) => s.category === "common")!;

  const { id: s1 } = spaces.run("owner", "POST", ["spaces"], { name: "销售部" }) as { id: string };
  const { id: s2 } = spaces.run("owner", "POST", ["spaces"], { name: "市场部" }) as { id: string };
  spaces.run("owner", "POST", ["spaces", s1, "access"], { version: 1, subject: "u:alice", role: "editor" });

  // Non-owner / non-manager cannot rename
  assert.throws(() => spaces.run("alice", "POST", ["spaces", s1, "rename"], { name: "新名字", version: 2 }), { status: 403 });
  // Common space cannot be renamed
  assert.throws(() => spaces.run("owner", "POST", ["spaces", common.id, "rename"], { name: "改名全员", version: common.version }, false, false, true), { status: 403 });
  // Stale version rejected with 409
  assert.throws(() => spaces.run("owner", "POST", ["spaces", s1, "rename"], { name: "大客户部", version: 1 }), { status: 409 });
  // Empty name rejected with 400
  assert.throws(() => spaces.run("owner", "POST", ["spaces", s1, "rename"], { name: "   ", version: 2 }), { status: 400 });
  // Duplicate active space name rejected with 409
  assert.throws(() => spaces.run("owner", "POST", ["spaces", s1, "rename"], { name: "市场部", version: 2 }), { status: 409 });

  // Valid rename succeeds, increments version, logs space.rename_space (not space.rename)
  const renamed = spaces.run("owner", "POST", ["spaces", s1, "rename"], { name: "  大客户销售部  ", version: 2 }) as { ok: boolean; id: string; name: string; version: number; category: string };
  assert.equal(renamed.ok, true);
  assert.equal(renamed.id, s1);
  assert.equal(renamed.name, "大客户销售部");
  assert.equal(renamed.version, 3);
  assert.equal(renamed.category, "department");
  assert.ok(audits.some((a) => a.action === "space.rename_space" && a.id === s1));
  assert.ok(!audits.some((a) => a.action === "space.rename" && a.id === s1));

  // Document rename (POST /spaces/:space/rename/:id) still works cleanly and uses space.rename
  const { id: docId } = spaces.run("owner", "POST", ["spaces", s1, "create"], { kind: "note", title: "旧文档", text: "正文" }) as { id: string };
  const docRenamed = spaces.run("owner", "POST", ["spaces", s1, "rename", docId], { rev: 1, title: "新文档" }) as { ok: boolean; rev: number };
  assert.equal(docRenamed.ok, true);
  assert.equal(docRenamed.rev, 2);
  assert.ok(audits.some((a) => a.action === "space.rename" && a.id === docId));

  // Keep s2 referenced so lint doesn't complain
  assert.ok(s2);
});

// 4. #566: Discoverable spaces
test("#566: GET /spaces/discover returns non-archived, non-common spaces not readable by actor", () => {
  const { spaces } = makeSpaces(true);
  spaces.ensureCommon("owner");
  const { id: openSpace } = spaces.run("owner", "POST", ["spaces"], { name: "公开部门", all: true }) as { id: string };
  const { id: secretSpace } = spaces.run("owner", "POST", ["spaces"], { name: "财务部" }) as { id: string };
  const { id: archivedSpace } = spaces.run("owner", "POST", ["spaces"], { name: "旧项目" }) as { id: string };
  spaces.run("owner", "POST", ["spaces", archivedSpace, "archive"], { version: 1 });

  // Alice can read common + openSpace, cannot read secretSpace or archivedSpace
  const disc1 = spaces.run("alice", "GET", ["spaces", "discover"], {}) as { spaces: Array<{ id: string; name: string; category: string }>; requests: string[] };
  assert.deepEqual(disc1.spaces, [{ id: secretSpace, name: "财务部", category: "department" }]);
  assert.deepEqual(disc1.requests, []);

  // Alice requests access to secretSpace -> shows up in requests
  spaces.run("alice", "POST", ["spaces", secretSpace, "request"], {});
  const disc2 = spaces.run("alice", "GET", ["spaces", "discover"], {}) as { spaces: Array<{ id: string }>; requests: string[] };
  assert.deepEqual(disc2.requests, [secretSpace]);
  assert.ok(!disc2.spaces.some((s) => s.id === openSpace || s.id === archivedSpace));

  // Enterprise org admin already has read access to all spaces -> discover is empty
  const discAdmin = spaces.run("owner", "GET", ["spaces", "discover"], {}, false, false, true) as { spaces: unknown[] };
  assert.deepEqual(discAdmin.spaces, []);
});

// 5. #448: Table row suggestions deduplicate existing rows by title column
test("#448: suggestRows converts add to update when a unique existing row matches title column", () => {
  const { svc } = makeTables();
  const t = svc.createTable({
    name: "客户",
    columns: [
      { name: "名称", type: "text" },
      { name: "状态", type: "text" },
      { name: "金额", type: "number" },
    ],
  });
  const [r1] = svc.insertRows(t.id, [{ 名称: "星辰科技", 状态: "跟进中", 金额: 100 }]);

  // 1) Unique title match with changed field -> converted to update, unchanged title stripped
  const res1 = svc.suggestRows(
    [{ table: t.id, action: "add", values: { 名称: "星辰科技", 状态: "跟进中", 金额: 200 }, reason: "更新报价" }],
    { source: "对话", conv: "c1" },
  );
  assert.equal(res1.queued.length, 1);
  const sugs1 = svc.suggestions(t.id);
  assert.equal(sugs1.length, 1);
  assert.equal(sugs1[0].action, "update");
  assert.equal(sugs1[0].rowId, r1.id);
  assert.deepEqual(sugs1[0].fields.map((f) => f.name), ["金额"]);

  // 2) Unique title match with zero changed fields -> skipped completely
  const res2 = svc.suggestRows(
    [{ table: t.id, action: "add", values: { 名称: "  星辰科技  ", 状态: "跟进中", 金额: 100 }, reason: "重复" }],
    { source: "对话", conv: "c1" },
  );
  assert.equal(res2.queued.length, 0);
  assert.equal(svc.suggestions(t.id).length, 1);

  // 3) Multiple existing rows sharing the same title -> stays action: "add"
  svc.insertRows(t.id, [{ 名称: "重名客户", 状态: "A", 金额: 1 }, { 名称: "重名客户", 状态: "B", 金额: 2 }]);
  const res3 = svc.suggestRows(
    [{ table: t.id, action: "add", values: { 名称: "重名客户", 状态: "C", 金额: 3 }, reason: "新门店" }],
    { source: "对话", conv: "c2" },
  );
  assert.equal(res3.queued.length, 1);
  const added = svc.suggestions(t.id).find((s) => s.reason === "新门店")!;
  assert.equal(added.action, "add");
  assert.equal(added.rowId, null);
});

// 6. #575 & #577-4: query() tableRows, view() spec.query.search, and purgeTable() / DELETE ?permanent=1
test("#575 & #577-4: query() includes tableRows, view() supports query.search, and DELETE ?permanent=1 purges trashed table", async () => {
  const { svc } = makeTables();
  const t = svc.createTable({
    name: "订单",
    columns: [
      { name: "客户", type: "text" },
      { name: "地区", type: "select", choices: [{ name: "华东", color: "blue" }, { name: "华北", color: "green" }] },
      { name: "金额", type: "number" },
    ],
  });
  const colRegion = t.columns[1].id;
  const colAmount = t.columns[2].id;
  svc.insertRows(t.id, [
    { 客户: "Alpha Corp", 地区: "华东", 金额: 100 },
    { 客户: "Beta Ltd", 地区: "华东", 金额: 250 },
    { 客户: "Alpha North", 地区: "华北", 金额: 400 },
  ]);

  // query() fast path, pushdown/filtered path, and zero-match search path all return tableRows = 3
  const qAll = svc.query(t.id, {});
  assert.equal(qAll.total, 3);
  assert.equal(qAll.tableRows, 3);

  const qMiss = svc.query(t.id, { search: "不存在的关键词" });
  assert.equal(qMiss.total, 0);
  assert.equal(qMiss.tableRows, 3);

  const qFiltered = svc.query(t.id, { filters: [{ column: colRegion, op: "eq", value: "华北" }] });
  assert.equal(qFiltered.total, 1);
  assert.equal(qFiltered.tableRows, 3);

  // view() with spec.query.search works for rows and aggregate chart
  const rowsView = svc.view({
    version: 1,
    source: { kind: "table", tableId: t.id },
    query: { kind: "rows", search: "Alpha" },
    presentation: { kind: "table" },
  });
  assert.equal(rowsView.data.kind, "rows");
  if (rowsView.data.kind === "rows") assert.equal(rowsView.data.total, 2);

  const chartView = svc.view({
    version: 1,
    source: { kind: "table", tableId: t.id },
    query: {
      kind: "aggregate",
      search: "Alpha",
      groupBy: [{ columnId: colRegion }],
      metrics: [{ id: "sum", fn: "sum", columnId: colAmount }],
    },
    presentation: { kind: "chart", chartType: "bar" },
  });
  assert.equal(chartView.data.kind, "aggregate");
  if (chartView.data.kind === "aggregate") {
    assert.equal(chartView.data.chart.rows, 2);
    assert.deepEqual(chartView.data.chart.labels, ["华北", "华东"]);
    assert.deepEqual(chartView.data.chart.series[0].values, [400, 100]);
  }

  // Invalid search type throws ViewError
  assert.throws(() => svc.view({
    version: 1,
    source: { kind: "table", tableId: t.id },
    query: { kind: "rows", search: 123 },
    presentation: { kind: "table" },
  }), (e: unknown) => e instanceof ViewError && e.path === "query.search");

  // Permanent delete rejected while table is still active
  assert.throws(() => svc.purgeTable(t.id), /回收站里没有这张表/);
  const respActive = await svc.handleHTTP(
    new Request(`https://example.test/api/tables/${t.id}?permanent=1`, { method: "DELETE" }),
    ["tables", t.id],
    new URL(`https://example.test/api/tables/${t.id}?permanent=1`),
  );
  assert.equal(respActive.status, 404);

  // Soft delete -> moves to trash; then DELETE ?permanent=1 purges completely
  svc.deleteTable(t.id);
  assert.equal(svc.trash().length, 1);
  const seqBefore = svc.seq();
  const respPurge = await svc.handleHTTP(
    new Request(`https://example.test/api/tables/${t.id}?permanent=1`, { method: "DELETE" }),
    ["tables", t.id],
    new URL(`https://example.test/api/tables/${t.id}?permanent=1`),
  );
  assert.equal(respPurge.status, 200);
  assert.deepEqual(await respPurge.json(), { ok: true });
  assert.equal(svc.trash().length, 0);
  assert.ok(svc.seq() > seqBefore);
});

// 7. #476: LightApps.save() validates columns even when bindings[0].fields is omitted
test("#476: LightApps.save() rejects incompatible tables for quote and leads even when fields is omitted", () => {
  const { svc, sql } = makeTables();
  const apps = new LightApps({
    sql,
    tables: () => svc,
    messages: () => [],
    complete: async () => "{}",
  });

  const incompatible = svc.createTable({ name: "空表", columns: [{ name: "备注", type: "text" }] });
  const quoteDef = {
    name: "报价单",
    scenario: "quote" as const,
    output: "pdf" as const,
    inputs: [{ label: "客户信息", kind: "multiline" as const, value: "" }],
    instructions: "按目录价生成报价单",
  };
  const leadsDef = {
    name: "销售拓客",
    scenario: "leads" as const,
    output: "drafts" as const,
    inputs: [
      { label: "目标市场", kind: "text" as const, value: "" },
      { label: "客户类型", kind: "text" as const, value: "" },
      { label: "邮件语言", kind: "text" as const, value: "" },
      { label: "产品介绍", kind: "multiline" as const, value: "" },
    ],
    instructions: "筛选经销商",
  };

  assert.throws(
    () => apps.save({ definition: quoteDef, bindings: [{ id: incompatible.id, name: incompatible.name, seq: svc.seq(), rows: [] }] }),
    (e: unknown) => e instanceof AppError && /目录价/.test(e.message),
  );
  assert.throws(
    () => apps.save({ definition: leadsDef, bindings: [{ id: incompatible.id, name: incompatible.name, seq: svc.seq(), rows: [] }] }),
    (e: unknown) => e instanceof AppError && /来源链接/.test(e.message),
  );

  // Compatible auto-matched tables succeed without explicit fields
  const products = svc.createTable({ name: "产品", columns: [{ name: "产品名称", type: "text" }, { name: "目录价", type: "number" }] });
  const savedQuote = apps.save({ definition: quoteDef, bindings: [{ id: products.id, name: products.name, seq: svc.seq(), rows: [] }] });
  assert.equal(savedQuote.version, 1);

  const customers = svc.createTable({ name: "客户", columns: [{ name: "客户名称", type: "text" }, { name: "来源链接", type: "text" }] });
  const savedLeads = apps.save({ definition: leadsDef, bindings: [{ id: customers.id, name: customers.name, seq: svc.seq(), rows: [] }] });
  assert.equal(savedLeads.version, 1);
});

// 8. #539: OpenAI broadened response_format 400/422 fallback & stream-required retry
test("#539: OpenAIClient retries without response_format on opaque 400/422 and retries with stream when required", async () => {
  resetLearnedResponseFormatForTest();
  const origFetch = globalThis.fetch;
  try {
    // 1) Opaque 400 when response_format is sent -> retries once without response_format
    const seenBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_u: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      seenBodies.push(body);
      if (body.response_format) {
        return new Response(JSON.stringify({ error: { message: "Bad request" } }), { status: 400 });
      }
      return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: '{"name":"ok"}' } }] }), { status: 200 });
    }) as typeof fetch;

    const provider: Provider = {
      id: "p-opaque", name: "Opaque", format: "openai", baseURL: "https://opaque.example/v1",
      model: "m1", maxTokens: 512, effort: "", stream: false,
    };
    const r1 = await new OpenAIClient(provider, "sk-test").complete({
      system: "s", messages: [newMessage("user", { text: "go" })], tools: [], noStream: true,
      responseFormat: { type: "json_object" },
    });
    assert.equal(r1.text, '{"name":"ok"}');
    assert.equal(seenBodies.length, 2);
    assert.deepEqual(seenBodies[0].response_format, { type: "json_object" });
    assert.equal(seenBodies[1].response_format, undefined);

    // 2) Non-streaming 400 mentioning streaming required -> retries with stream: true and parses SSE
    const streamBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_u: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      streamBodies.push(body);
      if (!body.stream) {
        return new Response(JSON.stringify({ error: { message: "Stream must be set to true for this model" } }), { status: 400 });
      }
      const sse = [
        'data: {"choices":[{"delta":{"content":"{\\"ok\\":true}"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n",
      ].join("");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const r2 = await new OpenAIClient({ ...provider, stream: true }, "sk-test").complete({
      system: "s", messages: [newMessage("user", { text: "go" })], tools: [], noStream: true,
    });
    assert.equal(r2.text, '{"ok":true}');
    assert.equal(streamBodies.length, 2);
    assert.equal(streamBodies[0].stream, undefined);
    assert.equal(streamBodies[1].stream, true);
  } finally {
    globalThis.fetch = origFetch;
    resetLearnedResponseFormatForTest();
  }
});

// 9. #541: localTableTools exposes read-only client table_list & table_query matching server schemas
test("#541: localTableTools exposes read-only client table_list and table_query with identical schemas", () => {
  const { svc } = makeTables();
  const serverTools = svc.tools();
  const local = localTableTools();
  assert.deepEqual(local.map((t) => t.name), ["table_list", "table_query"]);
  for (const lt of local) {
    assert.equal(lt.where, "client");
    assert.equal(lt.sideEffect, false);
    const st = serverTools.find((x) => x.name === lt.name)!;
    assert.ok(st);
    assert.deepEqual(lt.schema, st.schema);
  }
});

// 10. #576-4: configsync validates maxSteps >= 1
test("#576-4: applyOps rejects maxSteps < 1 or non-finite and accepts valid values", () => {
  const base = emptyConfig();
  for (const badVal of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "5" as unknown as number]) {
    const r = applyOps(base, [{ op: "settings", patch: { maxSteps: badVal } }]);
    assert.equal(r.errors.length, 1, `expected error for maxSteps=${String(badVal)}`);
    assert.match(r.errors[0], /每次回复最多工具轮数至少为 1/);
  }
  const ok1 = applyOps(base, [{ op: "settings", patch: { maxSteps: 1 } }]);
  assert.deepEqual(ok1.errors, []);
  assert.equal(ok1.config.settings.maxSteps, 1);

  const okFloat = applyOps(base, [{ op: "settings", patch: { maxSteps: 12.9 } }]);
  assert.deepEqual(okFloat.errors, []);
  assert.equal(okFloat.config.settings.maxSteps, 12);
});

import { patchGridRows } from "../web/ui/tableViewHelpers";
test("#373: a remote edit on a 2400-row grid uses one changed row and preserves order", async () => {
  const {svc}=makeTables();
  const t=svc.createTable({name:"表",columns:[{name:"名称",type:"text"}]});
  for(let i=0;i<6;i++) svc.insertRows(t.id, Array.from({length:400},(_,j)=>({名称:String(i*400+j)})));
  const loaded=[0,1000,2000].flatMap(offset=>svc.query(t.id,{offset,limit:1000}).rows);
  const url=new URL("https://server/tables/"+t.id+"/query");
  const query=async (since:number, extra={})=>{
    const result=await svc.handleHTTP(new Request(url,{method:"POST",body:JSON.stringify({since,limit:300,...extra})}),
      ["tables",t.id,"query"],url);
    return result.json<any>();
  };
  const before=svc.seq();
  svc.updateRow(t.id,loaded[0].id,{名称:"远端"});
  const delta=await query(before);
  assert.deepEqual(delta.positions,[0]);
  assert.equal(delta.rows.length,1);
  const next=patchGridRows(loaded,2400,delta)!;
  assert.equal(next[0].values[t.columns[0].id],"远端");
  assert.equal(next[2399],loaded[2399]);
  assert.equal((await query(before,{search:"远端"})).positions,undefined);
  assert.equal((await query(before,{sorts:[{column:t.columns[0].id,desc:true}]})).positions,undefined);
  svc.updateRow(t.id,loaded[2388].id,{名称:"末页"});
  assert.deepEqual((await query(delta.seq)).positions,[2388]);
  svc.moveRows(t.id,[loaded[0].id],null);
  const moved=await query(delta.seq);
  assert.equal(patchGridRows(next,2400,moved),null);
  svc.deleteRows(t.id,[loaded[1].id]);
  assert.equal((await query(moved.seq)).positions,undefined);
});
