// 团队文档的历史版本：很旧、又落后很多版的才清理；第一版、最近 100 版、近期的都留着
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { Spaces } from "../src/org/spaces";

function fixture() {
  const db = fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('owner','甲','active')");
  const spaces = new Spaces(db, () => {}, true);
  db.exec("INSERT INTO spaces VALUES('space','研发','owner',0,1)");
  const call = (op: string, id: string, body: Record<string, unknown> = {}, method = "POST") =>
    spaces.run("owner", method, ["spaces", "space", op, id], body, false) as any;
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
