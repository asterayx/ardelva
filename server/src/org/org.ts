// 组织（Durable Object，每个组织一个）：成员、组、角色、邀请、策略、组织配置和加密的 Key、审计日志、用量汇总。
// 成员关系以这里为准，变化时回写 Directory 并通知相关成员的 UserAgent。设计见 docs/architecture/organizations.md
//
// 外部请求都经过成员自己的 UserAgent 转发（/api/o/<组织ID>/…）：UserAgent 先校验登录会话，再带上 x-user-* 头（见 stubs.ts）。
// 内部请求（/internal/…）来自 Directory 和 UserAgent。
import { DurableObject } from "cloudflare:workers";
import type { Env, UserConfig } from "../types";
import { emptyConfig } from "../types";
import { applyOps, collections, publicConfig, secretPrefix, type ConfigOp } from "../configsync";
import { SecretBox } from "../secure";
import { randomToken, sha256 } from "../oidc";
import {
  emptyOrgConfig, isAdmin, ORG_ID, ORG_ROLES, roleRank,
  type AuditEntry, type OrgConfig, type OrgGroup, type OrgInfo, type OrgInvite, type OrgInviteLink, type OrgMember,
  type OrgOverlayEntry, type OrgPolicies, type OrgRole, type UsageReport,
} from "./model";
import { call, callerFrom, directoryStub, normEmail, randomId, userAgentStub, type Caller } from "./stubs";
import type { DirectoryUser } from "./directory";

const json = (data: unknown, status = 200) => Response.json(data, { status });
const fail = (error: string, status = 400) => json({ error }, status);

const INVITE_TTL = 14 * 86400_000;
const AUDIT_KEEP = 365 * 86400_000;
const MAX_MEMBERS = 500;
const SECRET_KEY = /^(provider|service|tool|mcp)\.[A-Za-z0-9-]+$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type MemberRow = { user_id: string; email: string | null; name: string | null; role: OrgRole; joined: number; status: string };

class HttpError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

