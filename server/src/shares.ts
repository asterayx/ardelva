import { isDemoVisitor } from "./org/demoRead";
import { recipientCode, validRecipient } from "./apps/recipient";
import { deviceCopy } from "./apps/sharing";
import { addMissingColumns } from "./schema";
import { LinkAccess, passwordHash, validExpiry, validPassword, type Proof, type Candidate, type OgCoverRecord } from "./linkAccess";
import { randomToken, sha256 } from "./oidc";
import { call, directoryStub, orgsEnabled, orgStub } from "./org/stubs";
import { imRoomStub } from "./im/stubs";
import { splitMeetingNote } from "./meetings/transcript";
import type { OrgSummary } from "./org/model";
import type { Env } from "./types";
import type { Store } from "./store";
import type { NotesService } from "./notes";
import { baseName } from "./notes/paths";
import {
  authorName,
  chatContent,
  isImageFileName,
  noteContent,
  shareExcerpt,
  validCoverUrl,
  validMode,
  type ShareContent,
  type ShareCover,
  type ShareKind,
  type ShareMeta,
} from "./shareContent";
import {
  decodeBase64Bytes,
  MAX_OG_CARD_BYTES,
  OG_HEIGHT,
  OG_WIDTH,
  parsePngDimensions,
  renderServerOgCardPng,
} from "./ogCard";

