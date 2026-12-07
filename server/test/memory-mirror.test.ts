// 手机镜像（GET /api/memory/mirror）和手机排队的修改（POST /api/memory/ops），以及小节哈希的对照用例。
// 小节哈希的用例在 fixtures/memory-section-hash.json，iOS 的 Ardelva/Memory/MemoryMirror.swift（SectionHash）对照同一组。
// 运行：npx tsx --test test/memory-mirror.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MemoryService, notesBridge, sectionHash, sectionText, type MemoryMirror, type ClientOpResult } from "../src/memory";
import { deriveSystem } from "../src/memory/prompts";
import { NotesService } from "../src/notes/index";
import { emptyConfig } from "../src/types";
import { fakeSql } from "./memory-helpers";

const F = JSON.parse(readFileSync(new URL("./fixtures/memory-section-hash.json", import.meta.url), "utf8")) as {
  cases: { name: string; md: string; anchor: string; text: string | null; hash: string | null }[];
};

test("小节哈希：和 iOS 共用的对照用例", async () => {
  assert.ok(F.cases.length >= 10);
  for (const c of F.cases) {
    assert.equal(sectionText(c.md, c.anchor), c.text, c.name);
    assert.equal(await sectionHash(c.md, c.anchor), c.hash, c.name);
  }
});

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
  return JSON.stringify({ items: body.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2).trim()) });
};

function harness() {
  const sql = fakeSql();
  const config = emptyConfig();
  let changed = 0;
  const h = { svc: null as unknown as MemoryService, notes: null as unknown as NotesService, changed: () => changed };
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
    complete: async (system, user) => (system === deriveSystem ? fakeDerive(user) : '{"operations":[]}'),
    readText: async () => null, note: () => {}, changed: () => { changed++; }, timeZone: () => "Asia/Shanghai",
    notes: () => bridge, wakeAt: () => {},
  });
  h.svc.init();
  h.svc.deriveDelayMs = 0;
  return h;
}

const ORG = "---\ntype: 组织\n---\n\n# 华东机械\n\n## 基本情况\n\n- 华东机械在苏州\n\n## 联系人\n\n- 王总负责采购\n";
/// 等保存回调里的作废检查（异步算哈希）做完
const settle = (h: { svc: { settled(): Promise<void> } }) => h.svc.settled();

async function http<T>(h: ReturnType<typeof harness>, method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
  const r = await h.svc.handleHTTP(new Request("http://x/api/memory" + path, { method, body: body === undefined ? undefined : JSON.stringify(body) }), path.split("?")[0]);
  return { status: r.status, data: await r.json() as T };
}

test("镜像：没有游标给全量；之后只给增量（新增、修改、删除、工作知识的过期标记）", async () => {
  const h = harness();
  const a = (await h.svc.add("用户住在杭州", "个人信息", true))!;
  const b = (await h.svc.add("用户喜欢喝茶", "偏好"))!;
  let m = (await http<MemoryMirror>(h, "GET", "/mirror")).data;
  assert.equal(m.full, true);
  assert.deepEqual(m.upserts.map((x) => x.id).sort(), [a.id, b.id].sort());
  assert.equal(m.upserts.find((x) => x.id === a.id)!.core, true);
  assert.equal(m.upserts[0].kind, "personal");
  assert.ok(!("embedding" in m.upserts[0]));
  // 没有改动：增量为空
  let d = (await http<MemoryMirror>(h, "GET", "/mirror?since=" + encodeURIComponent(m.cursor))).data;
  assert.deepEqual([d.full, d.upserts.length, d.deletes.length], [false, 0, 0]);
  assert.equal(d.cursor, m.cursor);

  await h.svc.update(a.id, "用户住在上海");
  await h.svc.delete(b.id);
  d = h.svc.mirror(m.cursor);
  assert.equal(d.full, false);
  assert.deepEqual(d.upserts.map((x) => [x.id, x.content]), [[a.id, "用户住在上海"]]);
  assert.deepEqual(d.deletes, [b.id]);

  // 工作知识：提炼出的条目带来源；改了那一节 → stale 出现在增量里；删除笔记 → 删除记录
  const saved = await h.notes.saveMd({ path: "客户/华东机械.md", baseRev: 0, content: ORG }, "Mac");
  await settle(h);
  await h.svc.deriveNote(saved.note.id, true);
  m = h.svc.mirror(d.cursor);
  const ks = m.upserts.filter((x) => x.kind === "knowledge");
  assert.equal(ks.length, 2);
  const wang = ks.find((x) => x.content === "王总负责采购")!;
  assert.deepEqual({ ...wang.source, hash: "" }, { noteId: saved.note.id, path: "客户/华东机械.md", anchor: "联系人", hash: "", rev: saved.note.rev });
  assert.equal(wang.source!.hash, await sectionHash(ORG, "联系人"));
  assert.equal(wang.stale, false);

  const cur = h.notes.find({ id: saved.note.id })!;
  await h.notes.saveMd({ id: cur.id, path: cur.path, baseRev: cur.rev, content: ORG.replace("王总", "李经理") }, "Mac");
  await settle(h);
  d = h.svc.mirror(m.cursor);
  assert.deepEqual(d.upserts.map((x) => [x.id, x.stale]), [[wang.id, true]]);

  await h.notes.remove({ id: saved.note.id });
  const gone = h.svc.mirror(d.cursor);
  assert.deepEqual(gone.deletes.sort(), ks.map((x) => x.id).sort());

  // 撤销删除：重新出现在增量里，不再算删除
  const logs = h.svc.logs().filter((l) => l.action === "delete" && l.memoryID === b.id);
  await h.svc.undo(logs[0].batch);
  const back = h.svc.mirror(gone.cursor);
  assert.deepEqual(back.upserts.map((x) => x.id), [b.id]);
  assert.deepEqual(back.deletes, []);
});

