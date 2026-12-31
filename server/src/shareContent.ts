import type { AppCopy } from "./apps/types";
import { parser } from "@lezer/markdown";
import type { ChatMessage } from "./protocol";
import { parseProperties, splitFrontmatterBlock } from "./notes/properties";

export type ShareMode = "live" | "fixed" | "publish";
export type ShareKind = "note" | "chat" | "table" | "app";
export type ShareCover =
  | { kind: "auto" }
  | { kind: "file"; fileId: string; name?: string }
  | { kind: "url"; url: string };
export type MarkdownCoverRef =
  | { kind: "vault"; target: string }
  | { kind: "url"; url: string };

const IMAGE_EXT = /\.(png|jpe?g|webp|gif)$/i;
export const isImageFileName = (name: string): boolean => IMAGE_EXT.test(name.trim());

export function validCoverUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const raw = value.trim();
  if (!raw || raw.length > 2048 || /[\s"'<>\\\x00-\x1f\x7f]/.test(raw)) return false;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && !!u.hostname && !u.username && !u.password;
  } catch {
    return false;
  }
}

export function shareKeyFromUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.hash.length > 1) return u.hash.slice(1);
    const m = /^\/l\/([^/?#]+)$/.exec(u.pathname);
    return m ? decodeURIComponent(m[1]) : "";
  } catch {
    return "";
  }
}

// 仅显示发布者的公开名称。令牌账号、邮箱形式的用户名不公开登录标识。
export function authorName(profile: { name?: string | null; email?: string | null; userId?: string }) {
  const name = profile.name?.trim();
  if (!name || name.includes("@") || name === profile.userId || name === profile.email) return null;
  return name.slice(0, 80);
}
export interface ShareContent {
  app?: AppCopy;
  author?: string | null;
  table?: { view: string; columns: string[]; rows: string[][] };
  title: string;
  blocks: { role: "note" | "user" | "assistant"; text: string }[];
}
export interface ShareFile { id: string; name: string; size?: number }
export interface ShareMeta {
  expires: number; locked: number; visits: number; readers: number; lastVisit: number; policyRev: number;
  id: string; kind: ShareKind; source: string; mode: ShareMode; title: string;
  recipient?: string | null;
  /** 通话纪要：只有参会人能打开 */
  participants?: boolean;
  inactive?: boolean; org: string | null; public: boolean; version: number; updated: number;
}
export interface ShareView extends Pick<ShareMeta, "mode" | "version" | "updated"> {
  content: ShareContent;
  /** 打开的人就是作者：原笔记的 id */
  own?: string;
  files?: ShareFile[];
  ticket?: string;
  visits?: number;
  readers?: number;
  /** 是否允许公开社媒转发（公开、未设密码、非参会人限定） */
  public?: boolean;
}
export interface ShareOptions {
  links: ShareMeta[];
  orgs: { id: string; name: string }[];
  publicAllowed: boolean;
}

function cleanVaultImageTarget(raw: string, markdown = false): string | null {
  let s = raw.trim();
  if (!s) return null;
  const wiki = /^!?\[\[([^\]\n]+)\]\]$/.exec(s);
  if (wiki) s = wiki[1];
  else {
    const md = /^!\[[^\]]*\]\(([^)\n]+)\)$/.exec(s);
    if (md) { s = md[1]; markdown = true; }
  }
  s = s.trim();
  if (s.startsWith("<") && s.endsWith(">")) s = s.slice(1, -1).trim();
  // Strip optional markdown image title: path "title"
  const titled = /^(\S+)\s+["']/.exec(s);
  if (titled) s = titled[1];
  s = s.split("|")[0].split("#")[0].split("?")[0].trim();
  if (!s || /^[a-z][a-z0-9+.-]*:/i.test(s)) return null;
  // Markdown 图片以当前笔记为基准，保留相对路径与库内双链的区别。
  if (markdown && !s.startsWith("/") && !s.startsWith("./") && !s.startsWith("../")) s = "./" + s;
  return isImageFileName(s) ? s : null;
}

const COVER_KEYS = new Set(["cover", "og_image", "og-image", "share_image"]);

