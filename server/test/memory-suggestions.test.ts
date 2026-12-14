// 页面修改建议按页面显示（GET /api/memory/suggestions、/suggestions/:noteId，note_suggestions_changed），
// 以及手机本机模式排队上传的页面修改建议（POST /api/memory/ops 的 op = "page"）。
// 运行：npx tsx --test test/memory-suggestions.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { TablesService } from "../src/tables";
import { MemoryService, notesBridge, type ClientOpResult, type NoteSuggestions, type SuggestionSummary } from "../src/memory";
import { deriveSystem, extractSystem } from "../src/memory/prompts";
import { NotesService } from "../src/notes/index";
import { emptyConfig, type ChatMessage, type UserConfig } from "../src/types";
import { fakeSql } from "./memory-helpers";

function fakeBucket(): R2Bucket {
  const m = new Map<string, Uint8Array>();
  return {
    put: async (k: string, data: Uint8Array) => { m.set(k, data); },
    get: async (k: string) => { const v = m.get(k); return v ? { arrayBuffer: async () => v.slice().buffer, text: async () => new TextDecoder().decode(v) } : null; },
    delete: async (k: string | string[]) => { for (const x of Array.isArray(k) ? k : [k]) m.delete(x); },
  } as unknown as R2Bucket;
}

const fakeDerive = (user: string) => {
  const body = user.slice(user.indexOf("## 这一节的原文\n") + "## 这一节的原文\n".length);
  return JSON.stringify({ items: body.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2).replace(/（[^）]*）$/, "").trim()) });
};

function harness(opts: { config?: (c: UserConfig) => void } = {}) {
  const sql = fakeSql();
  const config = emptyConfig();
  // 这些测试大多在测「先确认」的流程：默认关掉直接写（产品默认是直接写，见下面专门的测试）
  config.settings.memoryPageEditsDirect = false;
  opts.config?.(config);
  const events: { noteIds: string[]; summary: SuggestionSummary }[] = [];
  const chat: string[] = [];
  const h = {
    svc: null as unknown as MemoryService, notes: null as unknown as NotesService, events, chat,
    extract: '{"operations":[]}',
    tables: null as TablesService | null, inputs: [] as string[],
  };
  h.notes = new NotesService({
    sql, bucket: fakeBucket(), blobPrefix: () => "u/U/notes/", changed: () => {},
    index: async () => {}, unindex: (id) => h.svc.deleteNote(id),
    saved: (id, path, content) => { void h.svc.sourceChanged(id, content, path); },
    read: (id) => h.svc.noteRead(id),
    timeZone: () => "Asia/Shanghai", conversation: () => null, settings: undefined,
  });
  h.notes.init();
  const bridge = notesBridge(h.notes, () => "Asia/Shanghai");
  h.svc = new MemoryService({
    sql, config: () => config, secret: async () => "",
    complete: async (system, user) => (system === deriveSystem ? fakeDerive(user) : system === extractSystem ? (h.inputs.push(user), h.extract) : '{"operations":[]}'),
    readText: async () => null, note: (_c, text) => { chat.push(text); }, changed: () => {}, timeZone: () => "Asia/Shanghai",
    notes: () => bridge, wakeAt: () => {}, tables: () => h.tables,
    suggestionsChanged: (noteIds, summary) => { events.push({ noteIds, summary }); },
  });
  h.svc.init();
  h.svc.deriveDelayMs = 0;
  return h;
}

const ORG = "---\ntype: 组织\n---\n\n# 华东机械\n\n## 基本情况\n\n- 华东机械在苏州\n\n## 联系人\n\n- 王总负责采购\n";
/// 等保存回调里的作废检查（异步算哈希）做完
const settle = (h: { svc: { settled(): Promise<void> } }) => h.svc.settled();
let t0 = Date.now() - 100000;
const msg = (role: "user" | "assistant", text: string): ChatMessage => ({
  id: crypto.randomUUID().toUpperCase(), role, text, toolCalls: [], isError: false, isNote: false, createdAt: (t0 += 1000),
});

async function http<T>(h: ReturnType<typeof harness>, method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
  const r = await h.svc.handleHTTP(new Request("http://x/api/memory" + path, { method, body: body === undefined ? undefined : JSON.stringify(body) }), path.split("?")[0]);
  return { status: r.status, data: await r.json() as T };
}

async function save(h: ReturnType<typeof harness>, path: string, content: string, id?: string) {
  const cur = id ? h.notes.find({ id }) : h.notes.find({ path });
  const r = await h.notes.saveMd({ id: cur?.id, path, baseRev: cur?.rev ?? 0, content }, "Mac");
  await settle(h);
  return r.note;
}

