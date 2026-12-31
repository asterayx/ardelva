// 页面查询块 ```pages：按类型、文件夹、标签、链接、属性、日期列出一批页面，显示成列表 / 卡片 / 时间线 / 表格。
// 实体页用它汇聚提到自己的记录（links: this），视图页、回顾、博客首页都靠它。
// 网页和服务器共用（网页渲染，服务器给助理读查询结果）。
//
// 每行一个条件，中英文键都可以：
//   type: 会议, 邮件            类型（属性 type，多个是「或」）       类型: …
//   folder: 客户                在这个文件夹里（含子文件夹）          文件夹: …
//   tag: 重要                   带这个标签                          标签: …
//   links: this                 链接到这篇（或 [[某篇]]）            链接到: …
//   children: this              属性「上级」是这篇的页面（子页面）      子页面: …
//   where: 状态 = 草稿          属性条件（= != > < >= <= 包含），可以写多行   条件: …
//   where: 组织 包含 this       属性值指的是这篇（文件名或别名，文字或 [[链接]] 都行）
//   from: 2026-11-01 / to: …    日期范围（含），值可以是 this.属性      从: / 到: …
//   days: 30                    最近 N 天                            最近: …
//   sort: date desc             排序：date / updated / created / title / 任意属性，asc 或 desc   排序: …
//   limit: 20                   最多几篇（默认 50）                    数量: …
//   view: timeline              list / cards / timeline / table       显示: 列表 / 卡片 / 时间线 / 表格
//   fields: 状态, 来源           表格的列（属性名）                     列: …
//
// 属性名两种语言都认：条件、排序、列、this.属性 里写的属性名在页面上找不到时，按 PROP_ALIASES 找另一种语言的写法
// （where: organization contains X 也能查到写了「组织」的页面）。类型名按 canonicalType 统一。
import { baseName, linkKey, pathKey } from "./paths";
import type { PropValue } from "./properties";
import { canonicalType, typeName } from "./pagetypes";
import type { NoteLang } from "./lang";

/// app 自己读写的属性名：中文 ↔ 英文（英文账号新写的笔记用英文）
export const PROP_NAMES_EN: Record<string, string> = {
  上级: "parent", 读者: "audience", 来源: "source", 状态: "status", 从: "from", 到: "to", 组织: "organization", 职位: "role",
  电话: "phone", 邮箱: "email", 人: "person", 关系: "relationship", 行业: "industry", 网站: "website", 日期: "date",
};
const PROP_ALIASES: Record<string, string> = Object.fromEntries(Object.entries(PROP_NAMES_EN).flatMap(([zh, en]) => [[zh, en], [en, zh]]));
/// 读属性：key 没有时试另一种语言的写法
export function propAlias(props: Record<string, PropValue>, key: string): PropValue | undefined {
  if (props[key] !== undefined) return props[key];
  const alt = PROP_ALIASES[key] ?? PROP_ALIASES[key.toLowerCase()];
  return alt !== undefined ? props[alt] : undefined;
}

export type PageView = "list" | "cards" | "timeline" | "table";

/// 查询用的页面索引（服务器从笔记库算出来，网页拉取后缓存）
export interface PageEntry {
  id: string;
  path: string;
  title: string;
  type: string;
  props: Record<string, PropValue>;
  tags: string[];
  /// 链接到的笔记（linkKey）
  links: string[];
  /// 页面的日期（属性 date / 日期 / start，否则创建日期），YYYY-MM-DD
  date: string;
  mtime: number;
  created: number;
  /// 正文开头一段（去掉属性、标题、代码块）
  excerpt: string;
}

export interface WhereCond { key: string; op: "=" | "!=" | ">" | "<" | ">=" | "<=" | "包含"; value: string }

export interface PageQuery {
  types: string[];
  folders: string[];
  tags: string[];
  links: string[];
  children: string[];
  where: WhereCond[];
  from: string | null;
  to: string | null;
  days: number | null;
  sort: { key: string; desc: boolean };
  limit: number;
  view: PageView;
  fields: string[];
  errors: string[];
}