/** 从 Markdown 中提取作者明确声明的封面图：
 * 1) YAML frontmatter 中的 cover / og_image / og-image / share_image
 * 2) 正文中显式标记为封面的图片：![[图片.png|cover]]、![[图片.png|封面]]、![cover](...)、![封面](...)
 * 普通正文图片不会自动当作封面，避免泄露未授权图片或外链。
 */
export function extractMarkdownCover(body: string): MarkdownCoverRef | null {
  const fm = splitFrontmatterBlock(body);
  if (fm) {
    const props = parseProperties(fm.fm);
    if (props) {
      for (const prop of props) {
        if (!COVER_KEYS.has(prop.key.trim().toLowerCase())) continue;
        if (typeof prop.value !== "string") continue;
        const val = prop.value.trim();
        if (!val) continue;
        if (validCoverUrl(val)) return { kind: "url", url: val };
        const vault = cleanVaultImageTarget(val);
        if (vault) return { kind: "vault", target: vault };
      }
    } else {
      // 兼容无法被简易属性面板解析的复杂 frontmatter，按行提取 cover / og_image
      for (const line of fm.fm.split(/\r?\n/)) {
        const m = /^\s*(cover|og_image|og-image|share_image)\s*:\s*(.+?)\s*$/i.exec(line);
        if (!m) continue;
        const val = m[2].replace(/^(['"])(.*)\1$/, "$2").trim();
        if (validCoverUrl(val)) return { kind: "url", url: val };
        const vault = cleanVaultImageTarget(val);
        if (vault) return { kind: "vault", target: vault };
      }
    }
  }
  const rest = fm ? body.slice(fm.end) : body;
  const visible = stripCodeAndComments(rest);
  const wikiCover = /!\[\[([^\]|\n#^]+?)(?:#[^\]|\n]*)?\|[ \t]*(?:cover|og|封面)[ \t]*\]\]/i.exec(visible);
  if (wikiCover) {
    const target = cleanVaultImageTarget(wikiCover[1]);
    if (target) return { kind: "vault", target };
  }
  const mdCover = /!\[[ \t]*(?:cover|og|封面)[ \t]*\]\(([^)\n]+)\)/i.exec(visible);
  if (mdCover) {
    const rawTarget = mdCover[1].trim().replace(/^<|>$/g, "").split(/\s+["']/)[0].trim();
    if (validCoverUrl(rawTarget)) return { kind: "url", url: rawTarget };
    const target = cleanVaultImageTarget(rawTarget, true);
    if (target) return { kind: "vault", target };
  }
  return null;
}

/** 收集笔记里引用到的本地图片路径（含 frontmatter 封面和标准 Markdown 本地图片），供服务端按库内真实文件解析候选。 */
export function extractMarkdownImageTargets(body: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (target: string | null) => {
    if (!target || seen.has(target)) return;
    seen.add(target);
    out.push(target);
  };
  const explicit = extractMarkdownCover(body);
  if (explicit?.kind === "vault") add(explicit.target);
  const fm = splitFrontmatterBlock(body);
  const visible = stripCodeAndComments(fm ? body.slice(fm.end) : body);
  for (const m of visible.matchAll(/!\[[^\]]*\]\(([^)\n]+)\)/g)) {
    add(cleanVaultImageTarget(m[1], true));
  }
  return out;
}

function stripCodeAndComments(text: string): string {
  const parts: string[] = [];
  let offset = 0;
  parser.parse(text).iterate({ enter({ name, from, to }) {
    if (!["FencedCode", "CodeBlock", "InlineCode", "Comment", "CommentBlock"].includes(name)) return;
    parts.push(text.slice(offset, from));
    offset = to;
    return false;
  }});
  parts.push(text.slice(offset));
  const joined = parts.join("");
  if (!joined.includes("%%")) return joined;
  return joined.split("%%").filter((_, i) => i % 2 === 0).join("");
}

// 在服务端剔除预览里看不到的目标地址、原始 HTML 和查询，避免只在 UI 隐藏它们。
// 保留普通代码块的字面内容，链接只保留可见标签，图片仅显示占位符。
function visibleNoteText(text: string) {
  if (!text.includes("%%") && !text.includes("[[")) return text;
  let hidden = false;
  const scrub = (part: string) => {
    const pieces = part.split("%%");
    const visible: string[] = [];
    for (const [i, piece] of pieces.entries()) {
      if (i) hidden = !hidden;
      if (!hidden) visible.push(piece);
    }
    return visible.join("").replace(/(!?)\[\[([^\]\n]+)\]\]/g, (_, embed, target: string) => {
      const [path, ...alias] = target.split("|");
      return embed ? "［附件］" : alias.join("|") || path.split("/").pop()!;
    });
  };
  const parts: string[] = [];
  let offset = 0;
  parser.parse(text).iterate({ enter({name, from, to}) {
    if (!["FencedCode", "CodeBlock", "InlineCode"].includes(name)) return;
    parts.push(scrub(text.slice(offset, from)));
    if (!hidden) parts.push(text.slice(from, to));
    offset = to;
    return false;
  }});
  return parts.join("") + scrub(text.slice(offset));
}

export function shareText(text: string): string {
  if (!/[\[`~<]/.test(text)) return text;
  const out: string[] = [];
  let pos = 0;
  parser.parse(text).iterate({ enter(node) {
    const { name, from, to } = node;
    const replace = (value: string) => {
      out.push(text.slice(pos, from), value);
      pos = to;
      return false;
    };
    if (name === "FencedCode") {
      const info = node.node.getChild("CodeInfo");
      if (info && /^(tasks?|calendar|pages?|dataview(?:js)?|query|chart|table)\b/i.test(text.slice(info.from, info.to).trim())) {
        return replace("［动态内容已隐藏］");
      }
      return false;
    }
    if (name === "Image") return replace("［图片］");
    if (name === "LinkReference" || name === "LinkLabel" || name === "HTMLTag" || name === "HTMLBlock" ||
        name === "Comment" || name === "CommentBlock" || name === "LinkTitle") return replace("");
    if (name === "URL" && node.node.parent?.name === "Link") return replace("");
  } });
  out.push(text.slice(pos));
  return out.join("");
}

/** 从分享内容生成适合 Open Graph / 社媒卡片展示的纯文本摘要。 */
export function shareExcerpt(content: ShareContent, maxLen = 150): string {
  let raw = "";
  if (content.table) {
    const cols = content.table.columns.slice(0, 4).join(" / ");
    raw = `${content.table.view}${cols ? " · " + cols : ""}（${content.table.rows.length}）`;
  } else if (content.app) {
    raw = content.app.definition.name || "";
  } else {
    raw = content.blocks.map((b, i) => {
      let text = b.text;
      if (i === 0 && b.role === "note") {
        const m = /^\s*#[ \t]+(.+?)[ \t#]*(?:\n+|$)/.exec(text);
        if (m && content.title && m[1].trim() === content.title.trim()) text = text.slice(m[0].length);
      }
      return text;
    }).join("\n");
  }
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/［(?:图片|附件|动态内容已隐藏)］/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*(?:>+|[*-+]|\d+\.)[ \t]+/gm, "")
    .replace(/[*_~]+/g, "")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(cleaned);
  if (chars.length <= maxLen) return cleaned;
  return chars.slice(0, Math.max(1, maxLen - 1)).join("").trimEnd() + "…";
}

export function noteContent(title: string, body: string): ShareContent {
  const end = splitFrontmatterBlock(body)?.end ?? 0;
  return { title, blocks: [{ role: "note", text: shareText(visibleNoteText(body.slice(end))) }] };
}

export function chatContent(title: string, messages: ChatMessage[]): ShareContent {
  const blocks: ShareContent["blocks"] = [];
  for (const { role, isError, isNote, text } of messages) {
    if ((role === "user" || role === "assistant") && !isError && !isNote && text.trim()) {
      blocks.push({ role, text: shareText(text) });
    }
  }
  return { title, blocks };
}

export function validMode(kind: ShareKind, mode: unknown): mode is ShareMode {
  if(kind==="app")return mode==="fixed";
  return mode === "fixed" || mode === "publish" || (mode === "live" && (kind === "note" || kind === "table"));
}