test("页面上的建议：按笔记 id 索引，改名后仍然对得上；预览按当前内容现算；小节不在了带标记；不在对话里提示", async () => {
  const h = harness();
  const note = await save(h, "客户/华东机械.md", ORG);
  h.extract = JSON.stringify({
    operations: [],
    pages: [
      { page: "客户/华东机械.md", anchor: "联系人", action: "append", text: "- 李经理负责售后" },
      { page: "华东机械", anchor: "不存在的小节", action: "append", text: "- 有两个厂" },
      { page: "韩梅梅", anchor: "基本情况", action: "append", text: "- 售后经理", newPage: { type: "人", title: "韩梅梅" } },
    ],
  });
  await h.svc.afterTurn("CONV", [msg("user", "华东机械的售后现在是李经理"), msg("assistant", "好的")], "售后", { untrusted: true });
  assert.deepEqual(h.chat, [], "页面修改建议（包括读过外部内容的一轮）不在对话里提示");
  const ev = h.events.at(-1)!;
  assert.deepEqual(ev.noteIds, [note.id]);
  assert.deepEqual(ev.summary.counts, { [note.id]: 2 });
  assert.equal(ev.summary.newPages.length, 1);
  assert.equal(ev.summary.newPages[0].page!.newPage!.title, "韩梅梅");
  assert.equal(ev.summary.newPages[0].preview!.newPage, true);

  let s = (await http<NoteSuggestions>(h, "GET", `/suggestions/${note.id}`)).data;
  assert.equal(s.path, "客户/华东机械.md");
  assert.equal(s.suggestions.length, 2);
  assert.equal(s.suggestions[0].noteId, note.id);
  assert.equal(s.suggestions[0].preview!.anchorMissing, false);
  assert.equal(s.suggestions[0].preview!.rev, note.rev);
  assert.equal(s.suggestions[1].preview!.anchorMissing, true);
  assert.equal(s.suggestions[1].preview!.before, "");

  // 页面改名、内容改了：仍然找得到，预览按新内容
  h.events.length = 0;
  await h.notes.move({ id: note.id }, "客户/华东机械有限公司.md", "Mac");
  const moved = await save(h, "客户/华东机械有限公司.md", ORG.replace("- 王总负责采购", "- 王总负责采购\n- 孙工负责技术"), note.id);
  assert.ok(h.events.some((e) => e.noteIds.includes(note.id)), "页面保存时通知打开着它的客户端");
  s = (await http<NoteSuggestions>(h, "GET", `/suggestions/${note.id}`)).data;
  assert.equal(s.path, "客户/华东机械有限公司.md");
  assert.equal(s.suggestions.length, 2);
  assert.match(s.suggestions[0].preview!.before, /孙工负责技术$/);
  assert.equal(s.suggestions[0].preview!.rev, moved.rev);
  const sum = (await http<SuggestionSummary>(h, "GET", "/suggestions")).data;
  assert.deepEqual(sum.counts, { [note.id]: 2 });

  // 接受：写进改名后的页面
  assert.equal(await h.svc.approve(s.suggestions[0].id), true);
  assert.match(h.notes.find({ id: note.id })!.content!, /- 孙工负责技术\n\n- 李经理负责售后（/);
  assert.deepEqual(h.events.at(-1)!.summary.counts, { [note.id]: 1 });
  // 忽略
  assert.equal(h.svc.reject(s.suggestions[1].id), true);
  assert.deepEqual(h.events.at(-1)!.summary.counts, {});
  assert.deepEqual(h.events.at(-1)!.noteIds, [note.id]);
  assert.equal((await http<NoteSuggestions>(h, "GET", `/suggestions/${note.id}`)).data.suggestions.length, 0);

  // 要新建的页面：用户自己建了同名页面后，建议就挂到这一页上
  const p = await save(h, "人/韩梅梅.md", "---\ntype: 人\n---\n\n# 韩梅梅\n");
  const sum2 = h.svc.suggestionSummary();
  assert.deepEqual(sum2.counts, { [p.id]: 1 });
  assert.equal(sum2.newPages.length, 0);
  assert.equal(h.svc.noteSuggestions(p.id).suggestions[0].preview!.anchorMissing, true);
});