const KEYS: Record<string, string> = {
  type: "type", 类型: "type", folder: "folder", 文件夹: "folder", path: "folder", tag: "tag", 标签: "tag",
  links: "links", 链接到: "links", children: "children", subpages: "children", 子页面: "children", 下级: "children", where: "where", 条件: "where", from: "from", 从: "from", to: "to", 到: "to",
  days: "days", 最近: "days", sort: "sort", 排序: "sort", limit: "limit", 数量: "limit", view: "view", 显示: "view", fields: "fields", 列: "fields",
};
const VIEWS: Record<string, PageView> = { list: "list", 列表: "list", cards: "cards", 卡片: "cards", timeline: "timeline", 时间线: "timeline", table: "table", 表格: "table" };
const SORT_KEYS: Record<string, string> = { date: "date", 日期: "date", updated: "updated", 更新: "updated", mtime: "updated", created: "created", 创建: "created", title: "title", 标题: "title" };
const OPS = ["!=", ">=", "<=", "=", ">", "<", " 包含 ", " contains "];

const splitList = (v: string) => v.split(/[,，、]|\s+或\s+|\s+or\s+/i).map((s) => s.trim().replace(/^\[\[|\]\]$/g, "").replace(/^#/, "")).filter(Boolean);

export function parsePageQuery(src: string): PageQuery {
  const q: PageQuery = { types: [], folders: [], tags: [], links: [], children: [], where: [], from: null, to: null, days: null, sort: { key: "date", desc: true }, limit: 50, view: "list", fields: [], errors: [] };
  for (const raw of src.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") && !line.includes(":")) continue;
    const m = /^([^:：]+)[:：]\s*(.*)$/.exec(line);
    const key = m ? KEYS[m[1].trim().toLowerCase()] ?? KEYS[m[1].trim()] : undefined;
    if (!m || !key) { q.errors.push(line); continue; }
    const v = m[2].trim();
    switch (key) {
      case "type": q.types.push(...splitList(v)); break;
      case "folder": q.folders.push(...splitList(v).map((f) => f.replace(/^\/+|\/+$/g, ""))); break;
      case "tag": q.tags.push(...splitList(v)); break;
      case "links": q.links.push(...splitList(v)); break;
      case "children": q.children.push(...splitList(v)); break;
      case "from": q.from = v || null; break;
      case "to": q.to = v || null; break;
      case "days": { const n = parseInt(v, 10); if (n > 0) q.days = n; else q.errors.push(line); break; }
      case "limit": { const n = parseInt(v, 10); if (n > 0) q.limit = Math.min(n, 500); else q.errors.push(line); break; }
      case "view": { const x = VIEWS[v.toLowerCase()] ?? VIEWS[v]; if (x) q.view = x; else q.errors.push(line); break; }
      case "fields": q.fields = splitList(v); break;
      case "sort": {
        const [k, dir] = v.split(/\s+/);
        q.sort = { key: SORT_KEYS[k?.toLowerCase() ?? ""] ?? k ?? "date", desc: !/^(asc|升序|正序)$/i.test(dir ?? "desc") };
        break;
      }
      case "where": {
        const op = OPS.find((o) => v.includes(o));
        if (!op) { q.errors.push(line); break; }
        const i = v.indexOf(op);
        const k = v.slice(0, i).trim(), val = v.slice(i + op.length).trim().replace(/^["'「]|["'」]$/g, "");
        if (!k) { q.errors.push(line); break; }
        q.where.push({ key: k, op: (op.trim() === "contains" ? "包含" : op.trim()) as WhereCond["op"], value: val });
        break;
      }
    }
  }
  return q;
}

export interface PageQueryContext {
  /// 查询块所在的页面（this）
  self?: { path: string; props: Record<string, PropValue> } | null;
  today: string;
  /// 不出现在结果里的文件夹（模板）
  exclude?: string[];
}

const asText = (v: PropValue | undefined): string => (v === null || v === undefined ? "" : Array.isArray(v) ? v.join(", ") : String(v));

/// 值里的 this / this.属性 换成当前页面的
function resolveThis(v: string, ctx: PageQueryContext): string {
  const m = /^this\.(.+)$/i.exec(v.trim());
  if (m) return asText(ctx.self ? propAlias(ctx.self.props, m[1].trim()) : undefined).slice(0, 10) || "";
  return v;
}

const addDays = (d: string, n: number) => {
  const t = new Date(d + "T00:00:00Z");
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};

function propOf(e: PageEntry, key: string): PropValue | undefined {
  switch (key) {
    case "date": return e.date;
    case "title": return e.title;
    case "type": return e.type;
    case "path": return e.path;
    case "tags": return e.tags;
    default: return propAlias(e.props, key);
  }
}

/// 「where: 组织 包含 this」：属性值（文字或 [[链接]]，可以写多个）指的是当前页面——文件名或别名对得上
function refersToSelf(pv: PropValue | undefined, ctx: PageQueryContext): boolean {
  if (!ctx.self) return false;
  const norm = (s: string) => s.normalize("NFKC").trim().toLowerCase();
  const names = new Set([baseName(ctx.self.path), ...[ctx.self.props.aliases, ctx.self.props.alias].flatMap((v) => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? [v] : []))].map(norm).filter(Boolean));
  const items = (Array.isArray(pv) ? pv.map(String) : typeof pv === "string" ? [pv] : []).flatMap((x) => x.split(/[,，、]/));
  return items.some((x) => names.has(norm(baseName(x.trim().replace(/^\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]$/, "$1")))));
}

function matchWhere(e: PageEntry, w: WhereCond, ctx: PageQueryContext): boolean {
  const pv = propOf(e, w.key);
  if (/^this$/i.test(w.value.trim()) && w.op !== ">" && w.op !== "<" && w.op !== ">=" && w.op !== "<=") {
    const hit = refersToSelf(pv, ctx);
    return w.op === "!=" ? !hit : hit;
  }
  const target = resolveThis(w.value, ctx);
  if (w.op === "包含") return Array.isArray(pv) ? pv.some((x) => String(x) === target || String(x).includes(target)) : asText(pv).includes(target);
  const a = Array.isArray(pv) ? null : pv;
  if (w.op === "=" || w.op === "!=") {
    const eq = Array.isArray(pv) ? pv.map(String).includes(target) : asText(a) === target || (target === "" && (a === null || a === undefined));
    return w.op === "=" ? eq : !eq;
  }
  if (a === null || a === undefined || a === "") return false;
  const na = Number(a), nb = Number(target);
  const cmp = !isNaN(na) && !isNaN(nb) && target !== "" ? na - nb : String(a).localeCompare(target);
  return w.op === ">" ? cmp > 0 : w.op === "<" ? cmp < 0 : w.op === ">=" ? cmp >= 0 : cmp <= 0;
}

/// 页面的上级（属性「上级」，英文 parent，写成 [[某篇]]）：本地链接表示的父子关系，和文件放在哪个文件夹无关
export const PARENT_KEY = "上级";
export const PARENT_KEY_EN = "parent";
export const PARENT_KEYS = [PARENT_KEY, PARENT_KEY_EN];

/// 「上级」属性里的链接目标（去掉 [[ ]]、别名和 #小节）；没有为 null
export function parentTarget(props: Record<string, PropValue>): string | null {
  const v = props[PARENT_KEY] ?? props[PARENT_KEY_EN];
  const s = Array.isArray(v) ? v[0] : v;
  if (typeof s !== "string") return null;
  const t = s.trim().replace(/^\[\[|\]\]$/g, "").split("|")[0].split("#")[0].trim();
  return t || null;
}
export const parentKey = (e: Pick<PageEntry, "props">): string | null => { const t = parentTarget(e.props); return t ? linkKey(t) : null; };

/// 给一篇笔记写上「上级: "[[name]]"」（已经有就替换，沿用这篇已经用的键：上级 或 parent；没有时按 lang 选）
export function withParent(md: string, name: string, lang: NoteLang = "zh"): string {
  const m = /^---[ \t]*\r?\n([\s\S]*?\r?\n)?---[ \t]*(\r?\n|$)/.exec(md);
  const fm = m?.[1] ?? "";
  const has = PARENT_KEYS.find((k) => new RegExp(`^${k}[ \\t]*:`, "m").test(fm));
  const key = has ?? (lang === "en" ? PARENT_KEY_EN : PARENT_KEY);
  const line = `${key}: "[[${name}]]"`;
  if (!m) return `---\n${line}\n---\n` + md;
  const re = new RegExp(`^${key}[ \\t]*:.*$`, "m");
  const next = has ? fm.replace(re, line) : line + "\n" + fm;
  return "---\n" + next + md.slice(m[0].length - m[2].length - 3);
}

export interface PageQueryResult { pages: PageEntry[]; total: number; errors: string[] }

export function runPageQuery(entries: PageEntry[], q: PageQuery, ctx: PageQueryContext): PageQueryResult {
  const selfKey = ctx.self ? pathKey(ctx.self.path) : null;
  const linkTargets = q.links.map((l) => (/^this$/i.test(l) ? (ctx.self ? linkKey(ctx.self.path) : "") : linkKey(l))).filter(Boolean);
  const parents = q.children.map((l) => (/^this$/i.test(l) ? (ctx.self ? linkKey(ctx.self.path) : "") : linkKey(l))).filter(Boolean);
  const types = q.types.map((t) => canonicalType(resolveThis(t, ctx))).filter(Boolean);
  const from = q.from ? resolveThis(q.from, ctx) : null;
  const to = q.to ? resolveThis(q.to, ctx) : null;
  const since = q.days ? addDays(ctx.today, -(q.days - 1)) : null;
  const excl = (ctx.exclude ?? []).filter(Boolean).map((f) => pathKey(f) + "/");
  const out = entries.filter((e) => {
    const pk = pathKey(e.path);
    if (pk === selfKey) return false;
    if (excl.some((f) => pk.startsWith(f))) return false;
    if (types.length && !types.includes(canonicalType(e.type))) return false;
    if (q.folders.length && !q.folders.some((f) => pk.startsWith(pathKey(f) + "/"))) return false;
    if (q.tags.length && !q.tags.some((t) => e.tags.some((x) => x === t || x.startsWith(t + "/")))) return false;
    if (linkTargets.length && !linkTargets.some((k) => e.links.includes(k))) return false;
    if (q.children.length) { const pk2 = parentKey(e); if (!pk2 || !parents.includes(pk2)) return false; }
    if (from && /^\d{4}-\d{2}-\d{2}/.test(from) && e.date < from.slice(0, 10)) return false;
    if (to && /^\d{4}-\d{2}-\d{2}/.test(to) && e.date > to.slice(0, 10)) return false;
    if (since && e.date < since) return false;
    return q.where.every((w) => matchWhere(e, w, ctx));
  });
  const k = q.sort.key;
  const val = (e: PageEntry): string | number => k === "updated" ? e.mtime : k === "created" ? e.created : asText(propOf(e, k));
  out.sort((a, b) => {
    const x = val(a), y = val(b);
    const c = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), "zh");
    return (q.sort.desc ? -c : c) || b.mtime - a.mtime;
  });
  return { pages: out.slice(0, q.limit), total: out.length, errors: q.errors };
}

