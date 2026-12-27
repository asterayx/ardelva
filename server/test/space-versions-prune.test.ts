// 团队文档的历史版本：默认配置下永久保留；显式配置 ORG_VERSION_KEEP_DAYS 才按天数硬清理且保护审阅引用；
// 显式开启 ORG_VERSION_THIN 时仅对带明确客户端标识的同会话连续草稿做保守抽稀，独立保护近期 merge3 基准、系统作者和异常时间戳。
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { Spaces, thinSpaceVersions, type SpaceVersionRow } from "../src/org/spaces";

function fixture(thinEnabled = false) {
  const db = fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('owner','甲','active'),('editor','乙','active')");
  const spaces = new Spaces(db, () => {}, true, thinEnabled);
  db.exec("INSERT INTO spaces VALUES('space','研发','owner',0,1)");
  db.exec("INSERT INTO space_grants VALUES('space','u:editor','editor')");
  const call = (op: string, id: string, body: Record<string, unknown> = {}, method = "POST", actor = "owner") =>
    spaces.run(actor, method, ["spaces", "space", op, id], body, false) as any;
  return { db, spaces, call };
}

test("清理历史版本", () => {
  const { db, spaces, call } = fixture();
  const id = call("create", "", { kind: "note", title: "周报", text: "v1" }).id as string;
  for (let rev = 1; rev < 150; rev++) call("save", id, { rev, text: "v" + (rev + 1) });
  const revs = () => db.exec<{ rev: number }>("SELECT rev FROM space_versions WHERE item=? ORDER BY rev", id).toArray().map((r) => r.rev);
  assert.equal(revs().length, 150);
  const DAY = 86400_000, now = Date.now();

  // 都是刚写的：不到保留期，一版也不删
  assert.equal(spaces.pruneVersions(now, 180), 0);
  // 关掉（0 天 = 永久保留）
  db.exec("UPDATE space_versions SET modified=? WHERE item=?", now - 400 * DAY, id);
  assert.equal(spaces.pruneVersions(now, 0), 0);
  // 全都很旧：删掉落后 100 版以上的（2…49），第一版和最近的留着
  assert.equal(spaces.pruneVersions(now, 180), 48);
  assert.deepEqual(revs(), [1, ...Array.from({ length: 101 }, (_, i) => 50 + i)]);
  // 当前内容和最近的历史不受影响
  assert.equal(call("detail", id, {}, "GET").text, "v150");
  assert.equal((spaces.run("owner", "GET", ["spaces", "space", "version", id, "120"], {}, false) as any).text, "v120");

  // 客户端拿着一个已经被清掉的旧版本来保存：按冲突处理（给回当前内容），不是「版本不存在」
  assert.throws(() => call("save", id, { rev: 10, text: "离线很久的修改" }), (e: any) => e.status === 409 && e.message === "同一段内容已被修改");
});

test("默认配置下升级后企业历史版本数量与内容 100% 保持完整（零未授权删除）", () => {
  const { db, call } = fixture(false);
  const id = call("create", "", { kind: "note", title: "合同", text: "v1" }).id as string;
  const M = 60_000, now = Date.now(), old = now - 72 * 60 * M;
  for (let rev = 1; rev <= 30; rev++) {
    call("save", id, { rev, text: `line-${rev}`, client: "tab-a" });
  }
  for (let rev = 1; rev <= 31; rev++) {
    db.exec("UPDATE space_versions SET modified=? WHERE item=? AND rev=?", old + rev * M, id, rev);
  }
  const before = db.exec<{ rev: number; text: string }>("SELECT rev,text FROM space_versions WHERE item=? ORDER BY rev", id).toArray();
  assert.equal(before.length, 31);
  // 模拟升级后重新初始化默认配置的 Spaces 并继续保存
  const upgraded = new Spaces(db, () => {}, true, false);
  upgraded.run("owner", "POST", ["spaces", "space", "save", id], { rev: 31, text: "line-32", client: "tab-a" }, false);
  const after = db.exec<{ rev: number; text: string }>("SELECT rev,text FROM space_versions WHERE item=? ORDER BY rev", id).toArray();
  assert.equal(after.length, 32);
  assert.deepEqual(after.slice(0, 31), before, "默认配置下既有历史版本数量和内容不得改变");
});

