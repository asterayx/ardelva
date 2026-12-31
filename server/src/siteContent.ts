// 个人目录站点发布（当前支持 blog/，架构按 SiteKind 参数化，未来可直接扩展 docs/ 等文档站）。
// 网页端与服务端共用类型与纯函数，不包含任何平台依赖。

import { parser } from "@lezer/markdown";
import { parseProperties, splitFrontmatterBlock } from "./notes/properties";
import { baseName } from "./notes/paths";
import { shareExcerpt, shareText, type ShareContent, type ShareCover } from "./shareContent";

export type SiteKind = "blog";
export type SiteVisibility = "inherit" | "public" | "private";

export interface SiteDef {
  kind: SiteKind;
  routePrefix: string;
  folders: readonly string[];
  defaultFolder: { zh: string; en: string };
  homeFile: string;
}

export const SITE_DEFS: Record<SiteKind, SiteDef> = {
  blog: {
    kind: "blog",
    routePrefix: "/b",
    folders: ["blog", "博客"],
    defaultFolder: { zh: "blog", en: "blog" },
    homeFile: "index.md",
  },
};

export const RESERVED_SITE_HANDLES = new Set([
  "admin", "api", "app", "auth", "blog", "docs", "help", "home", "index",
  "l", "b", "d", "f", "c", "s", "og", "org", "settings", "static", "assets",
  "www", "support", "about", "login", "logout", "register", "new", "edit",
  "share", "shares", "ardelva",
]);

export function isSiteKind(value: unknown): value is SiteKind {
  return typeof value === "string" && value in SITE_DEFS;
}

export function isSiteVisibility(value: unknown): value is SiteVisibility {
  return value === "inherit" || value === "public" || value === "private";
}

export function validSiteHandle(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const h = value.trim().toLowerCase();
  return /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/.test(h) && !h.includes("--") && !RESERVED_SITE_HANDLES.has(h);
}

/** 路径是否位于指定站点的个人目录下（拒绝 .. 与越界路径）。 */
export function inSiteFolder(path: string, kind: SiteKind): boolean {
  const clean = path.normalize("NFC").replace(/\\/g, "/").trim();
  if (!clean || clean.startsWith("/") || clean.split("/").includes("..")) return false;
  const lower = clean.toLowerCase();
  return SITE_DEFS[kind].folders.some((f) => lower.startsWith(f.toLowerCase() + "/"));
}

/** 是否为站点目录首页（例如 blog/index.md 或 博客/index.md）。 */
export function isSiteHomePath(path: string, kind: SiteKind): boolean {
  if (!inSiteFolder(path, kind)) return false;
  const clean = path.normalize("NFC").replace(/\\/g, "/").trim().toLowerCase();
  const home = SITE_DEFS[kind].homeFile.toLowerCase();
  return SITE_DEFS[kind].folders.some((f) => clean === `${f.toLowerCase()}/${home}`);
}

/** 剥离根目录前缀，得到站点内相对路径（不含 .md）。 */
export function siteRelativePath(path: string, kind: SiteKind): string {
  const clean = path.normalize("NFC").replace(/\\/g, "/").trim();
  const lower = clean.toLowerCase();
  for (const f of SITE_DEFS[kind].folders) {
    const prefix = f.toLowerCase() + "/";
    if (lower.startsWith(prefix)) {
      return clean.slice(prefix.length).replace(/\.md$/i, "");
    }
  }
  return clean.replace(/\.md$/i, "");
}

const RESERVED_SLUGS = new Set(["og", "index", "feed", "rss", "sitemap"]);

export function normalizeSiteSlug(raw: string, fallbackId = "post"): string {
  const cleaned = raw
    .normalize("NFC")
    .trim()
    .replace(/\.md$/i, "")
    .replace(/[\/\\]+/g, "-")
    .replace(/[\s_]+/g, "-")
    .replace(/[^\p{L}\p{N}-]+/gu, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase()
    .slice(0, 100);
  if (!cleaned || RESERVED_SLUGS.has(cleaned)) {
    return fallbackId.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 12) || "post";
  }
  return cleaned;
}

export interface SiteFrontmatter {
  title: string;
  summary: string;
  slug: string;
  date: string;
  tags: string[];
  draft: boolean;
}