test("修改建议的目标页面：重新解析笔记 id", async () => {
  const h = harness();
  const a = await save(h, "客户/华东机械.md", ORG);
  const b = await save(h, "客户/华南电子.md", ORG.replace("华东机械", "华南电子"));
  h.extract = JSON.stringify({ operations: [], pages: [{ page: "华东机械", anchor: "联系人", action: "append", text: "- 李经理" }] });
  await h.svc.afterTurn("C", [msg("user", "华东机械的售后是李经理"), msg("assistant", "好")], "x");
  const id = h.svc.noteSuggestions(a.id).suggestions[0].id;
  const r = await http<{ noteId: string }>(h, "PATCH", `/pending/${id}`, { page: "客户/华南电子.md" });
  assert.equal(r.data.noteId, b.id);
  assert.deepEqual(h.events.at(-1)!.noteIds.sort(), [a.id, b.id].sort());
  assert.equal(h.svc.noteSuggestions(a.id).suggestions.length, 0);
  assert.equal(h.svc.noteSuggestions(b.id).suggestions.length, 1);
});

test("手机排队的页面修改建议（op = page）：进待确认，按 clientOpId 去重；直接写的设置（读过外部内容的需确认）", async () => {
  const h = harness();
  const note = await save(h, "客户/华东机械.md", ORG);
  const op = { clientOpId: "P1", op: "page", page: "华东机械", anchor: "联系人", action: "append", text: "- 李经理负责售后", from: "本机对话", ts: Date.now() };
  const r1 = await http<{ results: ClientOpResult[] }>(h, "POST", "/ops", { ops: [op] });
  assert.equal(r1.data.results[0].status, "pending");
  const again = await http<{ results: ClientOpResult[] }>(h, "POST", "/ops", { ops: [op] });
  assert.deepEqual(again.data.results, r1.data.results);
  const s = h.svc.noteSuggestions(note.id);
  assert.equal(s.suggestions.length, 1);
  assert.equal(s.suggestions[0].id, r1.data.results[0].id);
  assert.equal(s.suggestions[0].page!.from, "本机对话");
  assert.equal(s.suggestions[0].convID, null);
  assert.match(s.suggestions[0].preview!.after, /- 李经理负责售后（\d{4}-\d\d-\d\d，来自对话「本机对话」）$/);
  assert.deepEqual(h.events.at(-1)!.noteIds, [note.id]);
  // 新建页面的建议、不合法的
  const r2 = await http<{ results: ClientOpResult[] }>(h, "POST", "/ops", { ops: [
    { clientOpId: "P2", op: "page", page: "", anchor: "基本情况", text: "- 售后经理", newPage: { type: "人", title: "韩梅梅" } },
    { clientOpId: "P3", op: "page", page: "华东机械", text: "" },
  ] });
  assert.deepEqual(r2.data.results.map((r) => r.status), ["pending", "rejected"]);
  assert.equal(h.svc.suggestionSummary().newPages[0].page!.page, "韩梅梅");
  assert.equal(h.svc.snapshot().pending.length, 2);

  // 直接写
  const d = harness({ config: (c) => { c.settings.memoryPageEditsDirect = true; } });
  const n2 = await save(d, "客户/华东机械.md", ORG);
  const r3 = await http<{ results: ClientOpResult[] }>(d, "POST", "/ops", { ops: [
    { ...op, clientOpId: "D1" },
    { ...op, clientOpId: "D2", text: "- 赵工负责技术", untrusted: true },
    { ...op, clientOpId: "D3", page: "不存在", text: "- 什么" },
  ] });
  assert.deepEqual(r3.data.results.map((r) => r.status), ["applied", "pending", "pending"]);
  assert.equal(r3.data.results[0].id, n2.id);
  assert.match(d.notes.find({ id: n2.id })!.content!, /- 李经理负责售后（/);
  assert.doesNotMatch(d.notes.find({ id: n2.id })!.content!, /赵工/);
  assert.equal(d.svc.noteSuggestions(n2.id).suggestions.length, 1);
});

