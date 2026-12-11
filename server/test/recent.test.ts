// 最近打开：按账号同步的列表（笔记按 id，可用路径记；删除的不列出；上限；变化推送）
import { test } from "node:test";
import assert from "node:assert/strict";
import { RecentService, RECENT_MAX } from "../src/recent";
import { NotesService } from "../src/notes/index";
import type { RecentItem } from "../src/protocol";
import { fakeSql } from "./memory-helpers";

function setup() {
  const sql = fakeSql();
  const blobs = new Map<string, Uint8Array>();
  const notes = new NotesService({
    sql,
    bucket: {
      put: async (k: string, v: Uint8Array) => { blobs.set(k, v); },
      get: async () => null,
      delete: async () => undefined,
    } as unknown as R2Bucket,
    blobPrefix: () => "u/U/notes/",
    changed: () => undefined,
    index: async () => undefined,
    unindex: () => undefined,
    timeZone: () => "Asia/Shanghai",
    conversation: () => null,
  });
  notes.init();
  const convs = new Set<string>(["C1", "C2"]);
  const pushed: RecentItem[][] = [];
  const recent = new RecentService({
    sql,
    note: (ref) => {
      const r = notes.find(ref);
      return r && !r.deleted && r.kind !== "dir" ? { id: r.id, path: r.path } : null;
    },
    conversation: (id) => convs.has(id.toUpperCase()),
    changed: (items) => pushed.push(items),
  });
  recent.init();
  return { notes, recent, convs, pushed };
}

test("记录笔记（id 或路径）和对话，最新在前，重复的移到最前", async () => {
  const { notes, recent, pushed } = setup();
  const a = (await notes.saveMd({ path: "a.md", content: "# A", baseRev: 0 }, null)).note;
  const b = (await notes.saveMd({ path: "文件夹/b.md", content: "# B", baseRev: 0 }, null)).note;
  recent.touch({ kind: "note", id: a.id.toLowerCase() }, 1000);
  recent.touch({ kind: "note", path: "文件夹/b.md" }, 1000);
  recent.touch({ kind: "conv", id: "c1" }, 2000);
  let items = recent.list();
  assert.deepEqual(items.map((x) => [x.kind, x.id]), [["conv", "C1"], ["note", b.id], ["note", a.id]]);
  assert.equal(items[1].path, "文件夹/b.md");
  assert.equal(items[0].path, undefined);
  // 同一毫秒里也分出先后
  assert.ok(items[1].ts > items[2].ts);
  recent.touch({ kind: "note", path: "a.md" }, 3000);
  items = recent.list();
  assert.deepEqual(items.map((x) => x.id), [a.id, "C1", b.id]);
  assert.equal(pushed.length, 4);
  assert.deepEqual(pushed.at(-1), items);
});

test("不存在的笔记 / 对话、错误的 kind 报错", () => {
  const { recent } = setup();
  assert.throws(() => recent.touch({ kind: "note", path: "没有.md" }), /笔记不存在/);
  assert.throws(() => recent.touch({ kind: "conv", id: "NOPE" }), /对话不存在/);
  assert.throws(() => recent.touch({ kind: "x" as "note", id: "C1" }), /kind/);
});

test("删除、移动后：删除的不列出，移动的路径跟着变", async () => {
  const { notes, recent, convs } = setup();
  const a = (await notes.saveMd({ path: "a.md", content: "# A", baseRev: 0 }, null)).note;
  const b = (await notes.saveMd({ path: "b.md", content: "# B", baseRev: 0 }, null)).note;
  recent.touch({ kind: "note", id: a.id }, 1);
  recent.touch({ kind: "note", id: b.id }, 2);
  recent.touch({ kind: "conv", id: "C2" }, 3);
  await notes.remove({ id: a.id });
  await notes.move({ id: b.id }, "新/b2.md", null);
  convs.delete("C2");
  assert.deepEqual(recent.list().map((x) => [x.id, x.path]), [[b.id, "新/b2.md"]]);
});

test(`最多保留 ${RECENT_MAX} 条`, async () => {
  const { notes, recent } = setup();
  for (let i = 0; i < RECENT_MAX + 5; i++) {
    const n = (await notes.saveMd({ path: `n${i}.md`, content: `# ${i}`, baseRev: 0 }, null)).note;
    recent.touch({ kind: "note", id: n.id }, 100 + i);
  }
  const items = recent.list();
  assert.equal(items.length, RECENT_MAX);
  assert.equal(items[0].path, `n${RECENT_MAX + 4}.md`);
  assert.equal(items.at(-1)!.path, "n5.md");
});

test("HTTP：GET 列表，POST 记录，出错返回 4xx", async () => {
  const { recent } = setup();
  const post = (body: unknown) => recent.handleHTTP(new Request("http://x/api/recent", { method: "POST", body: JSON.stringify(body) }));
  let r = await post({ kind: "conv", id: "C1" });
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as { items: RecentItem[] }).items[0].id, "C1");
  r = await post({ kind: "conv", id: "X" });
  assert.equal(r.status, 404);
  r = await recent.handleHTTP(new Request("http://x/api/recent"));
  assert.deepEqual(((await r.json()) as { items: RecentItem[] }).items.map((x) => x.id), ["C1"]);
});

test("置顶：按置顶时间排，取消、删除后不再列出，变化推送", async () => {
  const sql = fakeSql();
  const notes = new NotesService({
    sql,
    bucket: { put: async () => undefined, get: async () => null, delete: async () => undefined } as unknown as R2Bucket,
    blobPrefix: () => "u/U/notes/",
    changed: () => undefined,
    index: async () => undefined,
    unindex: () => undefined,
    timeZone: () => "Asia/Shanghai",
    conversation: () => null,
  });
  notes.init();
  const convs = new Set<string>(["C1"]);
  const pushed: RecentItem[][] = [];
  const recent = new RecentService({
    sql,
    note: (ref) => { const r = notes.find(ref); return r && !r.deleted && r.kind !== "dir" ? { id: r.id, path: r.path } : null; },
    conversation: (id) => convs.has(id.toUpperCase()),
    changed: () => undefined,
    pinsChanged: (items) => pushed.push(items),
  });
  recent.init();
  const a = (await notes.saveMd({ path: "a.md", content: "# A", baseRev: 0 }, null)).note;
  recent.pin({ kind: "conv", id: "c1" }, 1000);
  recent.pin({ kind: "note", path: "a.md" }, 1000);
  recent.pin({ kind: "note", id: a.id }, 3000); // 重复置顶不改顺序
  assert.deepEqual(recent.pins().map((x) => [x.kind, x.id, x.path]), [["conv", "C1", undefined], ["note", a.id, "a.md"]]);
  assert.equal(pushed.length, 3);
  recent.pin({ kind: "conv", id: "C1", pinned: false });
  assert.deepEqual(recent.pins().map((x) => x.id), [a.id]);
  // 删掉的笔记不列出
  await notes.remove({ id: a.id });
  assert.deepEqual(recent.pins(), []);
  assert.throws(() => recent.pin({ kind: "conv", id: "nope" }), /对话不存在/);
});
