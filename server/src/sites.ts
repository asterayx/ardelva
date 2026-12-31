// 个人目录站点发布服务（当前开放 personal `blog/`，按 SiteKind 参数化以便未来直接扩展 `docs/` 等文档发布）。
// SSOT：站点开关、单篇覆盖权限、手动发布快照、改名 301 历史、封面快照、UV/PV 计数全部由作者 UserAgent DO 的 SQLite 权威持久化。

import { isDemoVisitor } from "./org/demoRead";
import { call, directoryStub, orgsEnabled, orgStub } from "./org/stubs";
import type { OrgSummary } from "./org/model";
import type { Env } from "./types";
import type { NotesService } from "./notes";
import { resolveLink } from "./notes/paths";
import { sha256 } from "./oidc";
import { publicLinks } from "./shares";
import {
  authorName,
  isImageFileName,
  validCoverUrl,
  type ShareContent,
  type ShareCover,
} from "./shareContent";
import {
  decodeBase64Bytes,
  detectImageMime,
  MAX_OG_CARD_BYTES,
  MAX_OG_COVER_BYTES,
  OG_HEIGHT,
  OG_WIDTH,
  parsePngDimensions,
  renderServerOgCardPng,
} from "./ogCard";
import {
  extractSiteFrontmatter,
  inSiteFolder,
  isSiteHomePath,
  isSiteKind,
  isSiteVisibility,
  resolveSiteContentLinks,
  SITE_DEFS,
  siteExcerpt,
  siteNoteContent,
  validSiteHandle,
  type SiteConfigInfo,
  type SiteDashboard,
  type SiteKind,
  type SitePageAdmin,
  type SitePublishItem,
  type SitePublicArticleResponse,
  type SitePublicHeader,
  type SitePublicHomeResponse,
  type SitePublicPostSummary,
  type SiteVisibility,
} from "./siteContent";