function stripYamlComment(raw: string): string {
  let q: string | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (q) {
      if (ch === "\\" && q === '"') { i++; continue; }
      if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    if (ch === "#" && (i === 0 || raw[i - 1] === " " || raw[i - 1] === "\t")) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function unquoteYamlScalar(raw: string): string | null {
  const s = stripYamlComment(raw);
  if (!s || /^[|>[{&*!]/.test(s)) return null;
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try { return JSON.parse(s) as string; } catch { return s.slice(1, -1); }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

const FM_TOP_KEY = /^([^\s:#\-'"[{][^:]*?|"[^"]*"|'[^']*'):(?:[ \t]+(.*?))?[ \t]*$/;

/** 从 Markdown frontmatter 提取站点文章元数据，其中 draft: true 作为单向防误发安全刹车。 */
export function extractSiteFrontmatter(path: string, body: string, kind: SiteKind): SiteFrontmatter {
  let title = baseName(path);
  let summary = "";
  let slug = "";
  let date = "";
  let tags: string[] = [];
  let draft = false;

  const fm = splitFrontmatterBlock(body);
  if (fm) {
    const props = parseProperties(fm.fm);
    if (props) {
      for (const prop of props) {
        const key = prop.key.trim().toLowerCase();
        if (key === "title" && typeof prop.value === "string" && prop.value.trim()) {
          title = prop.value.trim().slice(0, 120);
        } else if ((key === "summary" || key === "description" || key === "excerpt") && typeof prop.value === "string") {
          summary = prop.value.trim().slice(0, 240);
        } else if (key === "slug" && typeof prop.value === "string" && prop.value.trim()) {
          slug = prop.value.trim();
        } else if ((key === "date" || key === "published") && typeof prop.value === "string" && prop.value.trim()) {
          date = prop.value.trim().slice(0, 32);
        } else if (key === "tags" && Array.isArray(prop.value)) {
          tags = prop.value.map((x) => String(x).trim()).filter(Boolean).slice(0, 12);
        } else if (key === "draft") {
          draft ||= prop.value === true || (typeof prop.value === "string" && prop.value.trim().toLowerCase() === "true");
        }
      }
    } else {
      // 含注释或复杂语法导致 parseProperties 退回原文时，仍提取顶层标量字段并保留 draft: true 单向安全刹车
      for (const line of fm.fm.split(/\r?\n/)) {
        if (/^\s*(?:draft|"draft"|'draft')\s*:\s*(?:true|"true"|'true')(?:\s+#.*)?\s*$/i.test(line)) draft = true;
        const m = FM_TOP_KEY.exec(line);
        if (!m) continue;
        const key = (unquoteYamlScalar(m[1]) ?? "").trim().toLowerCase();
        const val = unquoteYamlScalar(m[2] ?? "");
        if (!val) continue;
        const trimmed = val.trim();
        if (!trimmed) continue;
        if (key === "title") title = trimmed.slice(0, 120);
        else if (key === "summary" || key === "description" || key === "excerpt") summary = trimmed.slice(0, 240);
        else if (key === "slug") slug = trimmed;
        else if (key === "date" || key === "published") date = trimmed.slice(0, 32);
        else if (key === "draft" && trimmed.toLowerCase() === "true") draft = true;
      }
    }
  }
  const rel = siteRelativePath(path, kind);
  const finalSlug = isSiteHomePath(path, kind) ? "index" : normalizeSiteSlug(slug || rel, title);
  return { title, summary, slug: finalSlug, date, tags, draft };
}

const SITE_LINK_PREFIX = "ardelva-site://";
const SITE_REF_TOKEN = /\[\[ARDELVA_SITE_REF:([A-Za-z0-9-]+)\|([^\]]+)\]\]/g;

/**
 * 构建站点文章快照：与 noteContent 同等安全边界（剥离 %%批注%%、HTML、动态查询、外部图片/外链），
 * 同时保留指向同一站点内其他笔记的双链占位符，阅读时仅对「当前仍公开可见」的目标解析为站内链接，
 * 目标被隐藏或下架时立即自动降级为纯文本。
 */
export function siteNoteContent(
  title: string,
  body: string,
  resolveWikiTarget?: (target: string) => string | null,
): ShareContent {
  const end = splitFrontmatterBlock(body)?.end ?? 0;
  const raw = body.slice(end);
  let hidden = false;
  const scrub = (part: string) => {
    const pieces = part.split("%%");
    const visible: string[] = [];
    for (const [i, piece] of pieces.entries()) {
      if (i) hidden = !hidden;
      if (!hidden) visible.push(piece);
    }
    return visible.join("").replace(/(!?)\[\[([^\]\n]+)\]\]/g, (_, embed, target: string) => {
      const [pathPart, ...alias] = target.split("|");
      const label = (alias.join("|") || pathPart.split("#")[0].split("/").pop() || "").trim();
      if (embed) return "［附件］";
      if (resolveWikiTarget && label) {
        const cleanTarget = pathPart.split("#")[0].trim();
        const refId = cleanTarget ? resolveWikiTarget(cleanTarget) : null;
        if (refId && /^[A-Za-z0-9-]+$/.test(refId)) {
          const safeLabel = label.replace(/[\]\n\r]/g, "");
          if (safeLabel) return `[[ARDELVA_SITE_REF:${refId}|${safeLabel}]]`;
        }
      }
      return label;
    });
  };
  const parts: string[] = [];
  let offset = 0;
  parser.parse(raw).iterate({ enter({ name, from, to }) {
    if (!["FencedCode", "CodeBlock", "InlineCode"].includes(name)) return;
    parts.push(scrub(raw.slice(offset, from)));
    if (!hidden) parts.push(raw.slice(from, to));
    offset = to;
    return false;
  }});
  const scrubbed = parts.join("") + scrub(raw.slice(offset));
  return { title, blocks: [{ role: "note", text: shareText(scrubbed) }] };
}

/** 阅读时把已公开目标的站点内链占位符解析为安全相对链接，隐藏/未发布目标降级为纯文本。 */
export function resolveSiteContentLinks(
  content: ShareContent,
  basePath: string,
  visibleSlugById: Map<string, string>,
): ShareContent {
  const resolveText = (text: string): string => {
    if (!text.includes("ARDELVA_SITE_REF:")) return text;
    return text.replace(SITE_REF_TOKEN, (_, id: string, label: string) => {
      const slug = visibleSlugById.get(id);
      if (!slug) return label;
      const href = slug === "index" ? basePath : `${basePath}/${encodeURIComponent(slug)}`;
      const escapedLabel = label.replace(/([\\\[\]])/g, "\\$1");
      return `[${escapedLabel}](${href})`;
    });
  };
  return {
    ...content,
    blocks: content.blocks.map((b) => ({ ...b, text: resolveText(b.text) })),
  };
}

export function siteExcerpt(content: ShareContent, summaryOverride?: string, maxLen = 150): string {
  if (summaryOverride && summaryOverride.trim()) {
    const chars = Array.from(summaryOverride.trim().replace(/\s+/g, " "));
    return chars.length <= maxLen ? chars.join("") : chars.slice(0, maxLen - 1).join("").trimEnd() + "…";
  }
  // 摘要不随目标文章的可见性变化，先把引用还原成标签再截断。
  return shareExcerpt(resolveSiteContentLinks(content, "", new Map()), maxLen);
}

export function isSiteInternalHref(href: string | undefined, routePrefix: string): boolean {
  return typeof href === "string" && (href === routePrefix || href.startsWith(routePrefix + "/"));
}

// MARK: API / 前后端共享类型

export interface SiteConfigInfo {
  kind: SiteKind;
  enabled: boolean;
  handle: string;
  title: string;
  description: string;
  siteUrl: string;
  publicAllowed: boolean;
  folderName: string;
  hasFolder: boolean;
  hasIndex: boolean;
  updated: number;
}

export interface SitePublishItem {
  noteId: string;
  sourceRev: number;
  ogCardPng?: string;
}

export interface SitePageAdmin {
  noteId: string;
  sourceRev: number;
  path: string;
  title: string;
  excerpt: string;
  slug: string;
  date: string;
  tags: string[];
  isHome: boolean;
  draft: boolean;
  missing: boolean;
  visibility: SiteVisibility;
  published: boolean;
  effectivePublic: boolean;
  hasChanges: boolean;
  version: number;
  updated: number;
  publishedAt: number;
  visits: number;
  readers: number;
  url: string;
  coverOptions: { id: string; name: string }[];
  defaultCover: ShareCover;
  currentCover: ShareCover;
}

export interface SiteDashboard {
  site: SiteConfigInfo;
  pages: SitePageAdmin[];
}

export interface SitePublicPostSummary {
  slug: string;
  title: string;
  excerpt: string;
  date: string;
  tags: string[];
  updated: number;
  publishedAt: number;
  visits: number;
  readers: number;
  url: string;
}

export interface SitePublicHeader {
  kind: SiteKind;
  handle: string;
  title: string;
  description: string;
  author: string | null;
  enabled: boolean;
  homeUrl: string;
}

export interface SitePublicHomeResponse {
  mode: "home";
  site: SitePublicHeader;
  home: {
    title: string;
    content: ShareContent;
    updated: number;
    visits: number;
    readers: number;
  } | null;
  posts: SitePublicPostSummary[];
  stats: { visits: number; readers: number };
}

export interface SitePublicArticleResponse {
  mode: "article";
  site: SitePublicHeader;
  page: {
    slug: string;
    title: string;
    excerpt: string;
    date: string;
    tags: string[];
    content: ShareContent;
    updated: number;
    publishedAt: number;
    visits: number;
    readers: number;
    url: string;
  };
  prev: { slug: string; title: string; url: string } | null;
  next: { slug: string; title: string; url: string } | null;
}

export interface SitePublicRedirectResponse {
  mode: "redirect";
  location: string;
}

export type SitePublicResponse =
  | SitePublicHomeResponse
  | SitePublicArticleResponse
  | SitePublicRedirectResponse;

export const SITE_INTERNAL_LINK_SCHEME = SITE_LINK_PREFIX;