const response = (value: unknown, status = 200) => Response.json(value, {
  status, headers: { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" },
});
const fail = (error: string, status = 400) => response({ error }, status);
const gone = () => fail("分享链接不存在或已失效", 404);
const cols = "id, kind, source, mode, title, org, public, version, updated";
const fields = cols + ",recipient,expires,secret IS NOT NULL AS locked,visits,readers,lastVisit,policyRev,call IS NOT NULL AS participants";
type Row = Omit<ShareMeta, "public" | "inactive" | "participants"> & { public: number; participants: number };
/// 团队通话的纪要：只有接通过这通电话的人能打开，名单在会话那边（im/room.ts）
type CallRef = { channel: string; id: string };
const meta = (r: Row): ShareMeta => ({ ...r, public: !!r.public, participants: !!r.participants });
export const publicLinks = (env: Env) => env.ALLOW_PUBLIC_LINKS === "1" ||
  (env.ALLOW_PUBLIC_LINKS == null && !env.DEFAULT_ORG && env.SELFHOSTED !== "1");

// 公共入口始终以匿名身份读取。组织链接从已验证会话的 UserAgent 转发，不接受客户端声明的身份。
export const validShareKey = (key: unknown): key is string =>
  typeof key === "string" && /^[0-9a-f]{64}\.[A-Za-z0-9_-]{43}$/.test(key);

function parseShareTarget(env: Env, key: unknown): { id: DurableObjectId; token: string } | null {
  if (!validShareKey(key)) return null;
  const [address, token] = key.split(".");
  try {
    return { id: env.USER.idFromString(address), token };
  } catch {
    return null;
  }
}

export async function openShare(env: Env, key: unknown, viewer?: string, proof: Proof = {}): Promise<Response> {
  const target = parseShareTarget(env, key);
  if (!target) return gone();
  return env.USER.get(target.id).fetch("https://do/internal/open-link", {
    method: "POST", body: JSON.stringify({ digest: await sha256(target.token), viewer, proof }),
  });
}

export async function openShareOg(env: Env, key: unknown, origin: string): Promise<Response> {
  const target = parseShareTarget(env, key);
  if (!target) return gone();
  return env.USER.get(target.id).fetch("https://do/internal/open-og", {
    method: "POST", body: JSON.stringify({ digest: await sha256(target.token), origin, key }),
  });
}

export async function openShareOgImage(env: Env, key: unknown, host: string): Promise<Response> {
  const target = parseShareTarget(env, key);
  if (!target) return new Response(null, { status: 404 });
  return env.USER.get(target.id).fetch("https://do/internal/open-og-image", {
    method: "POST", body: JSON.stringify({ digest: await sha256(target.token), host }),
  });
}

// 发布内容和版本在同一 SQL 行原子更新。正文和明确授权的附件分开存储，绝不序列化原始消息、工具结果或附件地址。
export class Shares {
  private access: LinkAccess;
  constructor(private sql: SqlStorage, private env: Env, private uid: string, private address: string,
    private store: Store, private notes: () => NotesService, private storage: DurableObjectStorage,
    private demoPersonalAccount: () => boolean, private author: () => Parameters<typeof authorName>[0],
    private table: (source: string) => ShareContent | null,
    private app: (source:string) => ShareContent | null) {
    sql.exec(`CREATE TABLE IF NOT EXISTS share_links (
      id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, source TEXT NOT NULL,
      mode TEXT NOT NULL, title TEXT NOT NULL, org TEXT, public INTEGER NOT NULL,
      version INTEGER NOT NULL, updated INTEGER NOT NULL, snapshot TEXT
    )`);
    addMissingColumns(sql, "share_links", ["recipient TEXT","call TEXT","deviceApp INTEGER DEFAULT 0","expires INTEGER DEFAULT 0", "secret TEXT", "visits INTEGER DEFAULT 0",
      "readers INTEGER DEFAULT 0", "lastVisit INTEGER DEFAULT 0", "failures INTEGER DEFAULT 0", "retryAfter INTEGER DEFAULT 0", "policyRev INTEGER DEFAULT 1", "nonce TEXT DEFAULT ''"]);
    this.access = new LinkAccess(sql, env.FILES);
    sql.exec("CREATE INDEX IF NOT EXISTS share_live ON share_links(source) WHERE mode='live'");
  }

  // 移到回收站时立即废止，之后恢复笔记也不会恢复访问权限。
  removeLive(source: string) {
    const rows = this.sql.exec<{ org: string | null; id: string }>(
      "DELETE FROM share_links WHERE mode='live' AND source=? RETURNING org, id", source).toArray();
    return rows.flatMap(r => r.org ? [this.org(r.org, "revoke", { id: r.id })] : []);
  }

  // 同步上传可能一次提交多张表，按已提交的视图清单检查实时链接。
  reconcileTables(exists: (table: string, view: string) => boolean) {
    const sources = this.sql.exec<{ source: string }>(
      "SELECT DISTINCT source FROM share_links WHERE kind='table' AND mode='live'").toArray();
    return sources.flatMap(({ source }) => {
      const i = source.indexOf(":");
      return exists(source.slice(0, i), source.slice(i + 1)) ? [] : this.removeLive(source);
    });
  }

  /// 通话纪要整理好以后只读分享给参会人，返回站内地址；录制人撤销过的不再重建，返回 null
  async shareCall(source: string, org: string, ref: CallRef): Promise<string | null> {
    const call = JSON.stringify({ channel: ref.channel, id: ref.id } satisfies CallRef);
    const made = `callShare:${ref.id}`;
    const id = this.store.getKV(made) ?? crypto.randomUUID();
    if (!this.row(id)) {
      if (this.store.getKV(made)) return null;
      const content = this.content("note", source);
      if (!content || !(await this.org(org, "create", { id, public: false, title: content.title })).allowed) return null;
      const digest = await sha256(await this.token(id));
      this.storage.transactionSync(() => {
        this.sql.exec(`INSERT INTO share_links (${cols},digest,call) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
          id, "note", source, "live", content.title, org, 0, 1, Date.now(), digest, call);
        this.store.setKV(made, id);
      });
    }
    return "/l/#" + this.address + "." + await this.token(id);
  }

  private async candidates(kind: ShareKind, source: string): Promise<Candidate[]> {
    if (kind === "table" || kind === "app") return [];
    const raw = kind === "note" ? this.notes().shareFiles(source) : this.store.messages(source).flatMap(m => [
      ...(m.role === "assistant" ? m.files ?? [] : []).map(f => ({ key: f.remoteKey, name: f.filename })),
      ...(m.role === "user" ? m.attachments ?? [] : []).map(f => ({ key: f.fileKey, name: f.filename })),
    ]);
    const out = new Map<string, Candidate>();
    for (const { key, name } of raw) {
      if (!key || !["notes", "att", "files"].some(dir => key.startsWith(`u/${this.uid}/${dir}/`))) continue;
      const id = await sha256(key);
      out.set(id, { key, id, name });
    }
    return [...out.values()];
  }

  private async defaultCover(kind: ShareKind, source: string, candidates: Candidate[]): Promise<ShareCover> {
    if (kind !== "note") return { kind: "auto" };
    const explicit = this.notes().shareCover(source);
    if (!explicit) return { kind: "auto" };
    if (explicit.kind === "url") return { kind: "url", url: explicit.url };
    const id = await sha256(explicit.key);
    const match = candidates.find(c => c.id === id && isImageFileName(c.name));
    return match ? { kind: "file", fileId: match.id, name: match.name } : { kind: "auto" };
  }

  private async prepareOgCover(
    kind: ShareKind,
    source: string,
    content: ShareContent,
    candidates: Candidate[],
    rawCover: unknown,
    rawCardPng: unknown,
  ): Promise<{ record: OgCoverRecord; bytes: Uint8Array | null } | { error: string; status: number }> {
    const now = Date.now();
    const excerpt = shareExcerpt(content, 150);
    let cover: ShareCover;
    if (rawCover === undefined || rawCover === null) {
      cover = await this.defaultCover(kind, source, candidates);
    } else if (typeof rawCover === "object" && !Array.isArray(rawCover)) {
      const c = rawCover as Record<string, unknown>;
      if (c.kind === "auto") {
        cover = { kind: "auto" };
      } else if (c.kind === "file" && typeof c.fileId === "string" && c.fileId) {
        cover = { kind: "file", fileId: c.fileId };
      } else if (c.kind === "url" && validCoverUrl(c.url)) {
        cover = { kind: "url", url: c.url.trim() };
      } else {
        return { error: "封面图片设置无效", status: 400 };
      }
    } else {
      return { error: "封面图片设置无效", status: 400 };
    }

    if (cover.kind === "file") {
      const cand = candidates.find(x => x.id === cover.fileId && isImageFileName(x.name));
      if (!cand) return { error: "封面图片不可用或格式不支持", status: 400 };
      const loaded = await this.access.loadCoverBlob(cand.key);
      if (!loaded) return { error: "封面图片无效或超出 5 MB 限制", status: 400 };
      return {
        record: {
          kind: "file",
          mime: loaded.mime,
          sourceId: cand.id,
          externalUrl: null,
          cardTitle: content.title,
          cardExcerpt: excerpt,
          updated: now,
        },
        bytes: loaded.bytes,
      };
    }

    if (cover.kind === "url") {
      return {
        record: {
          kind: "url",
          mime: "",
          sourceId: null,
          externalUrl: cover.url,
          cardTitle: content.title,
          cardExcerpt: excerpt,
          updated: now,
        },
        bytes: null,
      };
    }

    let cardBytes: Uint8Array | null = null;
    if (rawCardPng !== undefined && rawCardPng !== null && rawCardPng !== "") {
      const decoded = decodeBase64Bytes(rawCardPng, MAX_OG_CARD_BYTES);
      const dims = decoded ? parsePngDimensions(decoded) : null;
      if (!decoded || !dims || dims.width !== OG_WIDTH || dims.height !== OG_HEIGHT) {
        return { error: "封面卡片图片无效", status: 400 };
      }
      cardBytes = decoded;
    }
    return {
      record: {
        kind: "auto",
        mime: "image/png",
        sourceId: null,
        externalUrl: null,
        cardTitle: content.title,
        cardExcerpt: excerpt,
        updated: now,
      },
      bytes: cardBytes,
    };
  }

  private row(id: string) {
    return this.sql.exec<Row>(`SELECT ${fields} FROM share_links WHERE id=?`, id).toArray()[0];
  }
  private content(kind: ShareKind, source: string, call = false): ShareContent | null {
    const content = this.sourceContent(kind, source, call);
    return content && { ...content, author: authorName(this.author()) };
  }

  private sourceContent(kind: ShareKind, source: string, call = false): ShareContent | null {
    if (!source) return null;
    if (kind === "app") return this.app(source);
    if (kind === "table") return this.table(source);
    if (kind === "note") {
      let file;
      try { file = this.notes().read({ id: source }); } catch { return null; }
      if (file.note.kind !== "md" || file.content == null) return null;
      // 通话纪要：结尾「我的原始记录」是录制人自己随手记的，不给别人看
      const { fm, body } = call ? splitMeetingNote(file.content) : { fm: "", body: file.content };
      return noteContent(baseName(file.note.path), fm + body);
    }
    if (kind !== "chat") return null;
    const chat = this.store.conversation(source);
    return chat && !chat.trashedAt ? chatContent(chat.title, this.store.messages(source)) : null;
  }

  // 仅所有者可重新复制链接。每个用户的随机种子留在自己的 DO，链接表和组织索引不存令牌。
  private token(id: string, nonce?:string) {
    let seed = this.store.getKV("shareSeed");
    if (!seed) this.store.setKV("shareSeed", seed = randomToken());
    nonce ??= this.sql.exec<{nonce:string}>("SELECT nonce FROM share_links WHERE id=?",id).toArray()[0]?.nonce??"";
    return sha256(seed + "." + id + (nonce?"."+nonce:""));
  }
  private get visitor(){return isDemoVisitor(this.env,this.uid);}
  private async options(includeOwned = false) {
    // SSO readers cannot publish into the demo company. Check the owner again
    // on every read so a revoked domain cannot keep serving a public link.
    if (this.visitor) {
      return {orgs: [] as OrgSummary[], publicAllowed: this.demoPersonalAccount() && publicLinks(this.env), active: new Set<string>()};
    }
    const { orgs } = orgsEnabled(this.env)
      ? await call<{ orgs: OrgSummary[] }>(directoryStub(this.env), "/internal/orgs-of", { userId: this.uid })
      : { orgs: [] };
    const enabled = this.env.DEMO_SSO !== "on" && publicLinks(this.env) && (!this.env.DEFAULT_ORG || orgs.length > 0);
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

  /** 仅公开、未设密码、未过期、非参会人限定的分享允许生成社媒 OG 卡片，且绝不计入访问或阅读人数。 */
  private async resolvePublicForOg(digest: string): Promise<{ row: Row; content: ShareContent } | null> {
    const row = this.sql.exec<Row & { secret: string | null; call: string | null; snapshot: string | null }>(
      `SELECT ${fields}, secret, call, snapshot FROM share_links WHERE digest=?`,
      digest,
    ).toArray()[0];
    if (!row || !row.public || row.secret || row.call || row.kind === "app") return null;
    if (this.env.DEMO_SSO === "on" && !this.demoPersonalAccount()) return null;
    if (row.expires && row.expires <= Date.now()) return null;
    if (!(await this.options()).publicAllowed) return null;
    if (row.org && !(await this.org(row.org, "check", { id: row.id })).allowed) return null;
    const current = this.sql.exec<Row & { secret: string | null; snapshot: string | null }>(
      `SELECT ${fields}, secret, snapshot FROM share_links WHERE digest=?`,
      digest,
    ).toArray()[0];
    if (!current || !current.public || current.secret || current.policyRev !== row.policyRev ||
        (current.expires && current.expires <= Date.now())) return null;
    const content = current.snapshot ? JSON.parse(current.snapshot) as ShareContent : this.content(current.kind, current.source, false);
    if (!content) return null;
    if (!("author" in content)) content.author = authorName(this.author());
    return { row: current, content };
  }

  async openOg(digest: string, origin: string, key: string): Promise<Response> {
    const resolved = await this.resolvePublicForOg(digest);
    if (!resolved) return gone();
    const { row, content } = resolved;
    const description = shareExcerpt(content, 150);
    const og = this.access.getOg(row.id);
    let image = `${origin}/l/og/${key}.png?v=${row.updated}`;
    let imageWidth: number | undefined = OG_WIDTH;
    let imageHeight: number | undefined = OG_HEIGHT;
    if (og?.kind === "url" && og.externalUrl && validCoverUrl(og.externalUrl)) {
      image = og.externalUrl;
      imageWidth = undefined;
      imageHeight = undefined;
    } else if (og?.kind === "file") {
      imageWidth = undefined;
      imageHeight = undefined;
    } else if (!og && row.mode === "live" && row.kind === "note") {
      const liveCover = this.notes().shareCover(row.source);
      if (liveCover?.kind === "url" && validCoverUrl(liveCover.url)) {
        image = liveCover.url;
        imageWidth = undefined;
        imageHeight = undefined;
      } else if (liveCover?.kind === "file") {
        imageWidth = undefined;
        imageHeight = undefined;
      }
    }
    return response({
      title: content.title,
      description,
      author: content.author ?? null,
      image,
      imageWidth,
      imageHeight,
      updated: row.updated,
    });
  }

  async openOgImage(digest: string, host: string): Promise<Response> {
    const resolved = await this.resolvePublicForOg(digest);
    if (!resolved) return new Response(null, { status: 404 });
    const { row, content } = resolved;
    const excerpt = shareExcerpt(content, 150);
    const og = this.access.getOg(row.id);
    const imgResponse = (bytes: Uint8Array, mime: string) => new Response(bytes as BodyInit, {
      status: 200,
      headers: {
        "content-type": mime,
        "x-content-type-options": "nosniff",
        "cache-control": "no-cache",
        "referrer-policy": "no-referrer",
      },
    });

    if (og?.kind === "file") {
      if (row.mode === "live") {
        const cands = await this.candidates(row.kind, row.source);
        const match = og.sourceId ? cands.find(c => c.id === og.sourceId && isImageFileName(c.name)) : null;
        if (match) {
          const liveBlob = await this.access.loadCoverBlob(match.key);
          if (liveBlob) return imgResponse(liveBlob.bytes, liveBlob.mime);
        }
      } else {
        const stored = this.access.readOgBytes(row.id);
        if (stored && og.mime) return imgResponse(stored, og.mime);
      }
    } else if (!og && row.mode === "live" && row.kind === "note") {
      const liveCover = this.notes().shareCover(row.source);
      if (liveCover?.kind === "file") {
        const liveBlob = await this.access.loadCoverBlob(liveCover.key);
        if (liveBlob) return imgResponse(liveBlob.bytes, liveBlob.mime);
      }
    } else if (og?.kind === "auto" && og.cardTitle === content.title && og.cardExcerpt === excerpt) {
      const stored = this.access.readOgBytes(row.id);
      if (stored) return imgResponse(stored, "image/png");
    }

    const fallback = await renderServerOgCardPng({
      title: content.title,
      excerpt,
      author: content.author,
      host,
    });
    return imgResponse(fallback, "image/png");
  }

  async open(digest: string, viewer?: string, proof: Proof = {}): Promise<Response> {
    const row = this.sql.exec<Row & { secret: string | null; deviceApp:number; call: string | null }>(`SELECT ${fields},deviceApp,secret,call FROM share_links WHERE digest=?`, digest).toArray()[0];
    if (!row) return gone();
    // SSO visitors have no membership. Direct app links never call the
    // organization service or grant the viewer access to the author's data.
    const direct=this.visitor && row.kind==="app" && !row.org && validRecipient(row.recipient);
    if(this.env.DEMO_SSO==="on" && !this.demoPersonalAccount() && !(direct && row.deviceApp))return gone();
    if (row.expires && row.expires <= Date.now()) return fail("链接已过期", 410);
    if (row.kind==="app" && (row.public || (!row.org && !direct) || row.mode!=="fixed")) return gone();
    if (!row.public && !viewer) return fail("请登录后查看分享", 401);
    if (row.public && !(await this.options()).publicAllowed) return gone();
    if (row.org && !(await this.org(row.org, "check", { id: row.id, viewer })).allowed) return gone();
    if (row.call && row.org && viewer !== this.uid) {
      const ref = JSON.parse(row.call) as CallRef;
      const { allowed } = await call<{ allowed: boolean }>(imRoomStub(this.env, row.org, ref.channel), "/internal/call-notes-access", { callId: ref.id, userId: viewer });
      if (!allowed) return response({ error: "只有参会人能查看这份纪要", code: "participants" }, 409);
    }
    if(direct && (!viewer || !isDemoVisitor(this.env,viewer) || await recipientCode(viewer)!==row.recipient))return gone();
    if (!row.public && !row.org && !direct) return gone();
    const ticket = row.secret ? await this.access.verify(row.id, row.secret, proof) : undefined;
    if (typeof ticket === "number") return fail(ticket === 429 ? "尝试次数过多，请稍后再试" : "请输入正确的访问密码", ticket);
    const allowed = row.mode === "live" && this.access.list(row.id).length
      ? new Set((await this.candidates(row.kind, row.source)).map(f => f.id)) : null;
    // 异步鉴权期间可能撤销或重新发布，返回前重读同一行。
    const current = this.sql.exec<Row & { snapshot: string | null }>(`SELECT ${fields}, snapshot FROM share_links WHERE digest=?`, digest).toArray()[0];
    if (!current || current.policyRev !== row.policyRev || (current.expires && current.expires <= Date.now())) return gone();
    const files = this.access.list(row.id).filter(f => !allowed || allowed.has(f.id));
    if (proof.file !== undefined) {
      const file = files.find(f => f.id === proof.file);
      return file && current.version === proof.version ? this.access.download(row.id, file) : gone();
    }
    const content = current.snapshot ? JSON.parse(current.snapshot) : this.content(current.kind, current.source, !!row.call);
    if (!content) return gone();
    if (!("author" in content)) content.author = authorName(this.author());
    const visitorSeed = viewer
      ? `u:${viewer}`
      : typeof proof.visitor === "string" && proof.visitor.trim().length >= 8
        ? `v:${proof.visitor.trim().slice(0, 128)}`
        : `anon:${crypto.randomUUID()}`;
    const visitorHash = await sha256(`${row.id}:${visitorSeed}`);
    const now = Date.now();
    const newReader = this.storage.transactionSync(() => {
      const added = this.access.recordVisitor(row.id, visitorHash, now);
      this.sql.exec(
        "UPDATE share_links SET visits=visits+1,readers=readers+?,lastVisit=? WHERE id=?",
        added ? 1 : 0,
        now,
        row.id,
      );
      return added;
    });
    const visits = current.visits + 1;
    const readers = Math.max(current.readers + (newReader ? 1 : 0), current.readers || 1);
    return response({
      content,
      files,
      ticket,
      ...(viewer === this.uid && row.kind === "note" ? { own: row.source } : {}),
      mode: current.mode,
      version: current.version,
      updated: current.updated,
      visits,
      readers,
      public: Boolean(current.public) && !row.secret && !row.call && current.kind !== "app",
    });
  }

  async route(req: Request, seg: string[], origin: string) {
    const b = req.method === "POST" ? await req.json<Record<string, unknown>>().catch(() => null) : null;
    const id = seg[1];
    if (req.method === "GET" && seg.length === 1) {
      const links = this.sql.exec<Row>(`SELECT ${fields} FROM share_links ORDER BY updated DESC`).toArray().map(meta);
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
    // 公开且未设密码的分享采用路径式地址 /l/<key> 以支持社媒爬虫读取 Open Graph 卡片；
    // 私有、组织内或密码保护链接继续把令牌放在 # 片段里，不进入服务端路径日志。
    const url = async (row: Pick<Row, "id" | "public" | "locked" | "kind" | "participants">) =>
      origin + (row.public && !row.locked && !row.participants && row.kind !== "app" ? "/l/" : "/l/#") +
      this.address + "." + await this.token(row.id);
    if (seg[2] === "copy") {
      const row = this.row(id);
      if (!row || (row.org && !(await this.org(row.org, "check", { id, viewer: this.uid })).allowed)) return gone();
      if (row.public && !(await this.options()).publicAllowed) return gone();
      return response({ url: await url(row) });
    }
    if (id && seg[2]==="rotate") {
      const row=this.row(id);
      if(!row || (row.public && !(await this.options()).publicAllowed) ||
         (row.org && !(await this.org(row.org,"check",{id,viewer:this.uid})).allowed))return gone();
      const nonce=randomToken();
      const digest=await sha256(await this.token(id,nonce));
      if(!this.sql.exec("UPDATE share_links SET nonce=?, digest=?, policyRev=policyRev+1 WHERE id=? AND policyRev=?",
        nonce,digest,id,Number(b.policyRev)).rowsWritten)return fail("分享版本已变化，请刷新",409);
      this.sql.exec("DELETE FROM link_tickets WHERE link=?",id);
      const updatedRow = this.row(id);
      return response({link:meta(updatedRow),url:await url(updatedRow)});
    }
    if (id && seg[2] === "policy") {
      const row = this.row(id);
      if (!row) return gone();
      if (!validExpiry(b.expires) || (b.password !== undefined && b.password !== "" && !validPassword(b.password))) return fail("有效期或密码格式错误");
      const secret = b.password ? await passwordHash(String(b.password)) : null;
      if (row.org && !(await this.org(row.org, "check", { id, viewer: this.uid })).allowed) return gone();
      if (!this.sql.exec(`UPDATE share_links SET expires=?,secret=CASE WHEN ? THEN secret ELSE ? END,policyRev=policyRev+1,
          failures=0,retryAfter=0 WHERE id=? AND policyRev=?`, Number(b.expires), +(b.password === undefined), secret, id, Number(b.policyRev)).rowsWritten)
        return fail("分享版本已变化，请刷新", 409);
      this.sql.exec("DELETE FROM link_tickets WHERE link=?", id);
      return response({ link: meta(this.row(id)) });
    }
    const kind = b.kind as ShareKind;
    const source = typeof b.source === "string" ? b.source : "";
    const direct=this.visitor && kind==="app";
    const deviceApp=direct && !this.demoPersonalAccount();
    if(direct && id!=="preview" && (b.org || !validRecipient(b.recipient) || b.recipient===await recipientCode(this.uid)))
      return fail("请填写同事的轻应用接收码",403);
    if(kind==="app" && id!=="preview" && (b.public!==false || b.mode!=="fixed" || b.reviewed!==true ||
       (!direct && typeof b.org!=="string") || (b.files!==undefined && (!Array.isArray(b.files)||b.files.length)))) {
      return fail("轻应用仅支持组织内分享已审核的固定副本",403);
    }
    // Device libraries export only the already redacted definition. Rebuild
    // the portable copy server-side; never trust client blocks, author or files.
    const localContent=():ShareContent|null=>{
      const app=deviceCopy(source,b.localCopy);
      return {title:app.definition.name,author:authorName(this.author()),blocks:[],app};
    };
    const content = deviceApp?localContent():this.content(kind, source);
    if(content?.app && content.app.version!==b.appVersion)return fail("应用已更新，请重新打开",409);
    if (!content || (!content.blocks.length && !content.table && !content.app)) return fail("没有可分享的已同步内容", 404);
    const snapshot = JSON.stringify(content);
    if (new TextEncoder().encode(snapshot).length > 1_800_000) return fail("分享内容过大", 413);
    const candidates = await this.candidates(kind, source);
    const revision = await sha256(snapshot + JSON.stringify(candidates));
    if (id === "preview") {
      const coverOptions = candidates.filter(c => isImageFileName(c.name)).map(({ id, name }) => ({ id, name }));
      const defaultCover = await this.defaultCover(kind, source, candidates);
      return response({
        content,
        revision,
        files: candidates.map(({id, name}) => ({ id, name })),
        excerpt: shareExcerpt(content, 150),
        coverOptions,
        defaultCover,
      });
    }
    if (revision !== b.revision) return fail("原文已更改，请重新预览", 409);
    const { orgs, publicAllowed } = await this.options();
    const files = await this.access.load(candidates, b.files);
    if (!files) return fail("附件不可用或超出上限", 400);
    const ogPrepared = kind === "app"
      ? null
      : await this.prepareOgCover(kind, source, content, candidates, b.cover, b.ogCardPng);
    if (ogPrepared && "error" in ogPrepared) return fail(ogPrepared.error, ogPrepared.status);
    if (id && seg[2] === "publish") {
      const row = this.row(id);
      if (!row || row.mode !== "publish" || row.source !== source || row.kind !== kind) return gone();
      if (row.version !== b.version) return fail("分享版本已变化，请刷新", 409);
      if (row.public && !publicAllowed) return fail("不允许公开分享", 403);
      if (row.org && !(await this.org(row.org, "check", { id, viewer: this.uid })).allowed) return gone();
      if (JSON.stringify(this.content(kind, source)) !== snapshot) return fail("原文已更改，请重新预览", 409);
      const saved = this.storage.transactionSync(() => {
        const result = this.sql.exec("UPDATE share_links SET title=?,snapshot=?,version=version+1,updated=? WHERE id=? AND version=?",
        content.title, snapshot, Date.now(), id, row.version);
        if (!result.rowsWritten) return false;
        this.access.replace(id, files);
        if (ogPrepared) this.access.replaceOg(id, ogPrepared.record, ogPrepared.bytes);
        return true;
      });
      if (!saved) return fail("分享版本已变化，请刷新", 409);
      if (row.org) await this.org(row.org, "published", { id, title: content.title });
      return response({ link: meta(this.row(id)) });
    }
    if (seg.length !== 1 || !validMode(kind, b.mode)) return fail("无效的分享方式");
    const isPublic = b.public === true;
    if (isPublic && !publicAllowed) return fail("不允许公开分享", 403);
    const org = orgs.find(o => o.id === b.org)?.id ?? null;
    if (!direct && (!isPublic || orgs.length) && !org) return fail("请选择所属组织", 403);
    const expires = b.expires ?? 0;
    if (!validExpiry(expires) || (b.password !== undefined && b.password !== "" && !validPassword(b.password))) return fail("有效期或密码格式错误");
    const secret = b.password ? await passwordHash(String(b.password)) : null;
    const linkId = crypto.randomUUID();
    const digest = await sha256(await this.token(linkId));
    if (org && !(await this.org(org, "create", { id: linkId, public: isPublic, title: content.title })).allowed) {
      return fail("无权分享", 403);
    }
    if (!deviceApp && JSON.stringify(this.content(kind, source)) !== snapshot) {
      if (org) await this.org(org, "revoke", { id: linkId });
      return fail("原文已更改，请重新预览", 409);
    }
    this.storage.transactionSync(() => {
      this.sql.exec(`INSERT INTO share_links (${cols},digest,snapshot,expires,secret,recipient,deviceApp) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      linkId, kind, source, b.mode, content.title, org, +isPublic, 1, Date.now(), digest, b.mode === "live" ? null : snapshot, Number(expires), secret,direct?b.recipient:null,+deviceApp);
      this.access.replace(linkId, files);
      if (ogPrepared) this.access.replaceOg(linkId, ogPrepared.record, ogPrepared.bytes);
    });
    const created = this.row(linkId);
    return response({ url: await url(created), link: meta(created) }, 201);
  }
}