test("pruneVersions 保护被审阅、审批和改名等 space_activity 引用的旧版本", () => {
  const { db, spaces, call } = fixture();
  const id = call("create", "", { kind: "note", title: "制度", text: "v1" }).id as string;
  for (let rev = 1; rev < 120; rev++) {
    if (rev === 5) call("review", id, { rev, action: "agree", text: "审阅通过 v5" });
    if (rev === 10) call("rename", id, { rev, title: "制度 v11" });
    else call("save", id, { rev, text: "v" + (rev + 1) });
  }
  const DAY = 86400_000, now = Date.now();
  db.exec("UPDATE space_versions SET modified=? WHERE item=?", now - 400 * DAY, id);
  const dropped = spaces.pruneVersions(now, 180);
  assert.equal(dropped, 16);
  const kept = db.exec<{ rev: number }>("SELECT rev FROM space_versions WHERE item=? ORDER BY rev", id).toArray().map((r) => r.rev);
  assert.ok(kept.includes(1));
  assert.ok(kept.includes(5), "被审阅引用的 v5 不应被清理");
  assert.ok(kept.includes(11), "被改名活动引用的 v11 不应被清理");
  assert.ok(!kept.includes(2) && !kept.includes(6));
  assert.equal((spaces.run("owner", "GET", ["spaces", "space", "version", id, "5"], {}, false) as any).text, "v5");
});

test("thinSpaceVersions：modified 回拨、乱序、相等及缺失时间保守处理", () => {
  const M = 60_000;
  const base = 1_700_000_000_000;
  const now = base + 48 * 60 * M;
  const opts = { grace: 10 * M, window: 10 * M, mergeKeepRevs: 0, mergeGrace: 0 };

  // 1) 回拨与乱序：不删除任何逆序或紧邻逆序的版本
  const rollback: SpaceVersionRow[] = [
    { rev: 1, author: "a", client: "c1", modified: base + 10 * M },
    { rev: 2, author: "a", client: "c1", modified: base + 12 * M },
    { rev: 3, author: "a", client: "c1", modified: base + 5 * M },  // 回拨（< prev）
    { rev: 4, author: "a", client: "c1", modified: base + 14 * M },
    { rev: 5, author: "a", client: "c1", modified: base + 15 * M },
  ];
  assert.deepEqual(thinSpaceVersions(rollback, new Set(), now, opts), []);

  // 2) 相等时间戳（delta = 0 ∈ [0, window)）：只删同来源中间草稿，且幂等
  const equalTs: SpaceVersionRow[] = [
    { rev: 1, author: "a", client: "c1", modified: base },
    { rev: 2, author: "a", client: "c1", modified: base },
    { rev: 3, author: "a", client: "c1", modified: base },
    { rev: 4, author: "a", client: "c1", modified: base },
  ];
  assert.deepEqual(thinSpaceVersions(equalTs, new Set(), now, opts), [2, 3]);
  assert.deepEqual(thinSpaceVersions([equalTs[0], equalTs[3]], new Set(), now, opts), []);

  // 3) 缺失 / 非法时间（null / 0 / NaN）：保守保留自身及相邻版本
  const missing: SpaceVersionRow[] = [
    { rev: 1, author: "a", client: "c1", modified: base },
    { rev: 2, author: "a", client: "c1", modified: base + M },
    { rev: 3, author: "a", client: "c1", modified: null },
    { rev: 4, author: "a", client: "c1", modified: 0 },
    { rev: 5, author: "a", client: "c1", modified: Number.NaN },
    { rev: 6, author: "a", client: "c1", modified: base + 2 * M },
    { rev: 7, author: "a", client: "c1", modified: base + 3 * M },
  ];
  assert.deepEqual(thinSpaceVersions(missing, new Set(), now, opts), []);
});

