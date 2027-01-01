import { COMMUNITY_NAME, KNOWLEDGE_ID, type OrgRole } from "./model";

export type Change =
  | { kind: "member"; userId: string; role: OrgRole | null }
  | { kind: "invite"; email: string; inviteId: string; role?: OrgRole; expires?: number }
  | { kind: "name"; name: string };
type Pending = { seq: number; payload: string };

// Org 在本地事务内写入，同一批可以重复投递。每次总是按序从最早的未确认行开始。
export class DirectoryQueue {
  constructor(private sql: SqlStorage) {
    sql.exec("CREATE TABLE IF NOT EXISTS directory_queue (seq INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT NOT NULL)");
  }
  add(change: Change) {
    this.sql.exec("INSERT INTO directory_queue(payload) VALUES (?)", JSON.stringify(change));
  }
  async flush(send: (changes: Pending[]) => Promise<void>) {
    for (;;) {
      const batch = this.sql.exec<Pending>("SELECT * FROM directory_queue ORDER BY seq LIMIT 200").toArray();
      if (!batch.length) return;
      await send(batch);
      this.sql.exec("DELETE FROM directory_queue WHERE seq <= ?", batch[batch.length - 1].seq);
      if (batch.length < 200) return;
    }
  }
}

// Directory 在同一事务中应用有序前缀并推进水位。交叠请求、丢失响应后的重试都不会回滚新状态。
export function applyChanges(sql: SqlStorage, orgId: string, changes: Pending[]) {
  let version = sql.exec<{ seq: number }>("SELECT seq FROM org_sync WHERE org_id = ?", orgId).toArray()[0]?.seq ?? 0;
  for (const row of changes) {
    if (row.seq <= version) continue;
    const c = JSON.parse(row.payload) as Change;
    switch (c.kind) {
      case "member":
        if (c.role) sql.exec("INSERT OR REPLACE INTO user_orgs(user_id, org_id, role) VALUES (?, ?, ?)", c.userId, orgId, c.role);
        else sql.exec("DELETE FROM user_orgs WHERE user_id = ? AND org_id = ?", c.userId, orgId);
        break;
      case "invite":
        if (c.role) sql.exec("INSERT OR REPLACE INTO invites(email, org_id, invite_id, role, expires) VALUES (?, ?, ?, ?, ?)", c.email, orgId, c.inviteId, c.role, c.expires!);
        else sql.exec("DELETE FROM invites WHERE email = ? AND org_id = ? AND invite_id = ?", c.email, orgId, c.inviteId);
        break;
      case "name":
        sql.exec("UPDATE orgs SET name = ? WHERE id = ?", orgId === KNOWLEDGE_ID ? COMMUNITY_NAME : c.name, orgId);
        break;
    }
    version = row.seq;
  }
  sql.exec("INSERT OR REPLACE INTO org_sync(org_id, seq) VALUES (?, ?)", orgId, version);
}

// 每批只提交一次删除。相同账号在发送期间可能再次收到变更，只确认原来的序号。
export async function flushNotifications(sql: SqlStorage, send: (uid: string) => Promise<boolean>) {
  let after = 0;
  for (;;) {
    const batch = sql.exec<{ seq: number; uid: string }>(
      "SELECT seq, uid FROM notifications WHERE seq > ? ORDER BY seq LIMIT 25", after).toArray();
    if (!batch.length) return;
    after = batch[batch.length - 1].seq;
    const confirmed = await Promise.all(batch.map(async ({ uid, seq }) => {
      try { if (await send(uid)) return seq; }
      catch (e) { console.error("org notify", e); }
      return null;
    }));
    const ids = confirmed.filter(seq => seq !== null);
    if (ids.length) sql.exec(`DELETE FROM notifications WHERE seq IN (${ids.map(() => "?").join(",")})`, ...ids);
  }
}
