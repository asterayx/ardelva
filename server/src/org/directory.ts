// 全局目录（Durable Object，全局一个）：用户属于哪些组织、发给某个邮箱的邀请、组织名称。
// 只是索引：成员关系以各组织的 Org 为准（Org 增删成员后回写这里）。只在登录、打开组织列表、建组织时访问

import { KNOWLEDGE_ID, COMMUNITY_NAME, KNOWLEDGE_NAME } from "./model";
import { communityEnabled, knowledgeAdmin, reservedName } from "./knowledgeOrg";
import { isDemoVisitor } from "./demoRead";
import { canCreateOrg, spacesEnabled } from "./deployment";
import { applyChanges } from "./sync";
import { DurableObject } from "../platform/objects";
import type { Env } from "../types";
import type { OrgRole, OrgSummary, PendingInvite } from "./model";
import { call, normEmail, orgStub, randomId } from "./stubs";

const json = (data: unknown, status = 200) => Response.json(data, { status });
const RESERVED_HANDLES = new Set([
  "admin", "api", "app", "auth", "blog", "docs", "help", "home", "index",
  "l", "b", "d", "f", "c", "s", "og", "org", "settings", "static", "assets",
  "www", "support", "about", "login", "logout", "register", "new", "edit",
  "share", "shares", "ardelva",
]);

export interface DirectoryUser { userId: string; email: string | null; emailVerified: boolean; name: string | null }