test("thinSpaceVersions：空作者、系统作者、缺 client、合并版与跨作者/跨客户端保守保留", () => {
  const M = 60_000;
  const base = 1_700_000_000_000;
  const now = base + 48 * 60 * M;
  const opts = { grace: 10 * M, window: 10 * M, mergeKeepRevs: 0, mergeGrace: 0 };

  const rows: SpaceVersionRow[] = [
    { rev: 1, author: "", client: "c1", modified: base },
    { rev: 2, author: "", client: "c1", modified: base + M },             // 空作者：留
    { rev: 3, author: "组织通讯录", client: "c1", modified: base + 2 * M },
    { rev: 4, author: "组织通讯录", client: "c1", modified: base + 3 * M }, // 系统作者：留
    { rev: 5, author: "组织通讯录", client: "c1", modified: base + 4 * M },
    { rev: 6, author: "a", client: null, modified: base + 5 * M },
    { rev: 7, author: "a", client: null, modified: base + 6 * M },        // 无 client：留
    { rev: 8, author: "a", client: null, modified: base + 7 * M },
    { rev: 9, author: "a", client: "tab-1", modified: base + 8 * M },
    { rev: 10, author: "a", client: "tab-1", modified: base + 9 * M, merged: 1 }, // 合并版：留
    { rev: 11, author: "a", client: "tab-1", modified: base + 10 * M },   // 同端同作者中间：删
    { rev: 12, author: "a", client: "tab-1", modified: base + 11 * M },   // tab-1 结尾（下一版 tab-2）：留
    { rev: 13, author: "a", client: "tab-2", modified: base + 12 * M },   // tab-2 开头：留
    { rev: 14, author: "b", client: "tab-2", modified: base + 13 * M },   // 跨作者：留
  ];
  const drop = thinSpaceVersions(rows, new Set(), now, opts);
  assert.deepEqual(drop, [11]);
});

test("thinSpaceVersions：宽限期前一毫秒、恰好到期及到期后一毫秒边界与幂等性", () => {
  const M = 60_000;
  const grace = 10 * M;
  const now = 1_700_000_000_000;
  const opts = { grace, window: 10 * M, mergeKeepRevs: 0, mergeGrace: 0 };

  const make = (ageMs: number): SpaceVersionRow[] => [
    { rev: 1, author: "a", client: "c1", modified: now - ageMs - 1000 },
    { rev: 2, author: "a", client: "c1", modified: now - ageMs },
    { rev: 3, author: "a", client: "c1", modified: now - ageMs + 1000 },
  ];

  // 宽限期前 1 ms：必须保留
  assert.deepEqual(thinSpaceVersions(make(grace - 1), new Set(), now, opts), []);
  // 恰好到期（now - modified === grace）：允许抽稀
  assert.deepEqual(thinSpaceVersions(make(grace), new Set(), now, opts), [2]);
  // 到期后 1 ms：允许抽稀
  assert.deepEqual(thinSpaceVersions(make(grace + 1), new Set(), now, opts), [2]);

  // 重复执行抽稀保持严格幂等
  const burst: SpaceVersionRow[] = Array.from({ length: 12 }, (_, i) => ({
    rev: i + 1,
    author: "a",
    client: "c1",
    modified: now - 30 * M + i * 2 * M,
  }));
  const firstDrop = new Set(thinSpaceVersions(burst, new Set([4]), now, opts));
  assert.ok(firstDrop.size > 0);
  assert.ok(!firstDrop.has(1) && !firstDrop.has(4) && !firstDrop.has(12));
  const remaining = burst.filter((r) => !firstDrop.has(r.rev));
  assert.deepEqual(thinSpaceVersions(remaining, new Set([4]), now, opts), [], "二次抽稀必须返回空数组（严格幂等）");
});

