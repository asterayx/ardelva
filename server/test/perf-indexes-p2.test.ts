import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { Store } from "../src/store";
import { NotesService } from "../src/notes";
import { createLinkResolver, resolveLink, rewriteLinks, rewriteLinksBatch } from "../src/notes/paths";
import { MemoryDB } from "../src/memory/db";
import { TablesService } from "../src/tables";
import { initAccess, folderRank, readableSpaceIds } from "../src/org/documentAccess";

test("PERF-06 & PERF-13：Store / Notes / Tables / Memory 补齐关键二级与覆盖索引且 exists 边界精确", async () => {
  const sql = fakeSql();
  const store = new Store(sql);
  store.init();
  const tables = new TablesService({
    sql,
    changed: () => undefined,
  });
  tables.init();
  const notes = new NotesService({
    sql,
    bucket: null as any,
    blobPrefix: () => "u/t/notes/",
    timeZone: () => "Asia/Shanghai",
    changed: () => undefined,
  });
  notes.init();
  const mem = new MemoryDB(sql, false, undefined, true);
  mem.init();

  const indexes = new Set(
    sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='index'").toArray().map((r) => r.name),
  );
  for (const name of [
    "notes_live_meta",
    "tbl_tables_seq",
    "queued_conv",
    "tasks_next_run",
    "devices_session",
    "memory_chunks_ready",
    "memory_chunks_kind",
    "memory_chunks_targets",
  ]) {
    assert.ok(indexes.has(name), `missing index ${name}`);
  }

  // exists() 范围扫描不得误匹配同前缀的兄弟文件夹（例如 "模板" vs "模板0/a.md" 或 "模板2/a.md"）
  await notes.saveMd({ path: "模板0/不匹配.md", baseRev: 0, content: "# x" }, null);
  await notes.saveMd({ path: "模板2/也不匹配.md", baseRev: 0, content: "# y" }, null);
  assert.equal(notes.exists("模板"), false);
  await notes.saveMd({ path: "模板/周报.md", baseRev: 0, content: "---\ntype: 周报\n---\n# 周报" }, null);
  assert.equal(notes.exists("模板"), true);

  // MemoryDB 默认启用覆盖索引计数
  const stats = mem.chunkStats("sig-1");
  assert.deepEqual(stats, { total: 0, done: 0, conversations: 0 });
});

test("PERF-13：createLinkResolver + rewriteLinksBatch 与逐条 resolveLink + rewriteLinks 严格等价", () => {
  const paths = [
    "工作/项目A/计划.md",
    "工作/项目B/计划.md",
    "工作/项目A/总览.md",
    "工作/项目A/附件.png",
    "归档/说明.md",
  ];
  const pairs: [string, string][] = [
    ["工作/项目A/计划.md", "新目录/项目A/计划.md"],
    ["工作/项目A/附件.png", "新目录/项目A/附件.png"],
  ];
  const md = [
    "参考 [[计划#第一周|本周计划]] 和 ![[附件.png]]",
    "完整路径 [[工作/项目A/计划]] 与 [[工作/项目B/计划]]",
    "```md",
    "代码块里的 [[计划]] 不应被改写",
    "```",
    "行内 `[[附件.png]]` 也不应被改写",
  ].join("\n");

  const from = "工作/项目A/总览.md";
  let legacy = md;
  for (const [o, n] of pairs) {
    legacy = rewriteLinks(legacy, o, n, (t) => resolveLink(t, paths, from)) ?? legacy;
  }
  const resolver = createLinkResolver(paths);
  const batched = rewriteLinksBatch(md, new Map(pairs), (t) => resolver(t, from));
  assert.equal(batched, legacy);
  assert.match(batched!, /\[\[新目录\/项目A\/计划\]\]/);
  assert.match(batched!, /\[\[工作\/项目B\/计划\]\]/);
  assert.match(batched!, /代码块里的 \[\[计划\]\]/);
});

test("PERF-09：readableSpaceIds 单条递归 CTE 与逐空间 folderRank>=0 严格等价", () => {
  const sql = fakeSql();
  sql.exec(`
    CREATE TABLE spaces(id TEXT PRIMARY KEY, owner TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE space_grants(space TEXT NOT NULL, subject TEXT NOT NULL, role TEXT NOT NULL);
    CREATE TABLE team_tree(child TEXT PRIMARY KEY, parent TEXT NOT NULL, inherit INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE group_members(group_id TEXT NOT NULL, user_id TEXT NOT NULL);
    CREATE TABLE team_groups(group_id TEXT NOT NULL, user_id TEXT NOT NULL);
  `);
  initAccess(sql);

  sql.exec("INSERT INTO spaces VALUES('s_own','u1',0),('s_root','u2',0),('s_child','u2',0),('s_noinh','u2',0),('s_arch','u2',1),('s_under_arch','u2',0),('s_grp','u2',0),('s_deny','u2',0)");
  sql.exec("INSERT INTO team_tree VALUES('s_child','s_root',1),('s_noinh','s_root',0),('s_under_arch','s_arch',1),('g_sub','g_top',1)");
  sql.exec("INSERT INTO group_members VALUES('g_sub','u1')");
  sql.exec("INSERT INTO space_grants VALUES('s_root','u:u1','reader'),('s_arch','u:u1','reader'),('s_grp','g:g_top','reader')");

  const all = sql.exec<{ id: string; owner: string }>("SELECT id, owner FROM spaces WHERE archived=0").toArray();
  const expected = new Set(all.filter((s) => folderRank(sql, s, "u1") >= 0).map((s) => s.id));
  const actual = readableSpaceIds(sql, "u1");
  assert.deepEqual([...actual].sort(), [...expected].sort());
  assert.equal(actual.has("s_own"), true);
  assert.equal(actual.has("s_root"), true);
  assert.equal(actual.has("s_child"), true);
  assert.equal(actual.has("s_grp"), true);
  assert.equal(actual.has("s_noinh"), false);
  assert.equal(actual.has("s_under_arch"), false);
  assert.equal(actual.has("s_deny"), false);
});