export class Directory extends DurableObject<Env> {
  private sql: SqlStorage;
  private creatingDefault?: Promise<string>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS org_sync (org_id TEXT PRIMARY KEY, seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS users (user_id TEXT PRIMARY KEY, email TEXT, email_verified INTEGER NOT NULL DEFAULT 0, name TEXT, updated INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS users_email ON users(email);
      CREATE TABLE IF NOT EXISTS orgs (id TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS user_orgs (user_id TEXT NOT NULL, org_id TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY (user_id, org_id));
      CREATE INDEX IF NOT EXISTS user_orgs_org ON user_orgs(org_id);
      CREATE TABLE IF NOT EXISTS invites (email TEXT NOT NULL, org_id TEXT NOT NULL, invite_id TEXT NOT NULL, role TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY (email, org_id));
      CREATE TABLE IF NOT EXISTS example_orgs(org_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS creations(user_id TEXT, request_id TEXT, name TEXT, org_id TEXT, created INTEGER,
        PRIMARY KEY(user_id, request_id));
      CREATE TABLE IF NOT EXISTS published_sites (
        kind TEXT NOT NULL, handle TEXT NOT NULL, user_id TEXT NOT NULL, address TEXT NOT NULL, updated INTEGER NOT NULL,
        PRIMARY KEY (kind, handle)
      );
      CREATE INDEX IF NOT EXISTS published_sites_owner ON published_sites(kind, user_id);
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    this.sql.exec("UPDATE orgs SET name=? WHERE id=? AND name=?", COMMUNITY_NAME, KNOWLEDGE_ID, KNOWLEDGE_NAME);
    this.sql.exec("UPDATE creations SET name=? WHERE org_id=? AND name=?", JSON.stringify([COMMUNITY_NAME,false]), KNOWLEDGE_ID, JSON.stringify([KNOWLEDGE_NAME,false]));
  }

  // Only an explicitly authorized founder may reserve the instance. Persist the
  // reservation before the first RPC so retries after interruption reuse the same Org.
  private knowledgeCreator(uid: string) {
    return this.env.ORG_CREATE?.trim().toLowerCase() === "allowlist" && canCreateOrg(this.env, uid)
      && spacesEnabled(this.env) && this.env.DEMO_SSO !== "on";
  }

  private canStart(uid: string) {
    if (!canCreateOrg(this.env, uid)) return false;
    if (this.env.ORG_SINGLE !== "on") return true;
    if (this.sql.exec("SELECT 1 FROM kv WHERE key='knowledge'").toArray().length) return false;
    if (this.env.DEFAULT_ORG?.trim() || this.env.ORG_CREATE !== "allowlist") return false;
    const r = this.sql.exec<{value:string}>("SELECT value FROM kv WHERE key='founder'").toArray()[0];
    if (r) return JSON.parse(r.value).uid === uid;
    return !this.sql.exec("SELECT 1 FROM orgs LIMIT 1").toArray().length;
  }

  async fetch(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    const b = await req.json<any>().catch(() => ({}));
    try {
      // Both public routes use the reserved deployment-admin path in multi-org mode.
      // Preserve legacy reservations and their original owner on upgrades.
      const curated = path === "/internal/knowledge" && this.env.ORG_SINGLE !== "on" &&
        !this.sql.exec("SELECT 1 FROM kv WHERE key='knowledge'").toArray().length;
      switch (curated ? "/internal/create-org" : path) {
        // 登录 / 打开组织列表：记下资料，加入默认组织，返回所在组织和待处理的邀请
        case "/internal/demo-company": {
          if (this.sql.exec("SELECT 1 FROM kv WHERE key='knowledge'").toArray().length) return json({},404);
          if(this.env.DEMO_SSO!=="on" || this.env.ORG_SINGLE!=="on")return json({},404);
          const rows=this.sql.exec("SELECT id,name FROM orgs LIMIT 2").toArray();
          return rows.length===1 ? json(rows[0]) : json({error:"演示组织尚未就绪"},503);
        }
        case "/internal/ensure-demo-member": {
          if (this.env.DEMO_SSO !== "on" || this.env.ORG_SINGLE !== "on") return json({}, 404);
          const rawUser = b.user as DirectoryUser | undefined;
          if (!rawUser?.userId || !isDemoVisitor(this.env, rawUser.userId)) return json({ error: "无效请求" }, 403);
          const rows = this.sql.exec<{ id: string; name: string }>("SELECT id, name FROM orgs LIMIT 2").toArray();
          if (rows.length !== 1) return json({ error: "演示组织尚未就绪" }, 503);
          const org = rows[0];
          const prev = this.sql.exec<{ email: string | null; name: string | null }>(
            "SELECT email, name FROM users WHERE user_id = ?", rawUser.userId,
          ).toArray()[0];
          const u = this.saveUser(rawUser);
          const existing = this.sql.exec<{ role: OrgRole }>(
            "SELECT role FROM user_orgs WHERE user_id = ? AND org_id = ?", u.userId, org.id,
          ).toArray()[0];
          const profileChanged = !prev || prev.name !== u.name || prev.email !== u.email;
          if (existing && !profileChanged) {
            return json({ id: org.id, name: org.name, role: existing.role, joined: true });
          }
          const res = await call<{ joined: boolean; role: OrgRole | null }>(
            orgStub(this.env, org.id),
            "/internal/join-demo-member",
            { user: u },
          );
          return json({ id: org.id, name: org.name, role: res.role, joined: res.joined });
        }
        case "/internal/me": {
          const u = this.saveUser(b.user as DirectoryUser);
          await this.ensureDefault(u);
          const canInitializeKnowledge = this.env.ORG_SINGLE === "on" && this.knowledgeCreator(u.userId) && this.canStart(u.userId) &&
            !this.sql.exec("SELECT 1 FROM kv WHERE key='knowledge' OR (key='founder' AND ?=1)", +(this.env.ORG_SINGLE==="on")).toArray().length;
          const orgs = this.orgsOf(u.userId);
          // Advertise only a provisioned Community. No other organization's
          // name, membership or identity settings are disclosed here.
          const communityAvailable = communityEnabled(this.env) && !orgs.some(o => o.id === KNOWLEDGE_ID) &&
            !!this.sql.exec("SELECT 1 FROM user_orgs WHERE org_id=? AND role='owner' LIMIT 1", KNOWLEDGE_ID).toArray().length;
          return json({ canInitializeKnowledge, ...(communityAvailable && {communityAvailable}), orgs, invites: this.invitesFor(u), single: this.env.ORG_SINGLE === "on", canCreate: this.canStart(u.userId),
            canCreateKnowledge: knowledgeAdmin(this.env, u.userId) &&
              !this.sql.exec("SELECT 1 FROM kv WHERE key='knowledge'").toArray().length &&
              !this.sql.exec("SELECT 1 FROM user_orgs WHERE org_id=?", KNOWLEDGE_ID).toArray().length, spacesEnabled: spacesEnabled(this.env) });
        }
        case "/internal/search-orgs":
          return json({orgs:this.orgsOf(String(b.userId ?? "")).map(({id})=>({id}))});
        case "/internal/orgs-of":
          return json({ orgs: this.orgsOf(String(b.userId ?? ""), true) });
        case "/internal/knowledge": {
          const uid = b.user?.userId;
          if (!uid || !this.knowledgeCreator(uid))
            return json({error:"需要指定组织创建者并启用团队空间，关闭访客演示"},403);
          const single = this.env.ORG_SINGLE === "on";
          const name = "Ardelva Knowledge";
          const prior = this.sql.exec<{value:string}>("SELECT value FROM kv WHERE key='knowledge'").toArray()[0];
          const lock = prior ? JSON.parse(prior.value) : {id:randomId("o-"),uid};
          if (single && (this.env.DEFAULT_ORG?.trim() ||
              this.sql.exec("SELECT 1 FROM kv WHERE key='founder' UNION ALL SELECT 1 FROM orgs WHERE id<>? LIMIT 1",lock.id).toArray().length))
            return json({error:"单组织实例已占用，请使用独立实例或已启用多组织的部署"},409);
          if (lock.uid !== uid) return json({error:"请使用原初始化账号"},403);
          if (!prior) this.sql.exec("INSERT INTO kv VALUES('knowledge',?)",JSON.stringify(lock));
          const user = this.saveUser(b.user);
          if (!this.sql.exec("SELECT 1 FROM orgs WHERE id=?",lock.id).toArray().length)
            await this.createOrg(name,false,lock.id);
          await call(orgStub(this.env,lock.id),"/internal/join",{user,role:"owner",via:"create",knowledge:true});
          return json({org:{id:lock.id,name,role:"owner"}});
        }
        case "/internal/create-org": {
          const knowledge = curated || b.knowledge === true;
          if (knowledge ? !knowledgeAdmin(this.env, b.user?.userId) : !this.canStart(b.user?.userId)) return json({ error: "这个部署不允许新建组织" }, 403);
          const name = knowledge ? COMMUNITY_NAME : String(b.name ?? "").trim().slice(0, 80);
          if (!name) return json({ error: "请填写组织名称" }, 400);
          const example = b.example === true;
          if (knowledge && example || !knowledge && reservedName(name)) return json({error:"此名称由部署管理员保留"},403);
          if (knowledge && this.sql.exec("SELECT 1 FROM kv WHERE key='knowledge'").toArray().length)
            return json({error:"请复用现有知识组织"},409);
          if (knowledge && this.sql.exec<{id:string;name:string}>("SELECT id,name FROM orgs").toArray()
              .some(o => o.id !== KNOWLEDGE_ID && reservedName(o.name))) return json({error:"已存在同名组织，请先更名"},409);
          const single = this.env.ORG_SINGLE === "on";
          if (single && example) return json({error:"企业实例只能创建正式组织"},409);
          if (example && !spacesEnabled(this.env)) return json({error:"团队空间已暂停"}, 409);
          const signature = JSON.stringify([name, example]);
          const u = this.saveUser(b.user as DirectoryUser);
          const requestId = String(b.requestId ?? "");
          if (requestId && !/^[a-f0-9-]{36}$/i.test(requestId)) return json({ error: "无效请求" }, 400);
          this.sql.exec("DELETE FROM creations WHERE created < ?", Date.now() - 86400_000);
          const prior = requestId ? this.sql.exec<{name: string; org_id: string}>(
            "SELECT name, org_id FROM creations WHERE user_id=? AND request_id=?", u.userId, requestId).toArray()[0] : undefined;
          if (prior && prior.name !== signature) return json({error:"无效请求"},409);
          let id = prior?.org_id ?? (knowledge ? KNOWLEDGE_ID : randomId("o-"));
          if (single) {
            const r = this.sql.exec<{value:string}>("SELECT value FROM kv WHERE key='founder'").toArray()[0];
            if (r) {
              const lock = JSON.parse(r.value);
              if (lock.uid !== u.userId || lock.name !== name) return json({error:"组织正在初始化，请使用原名称重试"},409);
              id = lock.id;
            } else this.sql.exec("INSERT INTO kv VALUES('founder',?)",JSON.stringify({id,name,uid:u.userId}));
          }
          if (requestId && !prior) this.sql.exec("INSERT INTO creations VALUES(?,?,?,?,?)", u.userId, requestId, signature, id, Date.now());
          if (!this.sql.exec("SELECT 1 FROM orgs WHERE id=?", id).toArray().length) await this.createOrg(name, false, id);

          // Never offer a sample organization as a destination for personal links.
          if (example) this.sql.exec("INSERT OR IGNORE INTO example_orgs VALUES(?)", id);
          await call(orgStub(this.env, id), "/internal/join", { user: u, role: "owner", via: "create", example });
          if (single) this.sql.exec("DELETE FROM kv WHERE key='founder'");
          return json({ org: { id, name, role: "owner" } satisfies OrgSummary });
        }
        // 以下由 Org 调用
        case "/internal/sync":
          this.ctx.storage.transactionSync(() => applyChanges(this.sql, b.orgId, b.changes));
          return json({ ok: true });
        // 个人站点（博客 / 未来文档）短名全局唯一映射
        case "/internal/site-claim": {
          const kind = String(b.kind ?? "").trim().toLowerCase();
          const handle = String(b.handle ?? "").trim().toLowerCase();
          const userId = String(b.userId ?? "").trim();
          const address = String(b.address ?? "").trim();
          if (!/^[a-z]{2,16}$/.test(kind) || !userId || !/^[0-9a-f]{64}$/.test(address)) {
            return json({ error: "无效请求" }, 400);
          }
          if (!/^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/.test(handle) || handle.includes("--") || RESERVED_HANDLES.has(handle)) {
            return json({ error: "站点短名需为 3 至 32 位小写字母、数字或连字符，且不能使用保留词" }, 400);
          }
          const ok = this.ctx.storage.transactionSync(() => {
            const existing = this.sql.exec<{ user_id: string }>(
              "SELECT user_id FROM published_sites WHERE kind = ? AND handle = ?",
              kind,
              handle,
            ).toArray()[0];
            if (existing && existing.user_id !== userId) return false;
            this.sql.exec("DELETE FROM published_sites WHERE kind = ? AND user_id = ? AND handle != ?", kind, userId, handle);
            this.sql.exec(
              "INSERT INTO published_sites (kind, handle, user_id, address, updated) VALUES (?, ?, ?, ?, ?) ON CONFLICT(kind, handle) DO UPDATE SET address = excluded.address, updated = excluded.updated",
              kind,
              handle,
              userId,
              address,
              Date.now(),
            );
            return true;
          });
          if (!ok) return json({ error: "这个地址已被占用，请换一个短名" }, 409);
          return json({ handle });
        }
        case "/internal/site-resolve": {
          const kind = String(b.kind ?? "").trim().toLowerCase();
          const handle = String(b.handle ?? "").trim().toLowerCase();
          if (!kind || !handle) return json({ error: "站点不存在" }, 404);
          const row = this.sql.exec<{ address: string; user_id: string }>(
            "SELECT address, user_id FROM published_sites WHERE kind = ? AND handle = ?",
            kind,
            handle,
          ).toArray()[0];
          return row ? json({ address: row.address, userId: row.user_id }) : json({ error: "站点不存在" }, 404);
        }
      }
      return json({ error: "接口不存在" }, 404);
    } catch (e) {
      console.error("directory", e);
      return json({ error: (e as Error).message }, (e as { status?: number }).status ?? 500);
    }
  }

  private saveUser(u: DirectoryUser): DirectoryUser {
    if (!u?.userId) throw Object.assign(new Error("缺少用户"), { status: 400 });
    const email = u.email ? normEmail(u.email) : null;
    // UserAgent 从持久化资料构造调用者。IdP 收回邮箱时，不再沿用旧地址的邀请权限。
    const old = this.sql.exec<{ email: string | null; email_verified: number; name: string | null }>("SELECT email, email_verified, name FROM users WHERE user_id = ?", u.userId).toArray()[0];
    const out: DirectoryUser = {
      userId: u.userId,
      email,
      emailVerified: !!email && !!u.emailVerified,
      name: u.name ?? old?.name ?? null,
    };
    if (old && old.email === out.email && !!old.email_verified === out.emailVerified && old.name === out.name) return out;
    this.sql.exec("INSERT INTO users (user_id, email, email_verified, name, updated) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET email = excluded.email, email_verified = excluded.email_verified, name = excluded.name, updated = excluded.updated",
      out.userId, out.email, out.emailVerified ? 1 : 0, out.name, Date.now());
    return out;
  }

  private orgsOf(userId: string, forSharing = false): OrgSummary[] {
    return this.sql.exec<{ id: string; name: string; role: OrgRole }>(
      "SELECT o.id, o.name, u.role FROM user_orgs u JOIN orgs o ON o.id = u.org_id WHERE u.user_id = ? AND (?=0 OR NOT EXISTS (SELECT 1 FROM example_orgs WHERE org_id=o.id)) ORDER BY o.created", userId, +forSharing,
    ).toArray().map((r) => ({ id: r.id, name: r.name, role: r.role }));
  }

  /// 只给 IdP 确认过的邮箱看邀请（防止有人在 IdP 里填别人的邮箱）
  private invitesFor(u: DirectoryUser): PendingInvite[] {
    if (!u.email || !u.emailVerified) return [];
    return this.sql.exec<{ org_id: string; name: string; invite_id: string; role: OrgRole; expires: number }>(
      `SELECT i.org_id, o.name, i.invite_id, i.role, i.expires FROM invites i JOIN orgs o ON o.id = i.org_id
       WHERE i.email = ? AND i.expires > ? AND i.org_id NOT IN (SELECT org_id FROM user_orgs WHERE user_id = ?)`, u.email, Date.now(), u.userId,
    ).toArray().map((r) => ({ orgId: r.org_id, orgName: r.name, inviteId: r.invite_id, role: r.role, expires: r.expires }));
  }

  private async createOrg(name: string, isDefault: boolean, id = randomId("o-")): Promise<string> {
    await call(orgStub(this.env, id), "/internal/init", { orgId: id, name, isDefault });
    this.sql.exec("INSERT OR IGNORE INTO orgs (id, name, created) VALUES (?, ?, ?)", id, name, Date.now());
    return id;
  }

  /// 私有化部署的默认组织（DEFAULT_ORG）：第一次用到时建好；能登录的人自动加入（被移除的人不会自动回来，由 Org 判断）
  private async ensureDefault(u: DirectoryUser) {
    const name = (this.env.DEFAULT_ORG ?? "").trim();
    if (!name) return;
    let id = this.sql.exec<{ value: string }>("SELECT value FROM kv WHERE key = 'defaultOrg'").toArray()[0]?.value;
    if (!id) {
      // 等待建组织时别的请求可能也进来：只建一次
      this.creatingDefault ??= this.createOrg(name.slice(0, 80), true).then((x) => {
        this.sql.exec("INSERT OR REPLACE INTO kv (key, value) VALUES ('defaultOrg', ?)", x);
        return x;
      }).finally(() => { this.creatingDefault = undefined; });
      id = await this.creatingDefault;
    }
    const existing = this.sql.exec<{role: string}>("SELECT role FROM user_orgs WHERE user_id = ? AND org_id = ?", u.userId, id).toArray()[0];
    if (existing && (existing.role === "owner" || u.userId !== this.env.DEFAULT_ORG_OWNER)) return;
    await call(orgStub(this.env, id), "/internal/join-default", { user: u });
  }
}
