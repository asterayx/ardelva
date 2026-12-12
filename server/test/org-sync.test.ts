import { test } from "node:test";
import assert from "node:assert/strict";
import type { RunLog } from "../src/protocol";
import { canInviteAs } from "../src/org/model";
import { applyChanges, DirectoryQueue, flushNotifications } from "../src/org/sync";
import { recordUsage, UsageQueue } from "../src/org/usage";
import { fakeSql } from "./memory-helpers";

test("目录丢失确认、重新激活及乱序重送后成员和新邀请仍一致", async () => {
  const org = fakeSql(), dir = fakeSql();
  dir.exec("CREATE TABLE org_sync (org_id TEXT PRIMARY KEY, seq INTEGER)");
  dir.exec("CREATE TABLE user_orgs (user_id TEXT, org_id TEXT, role TEXT, PRIMARY KEY(user_id, org_id))");
  dir.exec("CREATE TABLE invites (email TEXT, org_id TEXT, invite_id TEXT, role TEXT, expires INTEGER, PRIMARY KEY(email, org_id))");
  const q = new DirectoryQueue(org);
  q.add({ kind: "member", userId: "a", role: "admin" });
  const invite = { kind: "invite", email: "a@test.com", role: "member", expires: 500 } as const;
  q.add({ ...invite, inviteId: "old" });
  let replay = () => {};
  await assert.rejects(q.flush(async changes => {
    replay = () => applyChanges(dir, "x", changes);
    replay();
    throw new Error("response lost");
  }));
  const retry = new DirectoryQueue(org);
  retry.add({ kind: "member", userId: "a", role: null });
  retry.add({ ...invite, inviteId: "new" });
  retry.add({ kind: "invite", email: invite.email, inviteId: "old" });
  await retry.flush(async changes => applyChanges(dir, "x", changes));
  replay();
  assert.deepEqual(dir.exec("SELECT * FROM user_orgs").toArray(), []);
  assert.equal(dir.exec("SELECT invite_id FROM invites").one().invite_id, "new");
  assert.equal(org.exec("SELECT * FROM directory_queue").toArray().length, 0);
});

test("200 个邀请只发一批，上一批未确认时的新改动不会一起被清掉", async () => {
  const q = new DirectoryQueue(fakeSql());
  for (let i = 0; i < 200; i++) q.add({ kind: "invite", email: i + "@test.com", inviteId: String(i), role: "member", expires: 500 });
  const sizes: number[] = [];
  await q.flush(async changes => {
    sizes.push(changes.length);
    if (sizes.length === 1) q.add({ kind: "name", name: "new" });
  });
  assert.deepEqual(sizes, [200, 1]);
});

test("按实际模型归属分摊用量，忽略个人调用，重复上报只累计一次", async () => {
  const user = fakeSql();
  const targets = new Map(["a", "b"].map(id => [id, fakeSql()]));
  for (const sql of targets.values()) {
    sql.exec("CREATE TABLE usage_receipts (user_id TEXT, log_id TEXT, PRIMARY KEY(user_id, log_id))");
    sql.exec("CREATE TABLE usage_daily(day TEXT, user_id TEXT, runs INTEGER, tokens_in INTEGER, tokens_out INTEGER, PRIMARY KEY(day, user_id))");
  }
  const q = new UsageQueue(user);
  const log = { id: "run", endedAt: Date.UTC(2025, 2, 1), stepDetails: ["a", undefined, "a", "b"].map(orgId =>
    ({ orgId, inputTokens: 120, outputTokens: 7 })) } as RunLog;
  assert.equal(q.enqueue(log), 2);
  await new UsageQueue(user).flush(async row => {
    const sql = targets.get(row.orgId)!;
    recordUsage(sql, "user", row);
    recordUsage(sql, "user", row);
  });
  assert.equal(q.pending(), false);
  for (const [org, db] of targets) {
    const n = org === "a" ? 2 : 1;
    assert.deepEqual(db.exec("SELECT * FROM usage_daily").one(),
      { day: "2025-03-01", user_id: "user", runs: 1, tokens_in: n * 120, tokens_out: n * 7 });
  }
});

test("链接和邮箱邀请同样限制管理员和所有者", () => {
  for (const link of [true, false]) {
    for (const actor of ["owner", "admin", "member"] as const) {
      assert.equal(canInviteAs(actor, "owner", "members", link), false);
      assert.equal(canInviteAs(actor, "admin", "members", link), actor === "owner");
      assert.equal(canInviteAs(actor, "member", "admins", link), actor !== "member");
      assert.equal(canInviteAs(actor, "member", "members", link), !link || actor !== "member");
    }
  }
});

test("并行用量上报只投递一次，失败项排到批次尾，重新激活继续重试", async t => {
  t.mock.method(console, "error", () => {});
  const sql = fakeSql(), q = new UsageQueue(sql);
  for (let i = 0; i <= 50; i++) q.enqueue({ id: String(i), stepDetails: [
    { orgId: i < 50 ? "offline" : "online", inputTokens: 1, outputTokens: 2 },
  ] } as RunLog);
  let attempts = 0;
  const fail = async () => { attempts++; throw new Error("offline"); };
  await Promise.all([q.flush(fail), q.flush(fail)]);
  assert.equal(attempts, 50);
  const next = new UsageQueue(sql);
  const ids = new Set<string>();
  await next.flush(async row => { ids.add(row.logId); });
  assert.ok(ids.has("50"));
  assert.ok(next.pending());
  await next.flush(async row => { ids.add(row.logId); });
  assert.equal(ids.size, 51);
  assert.equal(next.pending(), false);
});

test("跨批通知只清理已确认的版本，保留失败通知和同一用户的新版本", async () => {
  const sql = fakeSql();
  sql.exec("CREATE TABLE notifications (seq INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT UNIQUE)");
  const add = (uid: string) => sql.exec("INSERT OR REPLACE INTO notifications(uid) VALUES (?)", uid);
  for (let i = 0; i < 60; i++) add(String(i));
  const seen: string[] = [];
  await flushNotifications(sql, async uid => {
    if (uid === "0") {
      if (seen.includes(uid)) return false;
      add(uid);
    }
    seen.push(uid);
    return uid !== "17";
  });
  assert.equal(seen.length, 60);
  const pending = () => sql.exec("SELECT uid FROM notifications ORDER BY seq").toArray().map(row => row.uid);
  assert.deepEqual(pending(), ["17", "0"]);
  await flushNotifications(sql, async () => true);
  assert.deepEqual(pending(), []);
});
