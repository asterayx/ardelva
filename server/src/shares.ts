import { randomToken, sha256 } from "./oidc";
import { call, directoryStub, orgsEnabled, orgStub } from "./org/stubs";
import type { OrgSummary } from "./org/model";
import type { Env } from "./types";
import type { Store } from "./store";
import type { NotesService } from "./notes";
import { baseName } from "./notes/paths";
import { chatContent, noteContent, validMode, type ShareContent, type ShareKind, type ShareMeta } from "./shareContent";

const response = (value: unknown, status = 200) => Response.json(value, {
  status, headers: { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" },
});
const fail = (error: string, status = 400) => response({ error }, status);
const gone = () => fail("分享链接不存在或已失效", 404);
const cols = "id, kind, source, mode, title, org, public, version, updated";
type Row = Omit<ShareMeta, "public" | "inactive"> & { public: number };
const meta = (r: Row): ShareMeta => ({ ...r, public: !!r.public });
export const publicLinks = (env: Env) => env.ALLOW_PUBLIC_LINKS === "1" ||
  (env.ALLOW_PUBLIC_LINKS == null && !env.DEFAULT_ORG && env.SELFHOSTED !== "1");

// 公共入口始终以匿名身份读取。组织链接从已验证会话的 UserAgent 转发，不接受客户端声明的身份。
export const validShareKey = (key: unknown): key is string =>
  typeof key === "string" && /^[0-9a-f]{64}\.[A-Za-z0-9_-]{43}$/.test(key);

export async function openShare(env: Env, key: unknown, viewer?: string): Promise<Response> {
  if (!validShareKey(key)) return gone();
  const [address, token] = key.split(".");
  let id: DurableObjectId;
  try { id = env.USER.idFromString(address); } catch { return gone(); }
  return env.USER.get(id).fetch("https://do/internal/open-link", {
    method: "POST", body: JSON.stringify({ digest: await sha256(token), viewer }),
  });
}

// 发布内容和版本在同一 SQL 行原子更新。仅存正文，绝不序列化原始消息、工具结果或附件地址。
export class Shares {
  constructor(private sql: SqlStorage, private env: Env, private uid: string, private address: string,
    private store: Store, private notes: () => NotesService) {
    sql.exec(`CREATE TABLE IF NOT EXISTS share_links (
      id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, source TEXT NOT NULL,
      mode TEXT NOT NULL, title TEXT NOT NULL, org TEXT, public INTEGER NOT NULL,
      version INTEGER NOT NULL, updated INTEGER NOT NULL, snapshot TEXT
    )`);
    sql.exec("CREATE INDEX IF NOT EXISTS share_live ON share_links(source) WHERE mode='live'");
  }

  // 移到回收站时立即废止，之后恢复笔记也不会恢复访问权限。
  removeLive(source: string) {
    const rows = this.sql.exec<{ org: string | null; id: string }>(
      "DELETE FROM share_links WHERE mode='live' AND source=? RETURNING org, id", source).toArray();
    return rows.flatMap(r => r.org ? [this.org(r.org, "revoke", { id: r.id })] : []);
  }

  private row(id: string) {
    return this.sql.exec<Row>(`SELECT ${cols} FROM share_links WHERE id=?`, id).toArray()[0];
  }
  private content(kind: ShareKind, source: string): ShareContent | null {
    if (!source) return null;
    if (kind === "note") {
      let file;
      try { file = this.notes().read({ id: source }); } catch { return null; }
      if (file.note.kind !== "md" || file.content == null) return null;
      return noteContent(baseName(file.note.path), file.content);
    }
    if (kind !== "chat") return null;
    const chat = this.store.conversation(source);
    return chat && !chat.trashedAt ? chatContent(chat.title, this.store.messages(source)) : null;
  }

  // 仅所有者可重新复制链接。每个用户的随机种子留在自己的 DO，链接表和组织索引不存令牌。
  private token(id: string) {
    let seed = this.store.getKV("shareSeed");
    if (!seed) this.store.setKV("shareSeed", seed = randomToken());
    return sha256(seed + "." + id);
  }
  private async options(includeOwned = false) {
    const { orgs } = orgsEnabled(this.env)
      ? await call<{ orgs: OrgSummary[] }>(directoryStub(this.env), "/internal/orgs-of", { userId: this.uid })
      : { orgs: [] };
    const enabled = publicLinks(this.env) && (!this.env.DEFAULT_ORG || orgs.length > 0);
    const checks = includeOwned || enabled
      ? await Promise.all(orgs.map(o => this.org(o.id, includeOwned ? "owned" : "policy"))) : [];
    return {
      orgs: orgs.map(({ id, name }) => ({ id, name })),
      publicAllowed: enabled && checks.every(r => r.allowed),
      active: new Set(checks.flatMap(r => r.ids ?? [])),
    };
  }
  private org(org: string, action: string, data: object = {}) {
    return call<{ allowed: boolean; ids?: string[] }>(orgStub(this.env, org), "/internal/share", { owner: this.uid, action, ...data });
  }

  async open(digest: string, viewer?: string): Promise<Response> {
    const row = this.sql.exec<Row>(`SELECT ${cols} FROM share_links WHERE digest=?`, digest).toArray()[0];
    if (!row) return gone();
    if (!row.public && !viewer) return fail("请登录后查看分享", 401);
    if (row.public && !(await this.options()).publicAllowed) return gone();
    if (row.org && !(await this.org(row.org, "check", { id: row.id, viewer })).allowed) return gone();
    if (!row.public && !row.org) return gone();
    // 异步鉴权期间可能撤销或重新发布，返回前重读同一行。
    const current = this.sql.exec<Row & { snapshot: string | null }>(`SELECT ${cols}, snapshot FROM share_links WHERE digest=?`, digest).toArray()[0];
    if (!current) return gone();
    const content = current.snapshot ? JSON.parse(current.snapshot) : this.content(current.kind, current.source);
    if (!content) return gone();
    return response({ content, mode: current.mode, version: current.version, updated: current.updated });
  }

  async route(req: Request, seg: string[], origin: string) {
    const b = req.method === "POST" ? await req.json<Record<string, unknown>>().catch(() => null) : null;
    const id = seg[1];
    if (req.method === "GET" && seg.length === 1) {
      const links = this.sql.exec<Row>(`SELECT ${cols} FROM share_links ORDER BY updated DESC`).toArray().map(meta);
      const { active, ...options } = await this.options(true);
      for (const link of links) {
        if (link.org && !active.has(link.id)) link.inactive = true;
        if (link.public && !options.publicAllowed) link.inactive = true;
      }
      return response({ links, ...options });
    }
    if (req.method === "DELETE" && seg.length === 2) {
      const row = this.row(id);
      if (!row) return gone();
      if (row.org) await this.org(row.org, "revoke", { id });
      this.sql.exec("DELETE FROM share_links WHERE id=?", id);
      return response({ ok: true });
    }
    if (!b) return fail("无效请求");
    const url = async (linkId: string) => origin + "/l/#" + this.address + "." + await this.token(linkId);
    if (seg[2] === "copy") {
      const row = this.row(id);
      if (!row || (row.org && !(await this.org(row.org, "check", { id, viewer: this.uid })).allowed)) return gone();
      if (row.public && !(await this.options()).publicAllowed) return gone();
      return response({ url: await url(id) });
    }
    const kind = b.kind as ShareKind;
    const source = typeof b.source === "string" ? b.source : "";
    const content = this.content(kind, source);
    if (!content || !content.blocks.length) return fail("没有可分享的已同步内容", 404);
    const snapshot = JSON.stringify(content);
    if (new TextEncoder().encode(snapshot).length > 1_800_000) return fail("分享内容过大", 413);
    const revision = await sha256(snapshot);
    if (id === "preview") return response({ content, revision });
    if (revision !== b.revision) return fail("原文已更改，请重新预览", 409);
    const { orgs, publicAllowed } = await this.options();
    if (id && seg[2] === "publish") {
      const row = this.row(id);
      if (!row || row.mode !== "publish" || row.source !== source || row.kind !== kind) return gone();
      if (row.version !== b.version) return fail("分享版本已变化，请刷新", 409);
      if (row.public && !publicAllowed) return fail("不允许公开分享", 403);
      if (row.org && !(await this.org(row.org, "check", { id, viewer: this.uid })).allowed) return gone();
      if (JSON.stringify(this.content(kind, source)) !== snapshot) return fail("原文已更改，请重新预览", 409);
      const result = this.sql.exec("UPDATE share_links SET title=?,snapshot=?,version=version+1,updated=? WHERE id=? AND version=?",
        content.title, snapshot, Date.now(), id, row.version);
      if (!result.rowsWritten) return fail("分享版本已变化，请刷新", 409);
      if (row.org) await this.org(row.org, "published", { id, title: content.title });
      return response({ link: meta(this.row(id)) });
    }
    if (seg.length !== 1 || !validMode(kind, b.mode)) return fail("无效的分享方式");
    const isPublic = b.public === true;
    if (isPublic && !publicAllowed) return fail("不允许公开分享", 403);
    const org = orgs.find(o => o.id === b.org)?.id ?? null;
    if ((!isPublic || orgs.length) && !org) return fail("请选择所属组织", 403);
    const linkId = crypto.randomUUID();
    const digest = await sha256(await this.token(linkId));
    if (org && !(await this.org(org, "create", { id: linkId, public: isPublic, title: content.title })).allowed) {
      return fail("无权分享", 403);
    }
    if (JSON.stringify(this.content(kind, source)) !== snapshot) {
      if (org) await this.org(org, "revoke", { id: linkId });
      return fail("原文已更改，请重新预览", 409);
    }
    this.sql.exec(`INSERT INTO share_links (${cols},digest,snapshot) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      linkId, kind, source, b.mode, content.title, org, +isPublic, 1, Date.now(), digest, b.mode === "live" ? null : snapshot);
    return response({ url: await url(linkId), link: meta(this.row(linkId)) }, 201);
  }
}