test("同账号双客户端非重叠并发编辑：抽稀后 rev=2 合并基准仍保留且 merge3 成功", () => {
  const { db, spaces, call } = fixture(true);
  const id = call("create", "", { kind: "note", title: "设计稿", text: "第一段\n\n第二段\n\n第三段" }).id as string;
  // 客户端 A 保存 rev=2，客户端 B 同账号保存 rev=3（改第三段）
  call("save", id, { rev: 1, text: "第一段-v2\n\n第二段\n\n第三段", client: "client-A" });
  call("save", id, { rev: 2, text: "第一段-v2\n\n第二段\n\n第三段-B改", client: "client-B" });
  const M = 60_000, now = Date.now(), old = now - 30 * M;
  for (let rev = 1; rev <= 3; rev++) {
    db.exec("UPDATE space_versions SET modified=? WHERE item=? AND rev=?", old + rev * M, id, rev);
  }
  // 即使超过 10 分钟后执行抽稀（甚至人为把 mergeKeepRevs/mergeGrace 调为 0），因 client-A != client-B，rev=2 仍被保留
  assert.equal(spaces.thinVersions(now, { grace: 10 * M, window: 10 * M, mergeKeepRevs: 0, mergeGrace: 0 }), 0);
  assert.equal((spaces.run("owner", "GET", ["spaces", "space", "version", id, "2"], {}, false) as any).text, "第一段-v2\n\n第二段\n\n第三段");

  // 客户端 A 基于 rev=2 提交第一段修改（与 B 的第三段修改不重叠）→ merge3 自动合并成功，不返回 409
  const merged = call("save", id, { rev: 2, text: "第一段-A改\n\n第二段\n\n第三段", client: "client-A" });
  assert.equal(merged.ok, true);
  assert.equal(merged.merged, true);
  assert.equal(merged.content, "第一段-A改\n\n第二段\n\n第三段-B改");
});

test("显式开启抽稀后：保留审阅引用、近期 merge 基准（mergeKeepRevs/mergeGrace）且重复执行幂等", () => {
  const { db, spaces, call } = fixture(true);
  const id = call("create", "", { kind: "note", title: "方案", text: "v1" }).id as string;
  // 同一客户端连续写 25 版（其中 rev 4 带审阅）
  for (let rev = 1; rev <= 24; rev++) {
    if (rev === 4) call("review", id, { rev, action: "change", text: "请修改第 2 节" });
    call("save", id, { rev, text: `v${rev + 1}`, client: "tab-1" });
  }
  const M = 60_000, now = Date.now(), old = now - 48 * 60 * M;
  for (let rev = 1; rev <= 25; rev++) {
    db.exec("UPDATE space_versions SET modified=? WHERE item=? AND rev=?", old + rev * M, id, rev);
  }
  // 默认 mergeKeepRevs=20：最近 20 版（rev 6..25）+ rev 1 + tab-1 会话起点 rev 2 + 审阅版 rev 4 全部保护，只抽稀同会话中间草稿 rev 3, 5
  const dropped1 = spaces.thinVersions(now);
  assert.equal(dropped1, 2);
  const kept1 = db.exec<{ rev: number }>("SELECT rev FROM space_versions WHERE item=? ORDER BY rev", id).toArray().map((r) => r.rev);
  assert.ok(kept1.includes(1) && kept1.includes(2) && kept1.includes(4));
  assert.ok(!kept1.includes(3) && !kept1.includes(5));
  for (let rev = 6; rev <= 25; rev++) assert.ok(kept1.includes(rev), `近期合并基准 rev ${rev} 必须保留`);
  assert.equal((spaces.run("owner", "GET", ["spaces", "space", "version", id, "4"], {}, false) as any).text, "v4");
  assert.equal((spaces.run("owner", "GET", ["spaces", "space", "version", id, "6"], {}, false) as any).text, "v6");

  // 重复执行抽稀严格幂等
  assert.equal(spaces.thinVersions(now), 0);
  const kept2 = db.exec<{ rev: number }>("SELECT rev FROM space_versions WHERE item=? ORDER BY rev", id).toArray().map((r) => r.rev);
  assert.deepEqual(kept2, kept1);
});