/// 给助理看的查询结果（每篇一行）
export function pageResultText(r: PageQueryResult, lang: NoteLang = "zh"): string {
  if (lang === "en") {
    if (!r.pages.length) return "(no matching pages)";
    const lines = r.pages.map((p) => `- ${p.date} [[${p.path.replace(/\.md$/i, "")}]]${p.type ? ` (${typeName(p.type, "en")})` : ""}${p.excerpt ? `: ${p.excerpt.slice(0, 100)}` : ""}`);
    if (r.total > r.pages.length) lines.push(`…${r.total} pages in total, only the first ${r.pages.length} listed`);
    return lines.join("\n");
  }
  if (!r.pages.length) return "（没有符合条件的页面）";
  const lines = r.pages.map((p) => `- ${p.date} [[${p.path.replace(/\.md$/i, "")}]]${p.type ? `（${p.type}）` : ""}${p.excerpt ? `：${p.excerpt.slice(0, 100)}` : ""}`);
  if (r.total > r.pages.length) lines.push(`…共 ${r.total} 篇，只列出前 ${r.pages.length} 篇`);
  return lines.join("\n");
}

/// 正文开头一段：去掉属性、第一个标题、代码块、Markdown 标记
/// 摘要只看开头这么多字（UTF-16 长度）：很长的笔记全文跑一遍正则太慢（iOS 列出子页面时每篇都要算）
export const EXCERPT_SCAN = 20_000;

export function excerptOf(md: string, n = 140): string {
  let body = md.replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/, "").slice(0, EXCERPT_SCAN);
  body = body.replace(/```[\s\S]*?(```|$)/g, " ").replace(/^\s*#\s+.*$/m, "");
  const text = body
    .replace(/!\[\[[^\]]*\]\]/g, " ")
    .replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, "$2")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*$/g, "$1")
    .replace(/^\s{0,3}(?:(?:#{1,6}|>)\s*|(?:[-*+](?: \[.\])?|\d+\.)\s+)/gm, "")
    .replace(/(\*\*|__|~~|==|`)/g, "")
    .replace(/%%[\s\S]*?%%/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= n) return text;
  // 正好切在一个表情（两个码元）中间时退一格，不留半个字
  const high = text.charCodeAt(n - 1);
  return text.slice(0, high >= 0xd800 && high <= 0xdbff ? n - 1 : n) + "…";
}