test("对话里该记进表格的事：默认直接写进表格（修改记录里能恢复）；读过外部内容先确认；关掉直接写时留作建议；助理这一轮自己写过表格就不提", async () => {
  const mk = (direct: boolean | null) => {
    const h = harness({ config: (c) => { c.settings.notifyMemoryInChat = true; c.settings.memoryPageEditsDirect = direct; } });
    const tables = new TablesService({ sql: fakeSql(), changed: () => {}, timeZone: () => "Asia/Shanghai", note: () => null, findNote: () => null, searchNotes: () => [] });
    tables.init();
    const t = tables.createTable({ name: "开销", columns: [{ name: "事项", type: "text" }, { name: "金额", type: "number" }] });
    h.tables = tables;
    h.extract = JSON.stringify({ operations: [], rows: [{ table: "开销", action: "add", values: { 事项: "请客户吃饭", 金额: 320 }, reason: "用户说了一笔开销" }, { table: "开销", values: "不是对象" }] });
    return { h, tables, t };
  };
  const turn = [msg("user", "中午请客户吃饭花了 320"), msg("assistant", "记下了")];

  // 没设置过（默认）：直接写，对话里提示一句，修改记录里是助理写的、可以恢复
  const a = mk(null);
  await a.h.svc.afterTurn("CONV", turn, "午饭");
  assert.match(a.h.inputs.at(-1)!, /## 用户的表格\n- 表格「开销」/);
  assert.equal(a.tables.query(a.t.id, {}).total, 1);
  assert.equal(a.tables.suggestions(a.t.id).length, 0);
  assert.ok(a.h.chat.some((c) => c.includes("已记进表格「开销」")), JSON.stringify(a.h.chat));
  const log = a.tables.history(a.t.id).entries[0];
  assert.deepEqual([log.action, log.actor], ["add", "assistant"]);
  a.tables.restoreLog(a.t.id, log.n);
  assert.equal(a.tables.query(a.t.id, {}).total, 0);

  // 这一轮读过外部内容：先确认
  const b = mk(null);
  await b.h.svc.afterTurn("CONV", turn, "午饭", { untrusted: true });
  assert.equal(b.tables.query(b.t.id, {}).total, 0);
  assert.equal(b.tables.suggestions(b.t.id).length, 1);

  // 关掉直接写：留作建议，等用户在表格上确认
  const { h, tables, t } = mk(false);
  await h.svc.afterTurn("CONV", turn, "午饭");
  assert.equal(tables.query(t.id, {}).total, 0, "不直接写进表格");
  const list = tables.suggestions(t.id);
  assert.equal(list.length, 1);
  assert.equal(list[0].source, "午饭");
  assert.deepEqual(list[0].fields.map((f) => [f.name, f.value]), [["事项", "请客户吃饭"], ["金额", "320"]]);
  assert.ok(h.chat.some((c) => c.includes("表格「开销」有新的记录建议")));

  // 助理这一轮已经用工具写过表格：不给表格概况，模型说了也不收
  h.extract = JSON.stringify({ operations: [], rows: [{ table: "开销", action: "add", values: { 事项: "打车", 金额: 45 } }] });
  const reply = msg("assistant", "已经记进开销表");
  reply.toolCalls = [{ id: "T1", name: "table_insert", arguments: "{}", result: "ok" }] as ChatMessage["toolCalls"];
  await h.svc.afterTurn("CONV", [msg("user", "打车 45，帮我记到开销表"), reply], "打车");
  assert.doesNotMatch(h.inputs.at(-1)!, /## 用户的表格/);
  assert.equal(tables.suggestions(t.id).length, 1);
});

test("页面修改：没设置过时默认直接写进页面", async () => {
  const h = harness({ config: (c) => { c.settings.memoryPageEditsDirect = null; } });
  await save(h, "客户/华东机械.md", ORG);
  h.extract = JSON.stringify({ operations: [], pages: [{ page: "客户/华东机械.md", anchor: "联系人", action: "append", text: "- 李经理负责售后" }] });
  await h.svc.afterTurn("CONV", [msg("user", "华东机械的售后现在是李经理"), msg("assistant", "好的")], "售后");
  await settle(h);
  assert.match(h.notes.find({ path: "客户/华东机械.md" })!.content ?? "", /李经理负责售后/);
});

test("普通提取的页面建议不能携带迁移删除指令，直写和确认后都保留个人记忆", async () => {
  for (const direct of [true, false]) {
    const h = harness({ config: c => { c.settings.memoryPageEditsDirect = direct; } });
    const note = await save(h, "客户/华东机械.md", ORG);
    const personal = (await h.svc.add("用户偏好邮件", "偏好", true))!;
    h.extract = JSON.stringify({
      operations: [],
      pages: [{ page: note.path, anchor: "联系人", text: "- 李经理负责售后", ids: [personal.id] }],
    });
    await h.svc.afterTurn("C", [msg("user", "华东机械的李经理负责售后")]);
    if (!direct) {
      const [pending] = h.svc.pending();
      assert.equal(pending.page?.sourceIds, undefined);
      assert.equal(await h.svc.approve(pending.id), true);
    }
    assert.match(h.notes.find({ id: note.id })!.content, /李经理负责售后/);
    assert.equal(h.svc.getMemory(personal.id)?.content, personal.content);
  }
});
