import type { AppCopy } from "./apps/types";
import { parser } from "@lezer/markdown";
import type { ChatMessage } from "./protocol";
import { splitFrontmatterBlock } from "./notes/properties";

export type ShareMode = "live" | "fixed" | "publish";
export type ShareKind = "note" | "chat" | "table" | "app";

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
  expires: number; locked: number; visits: number; lastVisit: number; policyRev: number;
  id: string; kind: ShareKind; source: string; mode: ShareMode; title: string;
  recipient?: string | null;
  /** 通话纪要：只有参会人能打开 */
  participants?: boolean;
  inactive?: boolean; org: string | null; public: boolean; version: number; updated: number;
}
export interface ShareView extends Pick<ShareMeta, "mode" | "version" | "updated"> { content: ShareContent; /** 打开的人就是作者：原笔记的 id */ own?: string; files?: ShareFile[]; ticket?: string }
export interface ShareOptions {
  links: ShareMeta[];
  orgs: { id: string; name: string }[];
  publicAllowed: boolean;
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