test("镜像：游标属于别的库、比当前还新、清空记忆之后：给全量", async () => {
  const h = harness();
  await h.svc.add("用户住在杭州");
  const m = h.svc.mirror(null);
  assert.equal(h.svc.mirror("deadbeef:1").full, true);
  assert.equal(h.svc.mirror(m.cursor.replace(/:\d+$/, ":999")).full, true);
  assert.equal(h.svc.mirror("乱写").full, true);
  h.svc.wipe(true, false);
  const w = h.svc.mirror(m.cursor);
  assert.equal(w.full, true);
  assert.deepEqual(w.upserts, []);
  // 清空后的游标照常增量
  await h.svc.add("用户在上海");
  const n = h.svc.mirror(w.cursor);
  assert.equal(n.full, false);
  assert.equal(n.upserts.length, 1);
});

test("手机排队的修改：新增沿用客户端 id、重发不重复执行、重复内容、修改、删除、工作知识不能改", async () => {
  const h = harness();
  const base = h.svc.mirror(null).cursor;
  type R = { results: ClientOpResult[]; cursor: string; mirror: MemoryMirror };
  const ops = [
    { clientOpId: "op-1", op: "add", id: "c0ffee01", content: "用户这周在深圳出差", category: "近期状态", expires: "2026-12-13", ts: Date.now() },
    { clientOpId: "op-2", op: "add", id: "c0ffee02", content: "用户喜欢喝茶", category: "不存在的类别", core: true, ts: Date.now() },
  ];
  let r = await http<R>(h, "POST", "/ops", { ops, since: base });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.results.map((x) => [x.clientOpId, x.status, x.id]), [["op-1", "applied", "c0ffee01"], ["op-2", "applied", "c0ffee02"]]);
  const trip = h.svc.getMemory("c0ffee01")!;
  assert.equal(trip.expires, Date.parse("2026-12-14T00:00:00+08:00"));
  assert.equal(h.svc.getMemory("c0ffee02")!.category, "其他");
  assert.equal(h.svc.getMemory("c0ffee02")!.core, true);
  assert.equal(r.data.mirror.full, false);
  assert.equal(r.data.mirror.upserts.length, 2);
  assert.equal(r.data.cursor, r.data.mirror.cursor);
  assert.ok(h.svc.logs().some((l) => l.note === "本机模式下修改"));

  // 重发（上次的响应丢了）：结果相同，不重复执行
  r = await http<R>(h, "POST", "/ops", { ops, since: r.data.cursor });
  assert.deepEqual(r.data.results.map((x) => x.status), ["applied", "applied"]);
  assert.equal(h.svc.snapshot().memories.length, 2);
  assert.deepEqual(r.data.mirror.upserts, []);

  // 内容重复的新增：duplicate；修改、清除到期、删除；目标不存在
  r = await http<R>(h, "POST", "/ops", { ops: [
    { clientOpId: "op-3", op: "add", id: "c0ffee03", content: "用户喜欢喝茶" },
    { clientOpId: "op-4", op: "update", id: "c0ffee01", content: "用户这周在广州出差", expires: null },
    { clientOpId: "op-5", op: "update", id: "c0ffee02", core: true },
    { clientOpId: "op-6", op: "delete", id: "c0ffee02" },
    { clientOpId: "op-7", op: "delete", id: "nope" },
    { clientOpId: "op-8", op: "frob", id: "c0ffee01" },
    { clientOpId: "op-9", op: "add", content: "  " },
  ] });
  assert.deepEqual(r.data.results.map((x) => x.status), ["duplicate", "applied", "unchanged", "applied", "missing", "rejected", "rejected"]);
  assert.equal(r.data.mirror.full, true);
  assert.equal(h.svc.getMemory("c0ffee01")!.content, "用户这周在广州出差");
  assert.equal(h.svc.getMemory("c0ffee01")!.expires, null);
  assert.equal(h.svc.getMemory("c0ffee02"), null);
  assert.equal(h.svc.getMemory("c0ffee03"), null);

  // 工作知识只读
  const saved = await h.notes.saveMd({ path: "客户/华东机械.md", baseRev: 0, content: ORG }, "Mac");
  await settle(h);
  await h.svc.deriveNote(saved.note.id, true);
  const k = h.svc.snapshot().memories.find((m) => m.kind === "knowledge")!;
  r = await http<R>(h, "POST", "/ops", { ops: [
    { clientOpId: "op-10", op: "update", id: k.id, content: "改掉" },
    { clientOpId: "op-11", op: "delete", id: k.id },
    { clientOpId: "op-12", op: "add", id: k.id, content: "抢占 id" },
  ] });
  assert.deepEqual(r.data.results.map((x) => x.status), ["rejected", "rejected", "rejected"]);
  assert.equal(h.svc.getMemory(k.id)!.content, k.content);

  // 参数错误
  assert.equal((await http(h, "POST", "/ops", { ops: "x" })).status, 400);
  assert.equal((await http(h, "POST", "/ops", { ops: [{ op: "add", content: "x" }] })).status, 400);
});