const response = (value: unknown, status = 200) => Response.json(value, {
  status,
  headers: { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" },
});
const fail = (error: string, status = 400) => response({ error }, status);
const notFound = () => fail("页面不存在或未公开", 404);

type SiteConfigRow = {
  kind: SiteKind;
  enabled: number;
  handle: string;
  title: string;
  description: string;
  home_visits: number;
  home_readers: number;
  updated: number;
};

type SitePageRow = {
  kind: SiteKind;
  note_id: string;
  visibility: SiteVisibility;
  slug: string;
  path: string;
  title: string;
  excerpt: string;
  date: string;
  tags: string;
  is_home: number;
  published: number;
  snapshot: string | null;
  source_hash: string;
  version: number;
  updated: number;
  published_at: number;
  visits: number;
  readers: number;
};

type SiteOgRow = {
  cover_kind: "auto" | "file" | "url";
  mime: string;
  external_url: string | null;
  card_title: string | null;
  card_excerpt: string | null;
  updated: number;
};

type PreparedPublish = {
  noteId: string;
  sourceRev: number;
  path: string;
  isHome: boolean;
  title: string;
  slug: string;
  date: string;
  tags: string[];
  excerpt: string;
  snapshot: string;
  sourceHash: string;
  ogRecord: SiteOgRow;
  ogBytes: Uint8Array | null;
};

export async function resolveSiteOwner(env: Env, kind: SiteKind, handle: string): Promise<DurableObjectId | null> {
  const clean = handle.trim().toLowerCase();
  if (!clean) return null;
  if (env.DIRECTORY) {
    try {
      const resolved = await call<{ address: string }>(
        directoryStub(env),
        "/internal/site-resolve",
        { kind, handle: clean },
      );
      if (resolved.address) return env.USER.idFromString(resolved.address);
    } catch {
      return null;
    }
  }
  if (/^[0-9a-f]{64}$/.test(clean)) {
    try { return env.USER.idFromString(clean); } catch { return null; }
  }
  return null;
}

export async function openSiteRead(
  env: Env,
  kind: SiteKind,
  handle: string,
  slug: string | undefined,
  origin: string,
  visitor?: string,
): Promise<Response> {
  const id = await resolveSiteOwner(env, kind, handle);
  if (!id) return notFound();
  return env.USER.get(id).fetch("https://do/internal/site-read", {
    method: "POST",
    body: JSON.stringify({ kind, handle: handle.trim().toLowerCase(), slug, origin, visitor }),
  });
}

export async function openSiteOg(
  env: Env,
  kind: SiteKind,
  handle: string,
  slug: string | undefined,
  origin: string,
): Promise<Response> {
  const id = await resolveSiteOwner(env, kind, handle);
  if (!id) return notFound();
  return env.USER.get(id).fetch("https://do/internal/site-og", {
    method: "POST",
    body: JSON.stringify({ kind, handle: handle.trim().toLowerCase(), slug, origin }),
  });
}

export async function openSiteOgImage(
  env: Env,
  kind: SiteKind,
  handle: string,
  slug: string | undefined,
  host: string,
): Promise<Response> {
  const id = await resolveSiteOwner(env, kind, handle);
  if (!id) return new Response(null, { status: 404 });
  return env.USER.get(id).fetch("https://do/internal/site-og-image", {
    method: "POST",
    body: JSON.stringify({ kind, handle: handle.trim().toLowerCase(), slug, host }),
  });
}

export class Sites {
  constructor(
    private sql: SqlStorage,
    private env: Env,
    private uid: string,
    private address: string,
    private notes: () => NotesService,
    private storage: DurableObjectStorage,
    private demoPersonalAccount: () => boolean,
    private author: () => Parameters<typeof authorName>[0],
  ) {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS site_config (
        kind TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 0,
        handle TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        home_visits INTEGER NOT NULL DEFAULT 0,
        home_readers INTEGER NOT NULL DEFAULT 0,
        updated INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS site_pages (
        kind TEXT NOT NULL,
        note_id TEXT NOT NULL,
        visibility TEXT NOT NULL DEFAULT 'inherit',
        slug TEXT NOT NULL,
        path TEXT NOT NULL,
        title TEXT NOT NULL,
        excerpt TEXT NOT NULL,
        date TEXT NOT NULL DEFAULT '',
        tags TEXT NOT NULL DEFAULT '[]',
        is_home INTEGER NOT NULL DEFAULT 0,
        published INTEGER NOT NULL DEFAULT 0,
        snapshot TEXT,
        source_hash TEXT NOT NULL DEFAULT '',
        version INTEGER NOT NULL DEFAULT 0,
        updated INTEGER NOT NULL DEFAULT 0,
        published_at INTEGER NOT NULL DEFAULT 0,
        visits INTEGER NOT NULL DEFAULT 0,
        readers INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (kind, note_id)
      );
      CREATE INDEX IF NOT EXISTS site_pages_slug ON site_pages(kind, slug);
      CREATE TABLE IF NOT EXISTS site_slug_history (
        kind TEXT NOT NULL,
        slug TEXT NOT NULL,
        note_id TEXT NOT NULL,
        updated INTEGER NOT NULL,
        PRIMARY KEY (kind, slug)
      );
      CREATE TABLE IF NOT EXISTS site_visitors (
        kind TEXT NOT NULL,
        note_id TEXT NOT NULL,
        visitor TEXT NOT NULL,
        first_visit INTEGER NOT NULL,
        PRIMARY KEY (kind, note_id, visitor)
      );
      CREATE TABLE IF NOT EXISTS site_og (
        kind TEXT NOT NULL,
        note_id TEXT NOT NULL,
        cover_kind TEXT NOT NULL,
        mime TEXT NOT NULL,
        external_url TEXT,
        card_title TEXT,
        card_excerpt TEXT,
        updated INTEGER NOT NULL,
        PRIMARY KEY (kind, note_id)
      );
      CREATE TABLE IF NOT EXISTS site_og_parts (
        kind TEXT NOT NULL,
        note_id TEXT NOT NULL,
        part INTEGER NOT NULL,
        bytes BLOB NOT NULL,
        PRIMARY KEY (kind, note_id, part)
      );
    `);
  }

  private get visitor() {
    return isDemoVisitor(this.env, this.uid);
  }

  private async publicAllowed(): Promise<boolean> {
    if (this.visitor) {
      return this.demoPersonalAccount() && publicLinks(this.env);
    }
    const { orgs } = orgsEnabled(this.env)
      ? await call<{ orgs: OrgSummary[] }>(directoryStub(this.env), "/internal/orgs-of", { userId: this.uid })
      : { orgs: [] };
    const enabled = this.env.DEMO_SSO !== "on" && publicLinks(this.env) && (!this.env.DEFAULT_ORG || orgs.length > 0);
    if (!enabled) return false;
    if (!orgs.length) return true;
    const checks = await Promise.all(
      orgs.map((o) => call<{ allowed: boolean }>(orgStub(this.env, o.id), "/internal/share", { owner: this.uid, action: "policy" })),
    );
    return checks.every((r) => r.allowed);
  }

  private configRow(kind: SiteKind): SiteConfigRow | null {
    return this.sql.exec<SiteConfigRow>("SELECT * FROM site_config WHERE kind = ?", kind).toArray()[0] ?? null;
  }

  private async defaultHandle(kind: SiteKind, attempt = 0): Promise<string> {
    if (!this.env.DIRECTORY) return this.address;
    const digest = await sha256(`site-handle:${this.address}:${kind}:${attempt}`);
    const body = digest.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 9).padEnd(9, "0");
    return `${kind[0]}${body}`;
  }

  private async claimHandle(kind: SiteKind, handle: string): Promise<{ ok: true; handle: string } | { ok: false; error: string; status: number }> {
    const clean = handle.trim().toLowerCase();
    if (!this.env.DIRECTORY) {
      return { ok: true, handle: this.address };
    }
    if (!validSiteHandle(clean)) {
      return { ok: false, error: "站点短名需为 3 至 32 位小写字母、数字或连字符，且不能使用保留词", status: 400 };
    }
    const res = await directoryStub(this.env).fetch("https://do/internal/site-claim", {
      method: "POST",
      body: JSON.stringify({ kind, handle: clean, userId: this.uid, address: this.address }),
    });
    if (!res.ok) {
      const err = await res.json<{ error?: string }>().catch(() => ({} as { error?: string }));
      return { ok: false, error: err.error || "无法保存站点短名", status: res.status };
    }
    return { ok: true, handle: clean };
  }

  private async ensureConfig(kind: SiteKind): Promise<SiteConfigRow> {
    const existing = this.configRow(kind);
    if (existing) return existing;
    let handle = await this.defaultHandle(kind, 0);
    if (this.env.DIRECTORY) {
      for (let i = 0; i < 5; i++) {
        const candidate = await this.defaultHandle(kind, i);
        const claimed = await this.claimHandle(kind, candidate);
        if (claimed.ok) {
          handle = claimed.handle;
          break;
        }
      }
    }
    const author = authorName(this.author());
    const defaultTitle = author ? `${author} · Blog` : "Blog";
    const now = Date.now();
    this.sql.exec(
      "INSERT OR IGNORE INTO site_config (kind, enabled, handle, title, description, updated) VALUES (?, 0, ?, ?, '', ?)",
      kind,
      handle,
      defaultTitle,
      now,
    );
    return this.configRow(kind)!;
  }

  private isPageVisible(cfg: SiteConfigRow, page: SitePageRow): boolean {
    if (!page.published || !page.snapshot) return false;
    if (page.visibility === "private") return false;
    if (page.visibility === "public") return true;
    return cfg.enabled === 1;
  }

  private visiblePages(cfg: SiteConfigRow): SitePageRow[] {
    return this.sql
      .exec<SitePageRow>("SELECT * FROM site_pages WHERE kind = ? AND published = 1", cfg.kind)
      .toArray()
      .filter((p) => this.isPageVisible(cfg, p));
  }

  private sortPosts(pages: SitePageRow[]): SitePageRow[] {
    return [...pages].sort((a, b) => {
      if (a.date && b.date && a.date !== b.date) return b.date.localeCompare(a.date);
      if (a.date !== b.date) return a.date ? -1 : 1;
      return (b.published_at || b.updated) - (a.published_at || a.updated);
    });
  }

  private pageUrl(origin: string, kind: SiteKind, handle: string, slug: string, isHome: boolean): string {
    const base = `${origin}${SITE_DEFS[kind].routePrefix}/${encodeURIComponent(handle)}`;
    return isHome ? base : `${base}/${encodeURIComponent(slug)}`;
  }

  private async noteCoverCandidates(noteId: string): Promise<{
    candidates: { key: string; id: string; name: string }[];
    coverOptions: { id: string; name: string }[];
    defaultCover: ShareCover;
  }> {
    const raw = this.notes().shareFiles(noteId);
    const map = new Map<string, { key: string; id: string; name: string }>();
    for (const { key, name } of raw) {
      if (!key || !["notes", "att", "files"].some((dir) => key.startsWith(`u/${this.uid}/${dir}/`))) continue;
      if (!isImageFileName(name)) continue;
      const id = await sha256(key);
      map.set(id, { key, id, name });
    }
    const candidates = [...map.values()];
    const coverOptions = candidates.map(({ id, name }) => ({ id, name }));
    const explicit = this.notes().shareCover(noteId);
    let defaultCover: ShareCover = { kind: "auto" };
    if (explicit?.kind === "url") {
      defaultCover = { kind: "url", url: explicit.url };
    } else if (explicit?.kind === "file") {
      const id = await sha256(explicit.key);
      const hit = candidates.find((c) => c.id === id);
      if (hit) defaultCover = { kind: "file", fileId: hit.id, name: hit.name };
    }
    return { candidates, coverOptions, defaultCover };
  }

  private getOg(kind: SiteKind, noteId: string): SiteOgRow | null {
    return this.sql
      .exec<SiteOgRow>(
        "SELECT cover_kind, mime, external_url, card_title, card_excerpt, updated FROM site_og WHERE kind = ? AND note_id = ?",
        kind,
        noteId,
      )
      .toArray()[0] ?? null;
  }

  private readOgBytes(kind: SiteKind, noteId: string): Uint8Array | null {
    const parts = this.sql
      .exec<{ bytes: ArrayBuffer }>(
        "SELECT bytes FROM site_og_parts WHERE kind = ? AND note_id = ? ORDER BY part",
        kind,
        noteId,
      )
      .toArray();
    if (!parts.length) return null;
    const total = parts.reduce((sum, p) => sum + p.bytes.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      const chunk = new Uint8Array(p.bytes);
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }

  private replaceOg(kind: SiteKind, noteId: string, record: SiteOgRow | null, bytes?: Uint8Array | null) {
    this.sql.exec("DELETE FROM site_og WHERE kind = ? AND note_id = ?", kind, noteId);
    this.sql.exec("DELETE FROM site_og_parts WHERE kind = ? AND note_id = ?", kind, noteId);
    if (!record) return;
    this.sql.exec(
      "INSERT INTO site_og (kind, note_id, cover_kind, mime, external_url, card_title, card_excerpt, updated) VALUES (?,?,?,?,?,?,?,?)",
      kind,
      noteId,
      record.cover_kind,
      record.mime,
      record.external_url,
      record.card_title,
      record.card_excerpt,
      record.updated,
    );
    if (bytes && bytes.byteLength > 0) {
      const chunk = 512 * 1024;
      for (let i = 0; i < bytes.byteLength; i += chunk) {
        this.sql.exec(
          "INSERT INTO site_og_parts (kind, note_id, part, bytes) VALUES (?,?,?,?)",
          kind,
          noteId,
          i,
          bytes.slice(i, i + chunk),
        );
      }
    }
  }

  private async loadCoverBlob(key: string): Promise<{ bytes: Uint8Array; mime: string } | null> {
    const obj = await this.env.FILES.get(key);
    if (!obj || obj.size <= 0 || obj.size > MAX_OG_COVER_BYTES) return null;
    const bytes = new Uint8Array(await obj.arrayBuffer());
    const mime = detectImageMime(bytes);
    return mime ? { bytes, mime } : null;
  }

  private allocSlug(kind: SiteKind, noteId: string, desired: string, isHome: boolean): string {
    if (isHome) return "index";
    const taken = new Set(
      this.sql
        .exec<{ slug: string }>("SELECT slug FROM site_pages WHERE kind = ? AND note_id != ?", kind, noteId)
        .toArray()
        .map((r) => r.slug),
    );
    if (!taken.has(desired)) return desired;
    for (let n = 2; n < 500; n++) {
      const next = `${desired}-${n}`;
      if (!taken.has(next)) return next;
    }
    return `${desired}-${noteId.slice(0, 6).toLowerCase()}`;
  }

  private async preparePublish(
    kind: SiteKind,
    noteId: string,
    sourceRev: number,
    rawCover?: unknown,
    rawCardPng?: unknown,
  ): Promise<{ ok: true; item: PreparedPublish } | { ok: false; error: string; status: number }> {
    const def = SITE_DEFS[kind];
    let file;
    try { file = this.notes().read({ id: noteId }); } catch { return { ok: false, error: "笔记不存在", status: 404 }; }
    if (file.note.kind !== "md" || file.content == null || !inSiteFolder(file.note.path, kind)) {
      return { ok: false, error: "只能发布个人库 blog 目录下的 Markdown 文章", status: 403 };
    }
    const stale = { ok: false, error: "原文已更改，请重新预览", status: 409 } as const;
    if (file.note.rev !== sourceRev) return stale;
    const fm = extractSiteFrontmatter(file.note.path, file.content, kind);
    if (fm.draft) {
      return { ok: false, error: "草稿（draft: true）不可公开发布，请先移除草稿标记", status: 409 };
    }
    const isHome = isSiteHomePath(file.note.path, kind);
    const siteList = this.notes().siteNotes(def.folders);
    const paths = siteList.map((n) => n.path);
    const idByPath = new Map(siteList.map((n) => [n.path, n.id]));
    const resolveTarget = (target: string): string | null => {
      const hit = resolveLink(target, paths, file.note.path);
      if (!hit) return null;
      return idByPath.get(hit) ?? null;
    };
    const content: ShareContent = {
      ...siteNoteContent(fm.title, file.content, resolveTarget),
      author: authorName(this.author()),
    };
    const snapshot = JSON.stringify(content);
    if (new TextEncoder().encode(snapshot).length > 1_800_000) {
      return { ok: false, error: "分享内容过大", status: 413 };
    }
    const excerpt = siteExcerpt(content, fm.summary, 150);
    const { candidates, defaultCover } = await this.noteCoverCandidates(noteId);

    let cover: ShareCover;
    if (rawCover === undefined || rawCover === null) {
      cover = defaultCover;
    } else if (typeof rawCover === "object" && !Array.isArray(rawCover)) {
      const c = rawCover as Record<string, unknown>;
      if (c.kind === "auto") cover = { kind: "auto" };
      else if (c.kind === "file" && typeof c.fileId === "string" && c.fileId) cover = { kind: "file", fileId: c.fileId };
      else if (c.kind === "url" && validCoverUrl(c.url)) cover = { kind: "url", url: c.url.trim() };
      else return { ok: false, error: "封面图片设置无效", status: 400 };
    } else {
      return { ok: false, error: "封面图片设置无效", status: 400 };
    }

    const now = Date.now();
    let ogRecord: SiteOgRow;
    let ogBytes: Uint8Array | null = null;
    if (cover.kind === "file") {
      const cand = candidates.find((c) => c.id === cover.fileId);
      if (!cand) return { ok: false, error: "封面图片不可用或格式不支持", status: 400 };
      const loaded = await this.loadCoverBlob(cand.key);
      if (!loaded) return { ok: false, error: "封面图片无效或超出 5 MB 限制", status: 400 };
      ogRecord = { cover_kind: "file", mime: loaded.mime, external_url: null, card_title: fm.title, card_excerpt: excerpt, updated: now };
      ogBytes = loaded.bytes;
    } else if (cover.kind === "url") {
      ogRecord = { cover_kind: "url", mime: "", external_url: cover.url, card_title: fm.title, card_excerpt: excerpt, updated: now };
    } else {
      if (rawCardPng !== undefined && rawCardPng !== null && rawCardPng !== "") {
        const decoded = decodeBase64Bytes(rawCardPng, MAX_OG_CARD_BYTES);
        const dims = decoded ? parsePngDimensions(decoded) : null;
        if (!decoded || !dims || dims.width !== OG_WIDTH || dims.height !== OG_HEIGHT) {
          return { ok: false, error: "封面卡片图片无效", status: 400 };
        }
        ogBytes = decoded;
      }
      ogRecord = { cover_kind: "auto", mime: "image/png", external_url: null, card_title: fm.title, card_excerpt: excerpt, updated: now };
    }

    const sourceHash = await sha256(`${file.note.path}\0${file.note.hash}`);
    return {
      ok: true,
      item: {
        noteId,
        sourceRev,
        path: file.note.path,
        isHome,
        title: fm.title,
        slug: fm.slug,
        date: fm.date,
        tags: fm.tags,
        excerpt,
        snapshot,
        sourceHash,
        ogRecord,
        ogBytes,
      },
    };
  }

  private async commitPrepared(
    kind: SiteKind,
    cfg: SiteConfigRow,
    items: PreparedPublish[],
  ): Promise<{ ok: true; count: number } | { ok: false; error: string; status: number }> {
    if (!items.length) return { ok: true, count: 0 };
    const now = Date.now();
    // 异步读取封面可能让出执行权；在单次事务内统一复核全部条目，避免部分发布。
    const committed = this.storage.transactionSync(() => {
      for (const item of items) {
        let latest;
        try { latest = this.notes().read({ id: item.noteId }); } catch { return false; }
        if (latest.note.rev !== item.sourceRev || latest.note.path !== item.path || !inSiteFolder(latest.note.path, kind)) {
          return false;
        }
      }
      for (const item of items) {
        const existing = this.sql
          .exec<SitePageRow>("SELECT * FROM site_pages WHERE kind = ? AND note_id = ?", kind, item.noteId)
          .toArray()[0];
        const slug = this.allocSlug(kind, item.noteId, item.slug, item.isHome);
        const visibility: SiteVisibility = existing?.visibility ?? "inherit";
        const version = (existing?.version ?? 0) + 1;
        const publishedAt = existing?.published_at || now;
        if (existing && existing.published && !item.isHome && existing.slug && existing.slug !== slug) {
          this.sql.exec(
            "INSERT INTO site_slug_history (kind, slug, note_id, updated) VALUES (?,?,?,?) ON CONFLICT(kind, slug) DO UPDATE SET note_id = excluded.note_id, updated = excluded.updated",
            kind,
            existing.slug,
            item.noteId,
            now,
          );
        }
        this.sql.exec("DELETE FROM site_slug_history WHERE kind = ? AND slug = ?", kind, slug);
        this.sql.exec(
          `INSERT INTO site_pages (
            kind, note_id, visibility, slug, path, title, excerpt, date, tags, is_home,
            published, snapshot, source_hash, version, updated, published_at, visits, readers
          ) VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?,?,?,?,?,?)
          ON CONFLICT(kind, note_id) DO UPDATE SET
            slug = excluded.slug, path = excluded.path, title = excluded.title, excerpt = excluded.excerpt,
            date = excluded.date, tags = excluded.tags, is_home = excluded.is_home,
            published = 1, snapshot = excluded.snapshot, source_hash = excluded.source_hash,
            version = excluded.version, updated = excluded.updated, published_at = excluded.published_at`,
          kind,
          item.noteId,
          visibility,
          slug,
          item.path,
          item.title,
          item.excerpt,
          item.date,
          JSON.stringify(item.tags),
          item.isHome ? 1 : 0,
          item.snapshot,
          item.sourceHash,
          version,
          now,
          publishedAt,
          existing?.visits ?? 0,
          existing?.readers ?? 0,
        );
        this.replaceOg(kind, item.noteId, { ...item.ogRecord, updated: now }, item.ogBytes);
      }
      this.sql.exec("UPDATE site_config SET updated = ? WHERE kind = ?", now, kind);
      return true;
    });
    if (!committed) return { ok: false, error: "原文已更改，请重新预览", status: 409 };
    // 整批提交完成后只登记一次短名，避免循环重复跨 DO 调用。
    await this.claimHandle(kind, cfg.handle);
    return { ok: true, count: items.length };
  }

  private async dashboard(kind: SiteKind, origin: string): Promise<SiteDashboard> {
    const def = SITE_DEFS[kind];
    const cfg = await this.ensureConfig(kind);
    const allowed = await this.publicAllowed();
    const notes = this.notes().siteNotes(def.folders);
    const stored = this.sql.exec<SitePageRow>("SELECT * FROM site_pages WHERE kind = ?", kind).toArray();
    const storedById = new Map(stored.map((r) => [r.note_id, r]));
    const liveIds = new Set(notes.map((n) => n.id));
    const folderName = notes.length ? notes[0].path.split("/")[0] : def.defaultFolder[this.notes().lang()];
    const hasIndex = notes.some((n) => isSiteHomePath(n.path, kind));

    const pages: SitePageAdmin[] = [];
    for (const n of notes) {
      const fm = extractSiteFrontmatter(n.path, n.content, kind);
      const isHome = isSiteHomePath(n.path, kind);
      const row = storedById.get(n.id);
      const currentHash = await sha256(`${n.path}\0${n.hash}`);
      const visibility: SiteVisibility = row?.visibility ?? "inherit";
      const published = row?.published === 1;
      const effectivePublic = allowed && published && (visibility === "public" || (visibility === "inherit" && cfg.enabled === 1));
      const slug = row?.slug || fm.slug;
      const { coverOptions, defaultCover } = await this.noteCoverCandidates(n.id);
      const og = this.getOg(kind, n.id);
      const currentCover: ShareCover = og
        ? og.cover_kind === "url" && og.external_url
          ? { kind: "url", url: og.external_url }
          : og.cover_kind === "file"
            ? defaultCover.kind === "file" ? defaultCover : { kind: "auto" }
            : { kind: "auto" }
        : defaultCover;
      const previewContent = siteNoteContent(fm.title, n.content);
      pages.push({
        noteId: n.id,
        sourceRev: n.rev,
        path: n.path,
        title: fm.title,
        excerpt: siteExcerpt(previewContent, fm.summary, 150),
        slug,
        date: fm.date,
        tags: fm.tags,
        isHome,
        draft: fm.draft,
        missing: false,
        visibility,
        published,
        effectivePublic,
        hasChanges: published ? row!.source_hash !== currentHash : true,
        version: row?.version ?? 0,
        updated: row?.updated ?? n.updated,
        publishedAt: row?.published_at ?? 0,
        visits: row?.visits ?? 0,
        readers: row?.readers ?? 0,
        url: this.pageUrl(origin, kind, cfg.handle, slug, isHome),
        coverOptions,
        defaultCover,
        currentCover,
      });
    }
    // 源笔记已移出目录或删除、但仍保留已发布快照的条目也列出，便于作者主动下架
    for (const row of stored) {
      if (liveIds.has(row.note_id) || !row.published) continue;
      const effectivePublic = allowed && (row.visibility === "public" || (row.visibility === "inherit" && cfg.enabled === 1));
      pages.push({
        noteId: row.note_id,
        sourceRev: 0,
        path: row.path,
        title: row.title,
        excerpt: row.excerpt,
        slug: row.slug,
        date: row.date,
        tags: safeTags(row.tags),
        isHome: row.is_home === 1,
        draft: false,
        missing: true,
        visibility: row.visibility,
        published: true,
        effectivePublic,
        hasChanges: false,
        version: row.version,
        updated: row.updated,
        publishedAt: row.published_at,
        visits: row.visits,
        readers: row.readers,
        url: this.pageUrl(origin, kind, cfg.handle, row.slug, row.is_home === 1),
        coverOptions: [],
        defaultCover: { kind: "auto" },
        currentCover: { kind: "auto" },
      });
    }
    pages.sort((a, b) => {
      if (a.isHome !== b.isHome) return a.isHome ? -1 : 1;
      return b.updated - a.updated;
    });

    const site: SiteConfigInfo = {
      kind,
      enabled: cfg.enabled === 1,
      handle: cfg.handle,
      title: cfg.title,
      description: cfg.description,
      siteUrl: `${origin}${def.routePrefix}/${encodeURIComponent(cfg.handle)}`,
      publicAllowed: allowed,
      folderName,
      hasFolder: notes.length > 0,
      hasIndex,
      updated: cfg.updated,
    };
    return { site, pages };
  }

  private siteHeader(cfg: SiteConfigRow, origin: string): SitePublicHeader {
    const def = SITE_DEFS[cfg.kind];
    return {
      kind: cfg.kind,
      handle: cfg.handle,
      title: cfg.title || authorName(this.author()) || "Blog",
      description: cfg.description || "",
      author: authorName(this.author()),
      enabled: cfg.enabled === 1,
      homeUrl: `${origin}${def.routePrefix}/${encodeURIComponent(cfg.handle)}`,
    };
  }

  private async resolvePublicTarget(
    kind: SiteKind,
    handle: string,
    slug: string | undefined,
  ): Promise<
    | { kind: "redirect"; cfg: SiteConfigRow; targetSlug: string }
    | { kind: "home"; cfg: SiteConfigRow; home: SitePageRow | null; posts: SitePageRow[]; visibleMap: Map<string, string> }
    | { kind: "article"; cfg: SiteConfigRow; page: SitePageRow; posts: SitePageRow[]; visibleMap: Map<string, string> }
    | null
  > {
    if (!(await this.publicAllowed())) return null;
    const cfg = this.configRow(kind);
    if (!cfg || cfg.handle.toLowerCase() !== handle.toLowerCase()) return null;
    const visible = this.visiblePages(cfg);
    const visibleMap = new Map<string, string>();
    for (const p of visible) {
      if (p.is_home && cfg.enabled === 1) visibleMap.set(p.note_id, "index");
      else if (!p.is_home) visibleMap.set(p.note_id, p.slug);
    }
    const posts = this.sortPosts(visible.filter((p) => !p.is_home));

    if (!slug) {
      if (cfg.enabled !== 1) return null;
      const home = visible.find((p) => p.is_home === 1) ?? null;
      return { kind: "home", cfg, home, posts, visibleMap };
    }

    const cleanSlug = decodeURIComponent(slug).trim().toLowerCase();
    const direct = visible.find((p) => !p.is_home && p.slug.toLowerCase() === cleanSlug);
    if (direct) return { kind: "article", cfg, page: direct, posts, visibleMap };

    const hist = this.sql
      .exec<{ note_id: string }>("SELECT note_id FROM site_slug_history WHERE kind = ? AND lower(slug) = ?", kind, cleanSlug)
      .toArray()[0];
    if (hist) {
      const moved = visible.find((p) => p.note_id === hist.note_id && !p.is_home);
      if (moved && moved.slug.toLowerCase() !== cleanSlug) {
        return { kind: "redirect", cfg, targetSlug: moved.slug };
      }
    }
    return null;
  }

  /** 只读 Open Graph 元数据（爬虫抓取用，绝不计入阅读/访问数）。 */
  async openOg(kind: SiteKind, handle: string, slug: string | undefined, origin: string): Promise<Response> {
    const def = SITE_DEFS[kind];
    const resolved = await this.resolvePublicTarget(kind, handle, slug);
    if (!resolved) return notFound();
    if (resolved.kind === "redirect") {
      return response({
        redirect: `${def.routePrefix}/${encodeURIComponent(resolved.cfg.handle)}/${encodeURIComponent(resolved.targetSlug)}`,
      });
    }
    if (resolved.kind === "home") {
      const { cfg, home } = resolved;
      const og = home ? this.getOg(kind, home.note_id) : null;
      let image = `${origin}${def.routePrefix}/og/${encodeURIComponent(cfg.handle)}.png?v=${home?.updated || cfg.updated || 1}`;
      let imageWidth: number | undefined = OG_WIDTH;
      let imageHeight: number | undefined = OG_HEIGHT;
      if (og?.cover_kind === "url" && og.external_url && validCoverUrl(og.external_url)) {
        image = og.external_url;
        imageWidth = undefined;
        imageHeight = undefined;
      } else if (og?.cover_kind === "file") {
        imageWidth = undefined;
        imageHeight = undefined;
      }
      return response({
        title: cfg.title || home?.title || "Blog",
        description: cfg.description || home?.excerpt || "",
        author: authorName(this.author()),
        url: `${origin}${def.routePrefix}/${encodeURIComponent(cfg.handle)}`,
        image,
        imageWidth,
        imageHeight,
        article: false,
      });
    }
    const { cfg, page } = resolved;
    const og = this.getOg(kind, page.note_id);
    let image = `${origin}${def.routePrefix}/og/${encodeURIComponent(cfg.handle)}/${encodeURIComponent(page.slug)}.png?v=${page.updated}`;
    let imageWidth: number | undefined = OG_WIDTH;
    let imageHeight: number | undefined = OG_HEIGHT;
    if (og?.cover_kind === "url" && og.external_url && validCoverUrl(og.external_url)) {
      image = og.external_url;
      imageWidth = undefined;
      imageHeight = undefined;
    } else if (og?.cover_kind === "file") {
      imageWidth = undefined;
      imageHeight = undefined;
    }
    return response({
      title: page.title,
      description: page.excerpt,
      author: authorName(this.author()),
      url: `${origin}${def.routePrefix}/${encodeURIComponent(cfg.handle)}/${encodeURIComponent(page.slug)}`,
      image,
      imageWidth,
      imageHeight,
      article: true,
    });
  }

  /** 只读 Open Graph 封面图 / 动态 1200x630 PNG 卡片（绝不计入阅读/访问数）。 */
  async openOgImage(kind: SiteKind, handle: string, slug: string | undefined, host: string): Promise<Response> {
    const resolved = await this.resolvePublicTarget(kind, handle, slug);
    if (!resolved || resolved.kind === "redirect") return new Response(null, { status: 404 });
    const imgResponse = (bytes: Uint8Array, mime: string) => new Response(bytes as BodyInit, {
      status: 200,
      headers: {
        "content-type": mime,
        "x-content-type-options": "nosniff",
        "cache-control": "no-cache",
        "referrer-policy": "no-referrer",
      },
    });
    const targetPage = resolved.kind === "article" ? resolved.page : resolved.home;
    if (targetPage) {
      const og = this.getOg(kind, targetPage.note_id);
      if (og?.cover_kind === "file") {
        const stored = this.readOgBytes(kind, targetPage.note_id);
        if (stored && og.mime) return imgResponse(stored, og.mime);
      } else if (og?.cover_kind === "auto") {
        const stored = this.readOgBytes(kind, targetPage.note_id);
        if (stored) return imgResponse(stored, "image/png");
      }
    }
    const title = resolved.kind === "article" ? resolved.page.title : (resolved.cfg.title || resolved.home?.title || "Blog");
    const excerpt = resolved.kind === "article" ? resolved.page.excerpt : (resolved.cfg.description || resolved.home?.excerpt || "");
    const fallback = await renderServerOgCardPng({
      title,
      excerpt,
      author: authorName(this.author()),
      host,
    });
    return imgResponse(fallback, "image/png");
  }

  /** 公开阅读接口（主页或单篇文章），独立统计阅读人数（UV）与访问次数（PV）。 */
  async openRead(
    kind: SiteKind,
    handle: string,
    slug: string | undefined,
    origin: string,
    visitor?: string,
  ): Promise<Response> {
    const def = SITE_DEFS[kind];
    const resolved = await this.resolvePublicTarget(kind, handle, slug);
    if (!resolved) return notFound();
    if (resolved.kind === "redirect") {
      return response({
        mode: "redirect",
        location: `${def.routePrefix}/${encodeURIComponent(resolved.cfg.handle)}/${encodeURIComponent(resolved.targetSlug)}`,
      });
    }
    const basePath = `${def.routePrefix}/${encodeURIComponent(resolved.cfg.handle)}`;
    const visitorSeed = typeof visitor === "string" && visitor.trim().length >= 8
      ? `v:${visitor.trim().slice(0, 128)}`
      : `anon:${crypto.randomUUID()}`;
    const now = Date.now();

    if (resolved.kind === "home") {
      const { cfg, home, posts, visibleMap } = resolved;
      const targetKey = home ? home.note_id : "__home__";
      const visitorHash = await sha256(`site:${kind}:${targetKey}:${visitorSeed}`);
      const isNew = this.storage.transactionSync(() => {
        const added = this.sql.exec(
          "INSERT OR IGNORE INTO site_visitors (kind, note_id, visitor, first_visit) VALUES (?,?,?,?)",
          kind,
          targetKey,
          visitorHash,
          now,
        ).rowsWritten > 0;
        if (home) {
          this.sql.exec(
            "UPDATE site_pages SET visits = visits + 1, readers = readers + ? WHERE kind = ? AND note_id = ?",
            added ? 1 : 0,
            kind,
            home.note_id,
          );
        } else {
          this.sql.exec(
            "UPDATE site_config SET home_visits = home_visits + 1, home_readers = home_readers + ? WHERE kind = ?",
            added ? 1 : 0,
            kind,
          );
        }
        return added;
      });
      const homeVisits = (home ? home.visits : cfg.home_visits) + 1;
      const homeReaders = Math.max((home ? home.readers : cfg.home_readers) + (isNew ? 1 : 0), 1);
      const homeContent = home?.snapshot
        ? resolveSiteContentLinks(JSON.parse(home.snapshot) as ShareContent, basePath, visibleMap)
        : null;
      const summaries: SitePublicPostSummary[] = posts.map((p) => ({
        slug: p.slug,
        title: p.title,
        excerpt: p.excerpt,
        date: p.date,
        tags: safeTags(p.tags),
        updated: p.updated,
        publishedAt: p.published_at,
        visits: p.visits,
        readers: p.readers,
        url: `${origin}${basePath}/${encodeURIComponent(p.slug)}`,
      }));
      const out: SitePublicHomeResponse = {
        mode: "home",
        site: this.siteHeader(cfg, origin),
        home: home && homeContent ? {
          title: home.title,
          content: homeContent,
          updated: home.updated,
          visits: homeVisits,
          readers: homeReaders,
        } : null,
        posts: summaries,
        stats: { visits: homeVisits, readers: homeReaders },
      };
      return response(out);
    }

    const { cfg, page, posts, visibleMap } = resolved;
    const visitorHash = await sha256(`site:${kind}:${page.note_id}:${visitorSeed}`);
    const isNew = this.storage.transactionSync(() => {
      const added = this.sql.exec(
        "INSERT OR IGNORE INTO site_visitors (kind, note_id, visitor, first_visit) VALUES (?,?,?,?)",
        kind,
        page.note_id,
        visitorHash,
        now,
      ).rowsWritten > 0;
      this.sql.exec(
        "UPDATE site_pages SET visits = visits + 1, readers = readers + ? WHERE kind = ? AND note_id = ?",
        added ? 1 : 0,
        kind,
        page.note_id,
      );
      return added;
    });
    const visits = page.visits + 1;
    const readers = Math.max(page.readers + (isNew ? 1 : 0), page.readers || 1);
    const content = resolveSiteContentLinks(JSON.parse(page.snapshot!) as ShareContent, basePath, visibleMap);
    const idx = cfg.enabled === 1 ? posts.findIndex((p) => p.note_id === page.note_id) : -1;
    const prev = idx > 0 ? {
      slug: posts[idx - 1].slug,
      title: posts[idx - 1].title,
      url: `${basePath}/${encodeURIComponent(posts[idx - 1].slug)}`,
    } : null;
    const next = idx >= 0 && idx + 1 < posts.length ? {
      slug: posts[idx + 1].slug,
      title: posts[idx + 1].title,
      url: `${basePath}/${encodeURIComponent(posts[idx + 1].slug)}`,
    } : null;
    const out: SitePublicArticleResponse = {
      mode: "article",
      site: this.siteHeader(cfg, origin),
      page: {
        slug: page.slug,
        title: page.title,
        excerpt: page.excerpt,
        date: page.date,
        tags: safeTags(page.tags),
        content,
        updated: page.updated,
        publishedAt: page.published_at,
        visits,
        readers,
        url: `${origin}${basePath}/${encodeURIComponent(page.slug)}`,
      },
      prev,
      next,
    };
    return response(out);
  }

  /** 作者管理接口：/api/sites/:kind/... */
  async route(req: Request, seg: string[], origin: string): Promise<Response> {
    const kindRaw = seg[1];
    if (!isSiteKind(kindRaw)) return fail("不支持的站点类型", 404);
    const kind: SiteKind = kindRaw;
    const def = SITE_DEFS[kind];

    if (req.method === "GET" && seg.length === 2) {
      return response(await this.dashboard(kind, origin));
    }
    if (req.method !== "POST") return fail("无效请求", 405);
    const b = await req.json<Record<string, unknown>>().catch(() => null);
    if (!b) return fail("无效请求");
    const cfg = await this.ensureConfig(kind);

    if (seg[2] === "init-folder" && seg.length === 3) {
      const lang = this.notes().lang();
      const folder = def.defaultFolder[lang];
      const homePath = `${folder}/${def.homeFile}`;
      if (!this.notes().exists(homePath)) {
        const author = authorName(this.author());
        const starter = lang === "en"
          ? `---\ntitle: ${author ? `${author}'s Blog` : "My Blog"}\n---\n\nWelcome to my blog. Articles placed inside \`${folder}/\` can be published here.\n`
          : `---\ntitle: ${author ? `${author} 的博客` : "我的博客"}\n---\n\n欢迎来到我的博客。放在 \`${folder}/\` 目录下的文章可以公开发布到这里。\n`;
        await this.notes().saveMd({ path: homePath, baseRev: 0, content: starter }, null);
      }
      return response(await this.dashboard(kind, origin));
    }

    if (seg[2] === "config" && seg.length === 3) {
      const allowed = await this.publicAllowed();
      const nextEnabled = typeof b.enabled === "boolean" ? (b.enabled ? 1 : 0) : cfg.enabled;
      if (nextEnabled === 1 && !allowed) return fail("不允许公开分享", 403);
      let nextHandle = cfg.handle;
      if (typeof b.handle === "string" && b.handle.trim().toLowerCase() !== cfg.handle.toLowerCase()) {
        const claimed = await this.claimHandle(kind, b.handle);
        if (!claimed.ok) return fail(claimed.error, claimed.status);
        nextHandle = claimed.handle;
      } else {
        await this.claimHandle(kind, cfg.handle);
      }
      const nextTitle = typeof b.title === "string" ? b.title.trim().slice(0, 80) : cfg.title;
      const nextDesc = typeof b.description === "string" ? b.description.trim().slice(0, 240) : cfg.description;
      this.sql.exec(
        "UPDATE site_config SET enabled = ?, handle = ?, title = ?, description = ?, updated = ? WHERE kind = ?",
        nextEnabled,
        nextHandle,
        nextTitle,
        nextDesc,
        Date.now(),
        kind,
      );
      return response(await this.dashboard(kind, origin));
    }

    if (seg[2] === "publish-all" && seg.length === 3) {
      if (!(await this.publicAllowed())) return fail("不允许公开分享", 403);
      // 只处理作者在面板中看到的版本。先核对整个列表并预准备全部封面/快照，再一次性原子落库。
      if (!Array.isArray(b.pages) || !b.pages.length) return fail("无效请求");
      const notes = new Map(this.notes().siteNotes(def.folders).map((n) => [n.id, n]));
      const selected = new Map<string, SitePublishItem>();
      for (const item of b.pages) {
        if (!item || typeof item.noteId !== "string" || !Number.isSafeInteger(item.sourceRev) ||
            selected.has(item.noteId)) return fail("无效请求");
        if (notes.get(item.noteId)?.rev !== item.sourceRev) return fail("原文已更改，请重新预览", 409);
        selected.set(item.noteId, item);
      }
      const stored = new Map(
        this.sql.exec<SitePageRow>("SELECT * FROM site_pages WHERE kind = ?", kind).toArray().map((r) => [r.note_id, r]),
      );
      const prepared: PreparedPublish[] = [];
      const skippedDrafts: string[] = [];
      for (const item of selected.values()) {
        const n = notes.get(item.noteId)!;
        const row = stored.get(n.id);
        if (row?.visibility === "private") continue;
        const fm = extractSiteFrontmatter(n.path, n.content, kind);
        if (fm.draft) {
          skippedDrafts.push(fm.title);
          continue;
        }
        const currentHash = await sha256(`${n.path}\0${n.hash}`);
        if (row?.published && row.source_hash === currentHash) continue;
        const res = await this.preparePublish(kind, n.id, item.sourceRev, undefined, item.ogCardPng);
        if (!res.ok) return fail(res.error, res.status);
        prepared.push(res.item);
      }
      const committed = await this.commitPrepared(kind, cfg, prepared);
      if (!committed.ok) return fail(committed.error, committed.status);
      return response({ ...(await this.dashboard(kind, origin)), publishedCount: committed.count, skippedDrafts });
    }

    if (seg[2] === "unpublish-all" && seg.length === 3) {
      const now = Date.now();
      this.storage.transactionSync(() => {
        this.sql.exec("UPDATE site_config SET enabled = 0, updated = ? WHERE kind = ?", now, kind);
        this.sql.exec("UPDATE site_pages SET published = 0, snapshot = NULL, updated = ? WHERE kind = ?", now, kind);
        this.sql.exec("DELETE FROM site_og WHERE kind = ?", kind);
        this.sql.exec("DELETE FROM site_og_parts WHERE kind = ?", kind);
      });
      return response(await this.dashboard(kind, origin));
    }

    if (seg[2] === "pages" && seg[3]) {
      const noteId = decodeURIComponent(seg[3]);
      const action = seg[4];
      if (action === "visibility") {
        if (!isSiteVisibility(b.visibility)) return fail("无效的可见性设置");
        const existing = this.sql
          .exec<SitePageRow>("SELECT * FROM site_pages WHERE kind = ? AND note_id = ?", kind, noteId)
          .toArray()[0];
        if (existing) {
          this.sql.exec(
            "UPDATE site_pages SET visibility = ?, updated = ? WHERE kind = ? AND note_id = ?",
            b.visibility,
            Date.now(),
            kind,
            noteId,
          );
        } else {
          let file;
          try { file = this.notes().read({ id: noteId }); } catch { return fail("笔记不存在", 404); }
          if (file.note.kind !== "md" || !inSiteFolder(file.note.path, kind)) {
            return fail("只能管理个人库 blog 目录下的 Markdown 文章", 403);
          }
          const fm = extractSiteFrontmatter(file.note.path, file.content ?? "", kind);
          const isHome = isSiteHomePath(file.note.path, kind);
          const slug = this.allocSlug(kind, noteId, fm.slug, isHome);
          this.sql.exec(
            `INSERT INTO site_pages (kind, note_id, visibility, slug, path, title, excerpt, date, tags, is_home, published, updated)
             VALUES (?,?,?,?,?,?,?,?,?,?,0,?)`,
            kind,
            noteId,
            b.visibility,
            slug,
            file.note.path,
            fm.title,
            fm.summary,
            fm.date,
            JSON.stringify(fm.tags),
            isHome ? 1 : 0,
            Date.now(),
          );
        }
        return response(await this.dashboard(kind, origin));
      }
      if (action === "publish") {
        if (!(await this.publicAllowed())) return fail("不允许公开分享", 403);
        if (!Number.isSafeInteger(b.sourceRev)) return fail("无效请求");
        const prep = await this.preparePublish(kind, noteId, b.sourceRev as number, b.cover, b.ogCardPng);
        if (!prep.ok) return fail(prep.error, prep.status);
        const committed = await this.commitPrepared(kind, cfg, [prep.item]);
        if (!committed.ok) return fail(committed.error, committed.status);
        return response(await this.dashboard(kind, origin));
      }
      if (action === "unpublish") {
        const now = Date.now();
        this.storage.transactionSync(() => {
          this.sql.exec(
            "UPDATE site_pages SET published = 0, snapshot = NULL, updated = ? WHERE kind = ? AND note_id = ?",
            now,
            kind,
            noteId,
          );
          this.replaceOg(kind, noteId, null, null);
        });
        return response(await this.dashboard(kind, origin));
      }
    }

    return fail("无效请求", 404);
  }
}

function safeTags(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}
