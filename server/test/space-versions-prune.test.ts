// 团队文档的历史版本：很旧、又落后很多版的才清理；第一版、最近 100 版、近期及被审阅/审批引用的版本都留着；
// 同作者 10 分钟前的连续保存按 10 分钟窗口安全抽稀，不丢跨作者边界和审阅里程碑
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { Spaces, thinSpaceVersions } from "../src/org/spaces";

function fixture() {
  const db = fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('owner','甲','active'),('editor','乙','active')");
  const spaces = new Spaces(db, () => {}, true);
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
  // rev 2..19 共 18 版落后 100 版以上，其中 rev 5（review）与 rev 11（rename）有 space_activity 引用，必须保留
  const dropped = spaces.pruneVersions(now, 180);
  assert.equal(dropped, 16);
  const kept = db.exec<{ rev: number }>("SELECT rev FROM space_versions WHERE item=? ORDER BY rev", id).toArray().map((r) => r.rev);
  assert.ok(kept.includes(1));
  assert.ok(kept.includes(5), "被审阅引用的 v5 不应被清理");
  assert.ok(kept.includes(11), "被改名活动引用的 v11 不应被清理");
  assert.ok(!kept.includes(2) && !kept.includes(6));
  assert.equal((spaces.run("owner", "GET", ["spaces", "space", "version", id, "5"], {}, false) as any).text, "v5");
});

test("thinSpaceVersions：宽限期内全留，10 分钟前同作者连续保存按窗口抽稀，保护跨作者边界与审阅版本", () => {
  const M = 60_000;
  const base = 1_700_000_000_000;
  const now = base + 60 * M;
  const rows = [
    { rev: 1, author: "a", modified: base },           // 首版：保留
    { rev: 2, author: "a", modified: base + 1 * M },   // 同作者中间草稿：删
    { rev: 3, author: "a", modified: base + 3 * M },   // 审阅保护：留（重置 keptAt = +3m）
    { rev: 4, author: "a", modified: base + 5 * M },   // 同作者中间草稿：删
    { rev: 5, author: "a", modified: base + 14 * M },  // 距 rev 3 已超 10 分钟：留（keptAt = +14m）
    { rev: 6, author: "a", modified: base + 16 * M },  // 同作者结尾（下一版换作者 b）：留
    { rev: 7, author: "b", modified: base + 17 * M },  // 作者 b 开头：留
    { rev: 8, author: "b", modified: base + 18 * M },  // 作者 b 中间草稿：删
    { rev: 9, author: "b", modified: base + 19 * M },  // 作者 b 结尾（下一版换作者 a）：留
    { rev: 10, author: "a", modified: base + 55 * M }, // 宽限期内（距 now 5 分钟）：留
    { rev: 11, author: "a", modified: base + 56 * M }, // 宽限期内：留
    { rev: 12, author: "a", modified: base + 57 * M }, // 当前版：留
  ];
  const drop = thinSpaceVersions(rows, new Set([3]), now, 10 * M, 10 * M);
  assert.deepEqual(drop, [2, 4, 8]);
});

test("Spaces.thinVersions 与保存时抽稀：清理旧自动保存草稿，保留审阅版本、跨作者边界和近期编辑", () => {
  const { db, spaces, call } = fixture();
  const id = call("create", "", { kind: "note", title: "方案", text: "v1" }).id as string;
  // owner 连续保存 8 版，其中 rev 4 有 review、rev 7 是 rename
  for (let rev = 1; rev <= 8; rev++) {
    if (rev === 4) call("review", id, { rev, action: "change", text: "请修改第 2 节" });
    if (rev === 6) call("rename", id, { rev, title: "方案-修订" });
    else call("save", id, { rev, text: "v" + (rev + 1) });
  }
  // 换 editor 连续保存 3 版（rev 10, 11, 12）
  for (let rev = 9; rev <= 11; rev++) {
    call("save", id, { rev, text: "e-" + (rev + 1) }, "POST", "editor");
  }
  const M = 60_000, now = Date.now(), base = now - 60 * M;
  for (let rev = 1; rev <= 12; rev++) {
    db.exec("UPDATE space_versions SET modified=? WHERE item=? AND rev=?", base + rev * M, id, rev);
  }
  // 每日全组织抽稀
  const dropped = spaces.thinVersions(now);
  assert.ok(dropped > 0);
  const kept = db.exec<{ rev: number }>("SELECT rev FROM space_versions WHERE item=? ORDER BY rev", id).toArray().map((r) => r.rev);
  // 首版 1、审阅版 4、改名版 7、owner 结尾 9、editor 开头 10、当前版 12 必须全部留着
  for (const must of [1, 4, 7, 9, 10, 12]) assert.ok(kept.includes(must), `必须保留 rev ${must}，实际: ${kept}`);
  // 中间连续草稿（如 2, 3, 5, 6, 8, 11）被安全抽稀
  for (const gone of [2, 3, 5, 6, 8, 11]) assert.ok(!kept.includes(gone), `中间草稿 rev ${gone} 应被抽稀，实际: ${kept}`);
  // 再次保存会触发单篇抽稀，但 10 分钟内的新保存全部保留
  call("save", id, { rev: 12, text: "new-13" }, "POST", "editor");
  call("save", id, { rev: 13, text: "new-14" }, "POST", "editor");
  const afterSave = db.exec<{ rev: number }>("SELECT rev FROM space_versions WHERE item=? ORDER BY rev", id).toArray().map((r) => r.rev);
  assert.ok(afterSave.includes(12) && afterSave.includes(13) && afterSave.includes(14));
});