export class Org extends DurableObject<Env> {
  private sql: SqlStorage;
  private dek?: Promise<SecretBox>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS members (user_id TEXT PRIMARY KEY, email TEXT, name TEXT, role TEXT NOT NULL, joined INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'active');
      CREATE TABLE IF NOT EXISTS groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS group_members (group_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (group_id, user_id));
      CREATE TABLE IF NOT EXISTS invites (id TEXT PRIMARY KEY, email TEXT NOT NULL, role TEXT NOT NULL, invited_by TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS invite_links (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, role TEXT NOT NULL, created_by TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL, max_uses INTEGER NOT NULL, uses INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS secrets (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT, detail TEXT);
      CREATE TABLE IF NOT EXISTS usage_daily (day TEXT NOT NULL, user_id TEXT NOT NULL, runs INTEGER NOT NULL, tokens_in INTEGER NOT NULL, tokens_out INTEGER NOT NULL, PRIMARY KEY (day, user_id));
    `);
  }

  // MARK: 基本信息

  private kv(key: string): string | null {
    return this.sql.exec<{ value: string }>("SELECT value FROM kv WHERE key = ?", key).toArray()[0]?.value ?? null;
  }
  private setKV(key: string, value: string) {
    this.sql.exec("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }
  private get id() { return this.kv("id") ?? ""; }
  private get name() { return this.kv("name") ?? ""; }
  private get isDefault() { return this.kv("isDefault") === "1"; }

  private policies(): OrgPolicies {
    const p = JSON.parse(this.kv("policies") ?? "{}") as Partial<OrgPolicies>;
    return {
      // 私有化部署的默认组织：默认只能用组织配置的服务（数据只发到组织指定的服务）
      membersOwnProviders: p.membersOwnProviders ?? (this.isDefault ? "off" : "on"),
      invite: p.invite ?? "members",
    };
  }

  private config(): OrgConfig {
    return { ...emptyOrgConfig(), ...JSON.parse(this.kv("config") ?? "{}") };
  }

  /// 组织的数据密钥（DEK）：随机生成，用 MASTER_KEY 加密后保存。组织的 Key 用它加密（删除组织时销毁它，备份里的密文也解不开）
  private box(): Promise<SecretBox> {
    this.dek ??= (async () => {
      const master = new SecretBox(this.env.MASTER_KEY);
      let sealed = this.kv("dek");
      if (!sealed) {
        sealed = await master.seal(randomToken(32));
        this.setKV("dek", sealed);
      }
      const dek = await master.open(sealed);
      if (!dek) throw new Error("组织密钥解不开（MASTER_KEY 变了？）");
      return new SecretBox(dek);
    })();
    return this.dek;
  }

  private member(userId: string): MemberRow | null {
    return this.sql.exec<MemberRow>("SELECT * FROM members WHERE user_id = ? AND status = 'active'", userId).toArray()[0] ?? null;
  }
  private activeMembers(): MemberRow[] {
    return this.sql.exec<MemberRow>("SELECT * FROM members WHERE status = 'active' ORDER BY joined").toArray();
  }
  private ownerCount(): number {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM members WHERE status = 'active' AND role = 'owner'").one().n;
  }

  private audit(actor: string, action: string, target: string | null = null, detail: string | null = null) {
    this.sql.exec("INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)", Date.now(), actor, action, target, detail);
    if (Math.random() < 0.02) this.sql.exec("DELETE FROM audit WHERE at < ?", Date.now() - AUDIT_KEEP);
  }

  // MARK: 通知

  /// 成员关系变化：回写 Directory
  private async index(userId: string, role: OrgRole | null) {
    await call(directoryStub(this.env), "/internal/index", { orgId: this.id, userId, role });
  }

  /// 通知成员的 UserAgent 重新拉取组织配置（配置、策略、名称、角色变化时）
  private notify(userIds: string[]) {
    const ids = [...new Set(userIds)];
    const run = async () => {
      // 一次最多 10 个并发，200 人约 20 轮
      for (let i = 0; i < ids.length; i += 10) {
        await Promise.all(ids.slice(i, i + 10).map((uid) =>
          userAgentStub(this.env, uid).fetch("https://do/internal/org-changed", {
            method: "POST", headers: { "x-user-id": uid, "content-type": "application/json" }, body: JSON.stringify({ orgId: this.id }),
          }).catch((e) => console.error("org notify", uid, e))));
      }
    };
    this.ctx.waitUntil(run());
  }
  private notifyAll() { this.notify(this.activeMembers().map((m) => m.user_id)); }

  // MARK: 加入

  private async addMember(u: DirectoryUser, role: OrgRole, via: string, actor?: string): Promise<boolean> {
    const cur = this.sql.exec<MemberRow>("SELECT * FROM members WHERE user_id = ?", u.userId).toArray()[0];
    if (cur?.status === "active") return false;
    if (this.activeMembers().length >= MAX_MEMBERS) throw new HttpError("组织成员已达上限", 409);
    this.sql.exec(`INSERT INTO members (user_id, email, name, role, joined, status) VALUES (?, ?, ?, ?, ?, 'active')
      ON CONFLICT(user_id) DO UPDATE SET email = excluded.email, name = excluded.name, role = excluded.role, joined = excluded.joined, status = 'active'`,
    u.userId, u.email ? normEmail(u.email) : null, u.name, role, Date.now());
    this.audit(actor ?? u.userId, "member.join", u.userId, `${role} · ${via}`);
    await this.index(u.userId, role);
    this.notify([u.userId]);
    return true;
  }

  // MARK: 入口

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith("/internal/")) return await this.internal(url.pathname, await req.json<any>().catch(() => ({})));
      const m = /^\/api\/o\/([^/]+)(\/.*)?$/.exec(url.pathname);
      if (!m || !this.id || m[1] !== this.id) return fail("组织不存在", 404);
      const caller = callerFrom(req);
      const me = this.member(caller.userId);
      if (!me) return fail("组织不存在", 404);
      // 顺便更新成员资料（IdP 里改了名字、邮箱）
      if ((caller.email && normEmail(caller.email) !== me.email) || (caller.name && caller.name !== me.name)) {
        this.sql.exec("UPDATE members SET email = COALESCE(?, email), name = COALESCE(?, name) WHERE user_id = ?", caller.email ? normEmail(caller.email) : null, caller.name, caller.userId);
      }
      return await this.route(req, (m[2] ?? "/").replace(/\/+$/, "") || "/", url, caller, me);
    } catch (e) {
      if (!(e instanceof HttpError)) console.error("org", e);
      return fail((e as Error).message, e instanceof HttpError ? e.status : 500);
    }
  }

  private async internal(path: string, b: any): Promise<Response> {
    switch (path) {
      case "/internal/init": {
        if (this.id) return fail("组织已存在", 409);
        if (!ORG_ID.test(String(b.orgId ?? ""))) return fail("组织 ID 无效");
        this.setKV("id", b.orgId);
        this.setKV("name", String(b.name ?? "").slice(0, 80));
        this.setKV("created", String(Date.now()));
        if (b.isDefault) this.setKV("isDefault", "1");
        return json({ ok: true });
      }
      case "/internal/join": {
        // 建组织的人成为 owner（Directory 调用）
        if (!this.id) return fail("组织不存在", 404);
        const role = ORG_ROLES.includes(b.role) ? b.role as OrgRole : "member";
        if (this.activeMembers().length && role === "owner") return fail("组织已有成员", 409);
        await this.addMember(b.user, role, b.via ?? "create");
        if (b.via === "create") this.audit(b.user.userId, "org.create", null, this.name);
        return json({ ok: true });
      }
      case "/internal/join-default": {
        if (!this.id || !this.isDefault) return fail("组织不存在", 404);
        const u = b.user as DirectoryUser;
        const row = this.sql.exec<MemberRow>("SELECT * FROM members WHERE user_id = ?", u.userId).toArray()[0];
        // 被管理员移除过：不自动加回来（管理员可以在成员列表里恢复）
        if (row?.status === "removed") return json({ joined: false });
        const owner = this.env.DEFAULT_ORG_OWNER ? this.env.DEFAULT_ORG_OWNER === u.userId : this.ownerCount() === 0;
        const joined = await this.addMember(u, owner ? "owner" : "member", "default");
        // 返回现在的角色（同一个人的两个请求同时进来时，另一个可能已经把他加进来了）
        return json({ joined, role: this.member(u.userId)?.role ?? null });
      }
      case "/internal/accept": {
        const u = b.user as DirectoryUser;
        const inv = this.sql.exec<{ id: string; email: string; role: OrgRole; expires: number; invited_by: string }>("SELECT * FROM invites WHERE id = ?", String(b.inviteId ?? "")).toArray()[0];
        if (!inv || inv.expires < Date.now()) return fail("邀请已失效", 404);
        if (!u.email || !u.emailVerified || normEmail(u.email) !== inv.email) return fail("这个邀请是发给另一个邮箱的", 403);
        if (b.decline) {
          this.deleteInvite(inv.id, inv.email);
          this.audit(u.userId, "invite.decline", inv.email);
          return json({ ok: true });
        }
        await this.addMember(u, inv.role, "invite", u.userId);
        this.deleteInvite(inv.id, inv.email);
        return json({ ok: true, org: { id: this.id, name: this.name, role: inv.role } });
      }
      case "/internal/link-info": {
        const l = await this.findLink(String(b.token ?? ""));
        return l ? json({ orgId: this.id, orgName: this.name, role: l.role, member: !!this.member(String(b.userId ?? "")) }) : fail("邀请链接无效或已过期", 404);
      }
      case "/internal/join-link": {
        const u = b.user as DirectoryUser;
        const l = await this.findLink(String(b.token ?? ""));
        if (!l) return fail("邀请链接无效或已过期", 404);
        if (this.member(u.userId)) return json({ ok: true, org: { id: this.id, name: this.name, role: this.member(u.userId)!.role } });
        await this.addMember(u, l.role, "link");
        this.sql.exec("UPDATE invite_links SET uses = uses + 1 WHERE id = ?", l.id);
        return json({ ok: true, org: { id: this.id, name: this.name, role: l.role } });
      }
      case "/internal/overlay": {
        const me = this.member(String(b.userId ?? ""));
        if (!me) return json({ entry: null });
        const entry: OrgOverlayEntry = {
          id: this.id, name: this.name, role: me.role,
          ownProviders: this.policies().membersOwnProviders === "on",
          config: this.config(),
          secretKeys: this.sql.exec<{ key: string }>("SELECT key FROM secrets ORDER BY key").toArray().map((r) => r.key),
        };
        return json({ entry });
      }
      case "/internal/secrets": {
        // 成员的 UserAgent 调用模型、服务时用（解密后只在服务器内部传递，不会返回给任何客户端）
        if (!this.member(String(b.userId ?? ""))) return fail("不是组织成员", 403);
        const box = await this.box();
        const values: Record<string, string> = {};
        for (const r of this.sql.exec<{ key: string; value: string }>("SELECT key, value FROM secrets").toArray()) values[r.key] = await box.open(r.value);
        return json({ values });
      }
      case "/internal/usage": {
        const uid = String(b.userId ?? "");
        if (!this.member(uid)) return json({ ok: false });
        const day = new Date().toISOString().slice(0, 10);
        this.sql.exec(`INSERT INTO usage_daily (day, user_id, runs, tokens_in, tokens_out) VALUES (?, ?, 1, ?, ?)
          ON CONFLICT(day, user_id) DO UPDATE SET runs = runs + 1, tokens_in = tokens_in + excluded.tokens_in, tokens_out = tokens_out + excluded.tokens_out`,
        day, uid, Math.max(0, Number(b.inputTokens) || 0), Math.max(0, Number(b.outputTokens) || 0));
        return json({ ok: true });
      }
    }
    return fail("接口不存在", 404);
  }

  private async findLink(token: string) {
    if (!token) return null;
    const hash = await sha256(token);
    const l = this.sql.exec<{ id: string; role: OrgRole; expires: number; max_uses: number; uses: number }>("SELECT * FROM invite_links WHERE token_hash = ?", hash).toArray()[0];
    if (!l || l.expires < Date.now() || (l.max_uses > 0 && l.uses >= l.max_uses)) return null;
    return l;
  }

  private deleteInvite(id: string, email: string) {
    this.sql.exec("DELETE FROM invites WHERE id = ?", id);
    this.ctx.waitUntil(call(directoryStub(this.env), "/internal/invite", { orgId: this.id, email, inviteId: null }).catch((e) => console.error(e)));
  }

  // MARK: API

  private info(me: MemberRow): OrgInfo {
    return {
      id: this.id, name: this.name, created: Number(this.kv("created") ?? 0), role: me.role,
      policies: this.policies(), memberCount: this.activeMembers().length, isDefault: this.isDefault,
    };
  }

  private async route(req: Request, path: string, url: URL, caller: Caller, me: MemberRow): Promise<Response> {
    const m = req.method;
    const seg = path.split("/").filter(Boolean).map(decodeURIComponent);
    const admin = isAdmin(me.role);
    const needAdmin = () => { if (!admin) throw new HttpError("需要组织管理员权限", 403); };
    const body = async <T>() => (await req.json<T>().catch(() => ({} as T)));
    const actor = caller.userId;

    if (path === "/") {
      if (m === "GET") return json(this.info(me));
      if (m === "PATCH") {
        needAdmin();
        const b = await body<{ name?: string }>();
        const name = String(b.name ?? "").trim().slice(0, 80);
        if (!name) return fail("请填写组织名称");
        if (name !== this.name) {
          this.audit(actor, "org.rename", null, `${this.name} → ${name}`);
          this.setKV("name", name);
          await call(directoryStub(this.env), "/internal/org-name", { orgId: this.id, name });
          this.notifyAll();
        }
        return json(this.info(me));
      }
    }

    // 成员
    if (seg[0] === "members") {
      if (seg.length === 1 && m === "GET") {
        const groups = new Map<string, string[]>();
        for (const r of this.sql.exec<{ group_id: string; user_id: string }>("SELECT group_id, user_id FROM group_members").toArray()) {
          groups.set(r.user_id, [...(groups.get(r.user_id) ?? []), r.group_id]);
        }
        const removed = url.searchParams.get("removed") === "1";
        if (removed) needAdmin();
        const rows = this.sql.exec<MemberRow>("SELECT * FROM members WHERE status = ? ORDER BY joined", removed ? "removed" : "active").toArray();
        return json(rows.map((r): OrgMember => ({ userId: r.user_id, email: r.email, name: r.name, role: r.role, joined: r.joined, groups: groups.get(r.user_id) ?? [] })));
      }
      const uid = seg[1] === "me" ? actor : seg[1];
      const target = this.sql.exec<MemberRow>("SELECT * FROM members WHERE user_id = ?", uid ?? "").toArray()[0];
      if (seg.length === 2 && m === "PATCH") {
        // 改角色：只有 owner 能做（任命、撤销管理员，转让 owner）
        if (me.role !== "owner") return fail("只有组织所有者能修改角色", 403);
        const b = await body<{ role?: OrgRole }>();
        if (!target || target.status !== "active") return fail("成员不存在", 404);
        if (!b.role || !ORG_ROLES.includes(b.role)) return fail("角色无效");
        if (target.role === "owner" && b.role !== "owner" && this.ownerCount() <= 1) return fail("组织至少要有一个所有者", 409);
        if (b.role !== target.role) {
          this.sql.exec("UPDATE members SET role = ? WHERE user_id = ?", b.role, uid);
          this.audit(actor, "member.role", uid, `${target.role} → ${b.role}`);
          await this.index(uid, b.role);
          this.notify([uid]);
        }
        return json({ ok: true });
      }
      if (seg.length === 2 && m === "DELETE") {
        if (!target || target.status !== "active") return fail("成员不存在", 404);
        const self = uid === actor;
        if (self) {
          if (this.isDefault) return fail("不能退出部署的默认组织", 409);
        } else {
          needAdmin();
          if (roleRank[target.role] >= roleRank.admin && me.role !== "owner") return fail("只有组织所有者能移除管理员", 403);
        }
        if (target.role === "owner" && this.ownerCount() <= 1) return fail("组织至少要有一个所有者，请先把所有者转给别人", 409);
        this.sql.exec("UPDATE members SET status = 'removed' WHERE user_id = ?", uid);
        this.sql.exec("DELETE FROM group_members WHERE user_id = ?", uid);
        this.audit(actor, self ? "member.leave" : "member.remove", uid, target.email);
        await this.index(uid, null);
        this.notify([uid]);
        return json({ ok: true });
      }
      if (seg.length === 3 && seg[2] === "restore" && m === "POST") {
        needAdmin();
        if (!target || target.status !== "removed") return fail("成员不存在", 404);
        await this.addMember({ userId: uid, email: target.email, emailVerified: false, name: target.name }, "member", "restore", actor);
        return json({ ok: true });
      }
    }

    // 组
    if (seg[0] === "groups") {
      const list = (): OrgGroup[] => {
        const mem = new Map<string, string[]>();
        for (const r of this.sql.exec<{ group_id: string; user_id: string }>("SELECT group_id, user_id FROM group_members").toArray()) mem.set(r.group_id, [...(mem.get(r.group_id) ?? []), r.user_id]);
        return this.sql.exec<{ id: string; name: string }>("SELECT id, name FROM groups ORDER BY name").toArray().map((g) => ({ id: g.id, name: g.name, members: mem.get(g.id) ?? [] }));
      };
      if (seg.length === 1 && m === "GET") return json(list());
      needAdmin();
      if (seg.length === 1 && m === "POST") {
        const name = String((await body<{ name?: string }>()).name ?? "").trim().slice(0, 60);
        if (!name) return fail("请填写组名");
        if (this.sql.exec("SELECT 1 FROM groups WHERE name = ?", name).toArray().length) return fail("已经有同名的组", 409);
        const id = randomId("g-", 12);
        this.sql.exec("INSERT INTO groups (id, name, created) VALUES (?, ?, ?)", id, name, Date.now());
        this.audit(actor, "group.create", id, name);
        return json(list().find((g) => g.id === id));
      }
      const g = this.sql.exec<{ id: string; name: string }>("SELECT id, name FROM groups WHERE id = ?", seg[1] ?? "").toArray()[0];
      if (!g) return fail("组不存在", 404);
      if (seg.length === 2 && m === "PATCH") {
        const name = String((await body<{ name?: string }>()).name ?? "").trim().slice(0, 60);
        if (!name) return fail("请填写组名");
        if (this.sql.exec("SELECT 1 FROM groups WHERE name = ? AND id != ?", name, g.id).toArray().length) return fail("已经有同名的组", 409);
        this.sql.exec("UPDATE groups SET name = ? WHERE id = ?", name, g.id);
        this.audit(actor, "group.rename", g.id, `${g.name} → ${name}`);
        return json({ ok: true });
      }
      if (seg.length === 2 && m === "DELETE") {
        this.sql.exec("DELETE FROM groups WHERE id = ?", g.id);
        this.sql.exec("DELETE FROM group_members WHERE group_id = ?", g.id);
        this.audit(actor, "group.delete", g.id, g.name);
        return json({ ok: true });
      }
      if (seg.length === 3 && seg[2] === "members" && m === "PUT") {
        const ids = (await body<{ userIds?: string[] }>()).userIds;
        if (!Array.isArray(ids)) return fail("缺少 userIds");
        const valid = [...new Set(ids.map(String))].filter((u) => this.member(u));
        this.sql.exec("DELETE FROM group_members WHERE group_id = ?", g.id);
        for (const u of valid) this.sql.exec("INSERT INTO group_members (group_id, user_id) VALUES (?, ?)", g.id, u);
        this.audit(actor, "group.members", g.id, `${g.name}：${valid.length}`);
        return json({ ok: true });
      }
    }

    // 邀请（按邮箱）
    if (seg[0] === "invites") {
      const canInvite = admin || this.policies().invite === "members";
      if (seg.length === 1 && m === "GET") {
        if (!canInvite) return fail("需要组织管理员权限", 403);
        this.sql.exec("DELETE FROM invites WHERE expires < ?", Date.now());
        return json(this.sql.exec<{ id: string; email: string; role: OrgRole; invited_by: string; created: number; expires: number }>("SELECT * FROM invites ORDER BY created DESC").toArray()
          .map((r): OrgInvite => ({ id: r.id, email: r.email, role: r.role, invitedBy: r.invited_by, created: r.created, expires: r.expires })));
      }
      if (seg.length === 1 && m === "POST") {
        if (!canInvite) return fail("需要组织管理员权限", 403);
        const b = await body<{ emails?: string[]; role?: OrgRole }>();
        const role: OrgRole = b.role && ORG_ROLES.includes(b.role) ? b.role : "member";
        if (role !== "member" && !admin) return fail("只有管理员能邀请管理员", 403);
        if (role === "owner" && me.role !== "owner") return fail("只有组织所有者能邀请所有者", 403);
        const emails = [...new Set((b.emails ?? []).map(normEmail).filter(Boolean))];
        if (!emails.length) return fail("请填写邮箱");
        const bad = emails.filter((e) => !EMAIL.test(e));
        if (bad.length) return fail(`邮箱格式不对：${bad.join("、")}`);
        if (emails.length > 200) return fail("一次最多邀请 200 个邮箱");
        const memberEmails = new Set(this.activeMembers().map((x) => x.email).filter(Boolean));
        const out: string[] = [];
        for (const email of emails) {
          if (memberEmails.has(email)) continue;
          const id = randomId("i-", 16);
          const expires = Date.now() + INVITE_TTL;
          this.sql.exec("DELETE FROM invites WHERE email = ?", email);
          this.sql.exec("INSERT INTO invites (id, email, role, invited_by, created, expires) VALUES (?, ?, ?, ?, ?, ?)", id, email, role, actor, Date.now(), expires);
          await call(directoryStub(this.env), "/internal/invite", { orgId: this.id, email, inviteId: id, role, expires });
          this.audit(actor, "invite.create", email, role);
          out.push(email);
        }
        return json({ invited: out, skipped: emails.filter((e) => !out.includes(e)) });
      }
      if (seg.length === 2 && m === "DELETE") {
        const inv = this.sql.exec<{ id: string; email: string; invited_by: string }>("SELECT * FROM invites WHERE id = ?", seg[1]).toArray()[0];
        if (!inv) return fail("邀请不存在", 404);
        if (!admin && inv.invited_by !== actor) return fail("需要组织管理员权限", 403);
        this.deleteInvite(inv.id, inv.email);
        this.audit(actor, "invite.revoke", inv.email);
        return json({ ok: true });
      }
    }

    // 邀请链接（只有管理员能建）
    if (seg[0] === "invite-links") {
      needAdmin();
      if (seg.length === 1 && m === "GET") {
        return json(this.sql.exec<{ id: string; role: OrgRole; created_by: string; created: number; expires: number; max_uses: number; uses: number }>("SELECT * FROM invite_links ORDER BY created DESC").toArray()
          .map((r): OrgInviteLink => ({ id: r.id, role: r.role, createdBy: r.created_by, created: r.created, expires: r.expires, maxUses: r.max_uses, uses: r.uses })));
      }
      if (seg.length === 1 && m === "POST") {
        const b = await body<{ role?: OrgRole; days?: number; maxUses?: number }>();
        const role: OrgRole = b.role === "admin" && me.role === "owner" ? "admin" : "member";
        const days = Math.min(90, Math.max(1, Number(b.days) || 7));
        const maxUses = Math.min(1000, Math.max(0, Math.floor(Number(b.maxUses) || 0)));
        const token = randomToken(24);
        const id = randomId("l-", 12);
        this.sql.exec("INSERT INTO invite_links (id, token_hash, role, created_by, created, expires, max_uses) VALUES (?, ?, ?, ?, ?, ?, ?)",
          id, await sha256(token), role, actor, Date.now(), Date.now() + days * 86400_000, maxUses);
        this.audit(actor, "link.create", id, `${role} · ${days}d${maxUses ? ` · ${maxUses}` : ""}`);
        // 链接只在建立时返回一次（服务器只存哈希）
        return json({ id, code: `${this.id}.${token}` });
      }
      if (seg.length === 2 && m === "DELETE") {
        this.sql.exec("DELETE FROM invite_links WHERE id = ?", seg[1]);
        this.audit(actor, "link.revoke", seg[1]);
        return json({ ok: true });
      }
    }

    // 组织配置：模型服务商、外部服务、工具、MCP（和个人配置一样的编辑方式；密钥只写不读）
    if (seg[0] === "config") {
      const state = () => ({
        config: publicConfig(this.asUserConfig(this.config())),
        rev: Number(this.kv("configRev") ?? 0),
        secretKeys: this.sql.exec<{ key: string }>("SELECT key FROM secrets ORDER BY key").toArray().map((r) => r.key),
      });
      if (seg.length === 1 && m === "GET") { needAdmin(); return json(state()); }
      if (seg.length === 2 && seg[1] === "ops" && m === "POST") {
        needAdmin();
        const b = await body<{ ops?: ConfigOp[]; secrets?: Record<string, string> }>();
        const ops = (Array.isArray(b.ops) ? b.ops : []).filter((o) => o?.op !== "settings");
        const before = this.config();
        const r = applyOps(this.asUserConfig(before), ops);
        if (r.errors.length) return fail(r.errors.join("；"));
        const next: OrgConfig = {
          providers: r.config.providers.map(strip), services: r.config.services.map(strip),
          customTools: r.config.customTools.map(strip), mcpServers: r.config.mcpServers.map(strip),
          selectedProviderID: r.config.selectedProviderID ?? null, activeServiceIDs: r.config.activeServiceIDs,
        };
        this.setKV("config", JSON.stringify(next));
        const box = await this.box();
        for (const k of r.deletedSecrets) this.sql.exec("DELETE FROM secrets WHERE key = ?", k);
        const changedKeys: string[] = [];
        for (const [k, v] of Object.entries(b.secrets ?? {})) {
          if (!SECRET_KEY.test(k)) continue;
          if (v) this.sql.exec("INSERT INTO secrets (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", k, await box.seal(v));
          else this.sql.exec("DELETE FROM secrets WHERE key = ?", k);
          changedKeys.push(k);
        }
        this.setKV("configRev", String(Number(this.kv("configRev") ?? 0) + 1));
        this.audit(actor, "config.change", null, describeConfigChange(before, next, changedKeys));
        this.notifyAll();
        return json(state());
      }
    }

    if (path === "/policies" && m === "PUT") {
      needAdmin();
      const b = await body<Partial<OrgPolicies>>();
      const cur = this.policies();
      const next: OrgPolicies = {
        membersOwnProviders: b.membersOwnProviders === "off" || b.membersOwnProviders === "on" ? b.membersOwnProviders : cur.membersOwnProviders,
        invite: b.invite === "admins" || b.invite === "members" ? b.invite : cur.invite,
      };
      this.setKV("policies", JSON.stringify(next));
      const changes = (Object.keys(next) as (keyof OrgPolicies)[]).filter((k) => next[k] !== cur[k]).map((k) => `${k}: ${cur[k]} → ${next[k]}`);
      if (changes.length) {
        this.audit(actor, "policy.change", null, changes.join("；"));
        if (next.membersOwnProviders !== cur.membersOwnProviders) this.notifyAll();
      }
      return json(this.info(me));
    }

    if (path === "/audit" && m === "GET") {
      needAdmin();
      const before = Number(url.searchParams.get("before")) || Number.MAX_SAFE_INTEGER;
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 50));
      return json(this.auditRows(before, limit));
    }
    if (path === "/audit.csv" && m === "GET") {
      needAdmin();
      const rows = this.auditRows(Number.MAX_SAFE_INTEGER, 100_000);
      const q = (s: string | null) => `"${(s ?? "").replace(/"/g, '""')}"`;
      const lines = ["time,actor,actor_name,action,target,target_name,detail", ...rows.map((r) => [new Date(r.at).toISOString(), q(r.actor), q(r.actorName), r.action, q(r.target), q(r.targetName), q(r.detail)].join(","))];
      this.audit(actor, "audit.export");
      return new Response("﻿" + lines.join("\n"), { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="audit-${this.id}.csv"` } });
    }

    if (path === "/usage" && m === "GET") {
      needAdmin();
      return json(this.usage(Math.min(366, Math.max(1, Number(url.searchParams.get("days")) || 30))));
    }

    return fail("接口不存在", 404);
  }

  private asUserConfig(c: OrgConfig): UserConfig {
    return { ...emptyConfig(), providers: c.providers, services: c.services, customTools: c.customTools, mcpServers: c.mcpServers, selectedProviderID: c.selectedProviderID ?? null, activeServiceIDs: { ...c.activeServiceIDs } };
  }

  private auditRows(before: number, limit: number): AuditEntry[] {
    const names = new Map(this.sql.exec<{ user_id: string; name: string | null; email: string | null }>("SELECT user_id, name, email FROM members").toArray().map((r) => [r.user_id, r.name ?? r.email]));
    return this.sql.exec<{ seq: number; at: number; actor: string; action: string; target: string | null; detail: string | null }>(
      "SELECT * FROM audit WHERE seq < ? ORDER BY seq DESC LIMIT ?", before, limit,
    ).toArray().map((r) => ({ seq: r.seq, at: r.at, actor: r.actor, actorName: names.get(r.actor) ?? null, action: r.action, target: r.target, targetName: r.target ? names.get(r.target) ?? null : null, detail: r.detail }));
  }

  private usage(days: number): UsageReport {
    const since = new Date(Date.now() - (days - 1) * 86400_000).toISOString().slice(0, 10);
    const people = new Map(this.sql.exec<{ user_id: string; name: string | null; email: string | null }>("SELECT user_id, name, email FROM members").toArray().map((r) => [r.user_id, r]));
    const byUser = this.sql.exec<{ user_id: string; runs: number; i: number; o: number }>(
      "SELECT user_id, SUM(runs) AS runs, SUM(tokens_in) AS i, SUM(tokens_out) AS o FROM usage_daily WHERE day >= ? GROUP BY user_id ORDER BY i + o DESC", since,
    ).toArray().map((r) => ({ userId: r.user_id, name: people.get(r.user_id)?.name ?? null, email: people.get(r.user_id)?.email ?? null, runs: r.runs, inputTokens: r.i, outputTokens: r.o }));
    const byDay = this.sql.exec<{ day: string; runs: number; i: number; o: number }>(
      "SELECT day, SUM(runs) AS runs, SUM(tokens_in) AS i, SUM(tokens_out) AS o FROM usage_daily WHERE day >= ? GROUP BY day ORDER BY day", since,
    ).toArray().map((r) => ({ day: r.day, runs: r.runs, inputTokens: r.i, outputTokens: r.o }));
    const total = byUser.reduce((a, r) => ({ runs: a.runs + r.runs, inputTokens: a.inputTokens + r.inputTokens, outputTokens: a.outputTokens + r.outputTokens }), { runs: 0, inputTokens: 0, outputTokens: 0 });
    return { days, total, byUser, byDay };
  }
}

/// 组织配置里不存 managedBy（那是叠加到成员配置时加的）
function strip<T extends { managedBy?: unknown }>(x: T): T {
  const { managedBy: _m, ...rest } = x;
  return rest as T;
}

/// 审计日志里配置变化的说明：哪些条目加了、删了、改了，哪些 Key 改了（不记内容）
function describeConfigChange(a: OrgConfig, b: OrgConfig, keys: string[]): string {
  const out: string[] = [];
  for (const coll of collections) {
    const before = new Map((a[coll] as { id: string; name: string }[]).map((x) => [x.id, x]));
    const after = new Map((b[coll] as { id: string; name: string }[]).map((x) => [x.id, x]));
    for (const [id, x] of after) {
      if (!before.has(id)) out.push(`+${coll}:${x.name}`);
      else if (JSON.stringify(before.get(id)) !== JSON.stringify(x)) out.push(`~${coll}:${x.name}`);
    }
    for (const [id, x] of before) if (!after.has(id)) out.push(`-${coll}:${x.name}`);
  }
  if ((a.selectedProviderID ?? null) !== (b.selectedProviderID ?? null)) out.push("default provider");
  if (JSON.stringify(a.activeServiceIDs) !== JSON.stringify(b.activeServiceIDs)) out.push("default services");
  const names = new Map<string, string>(collections.flatMap((c) => (b[c] as { id: string; name: string }[]).map((x) => [`${secretPrefix[c]}.${x.id}`, x.name] as [string, string])));
  for (const k of keys) out.push(`key:${names.get(k) ?? k}`);
  return out.join("；") || "—";
}
