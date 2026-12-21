// 今日手帐里两节原始记录，之后可以把一条转成正式页面、并入已有页面、写成博客，晚上「整理今天」：
// - 「随手记」：用户自己随手写的；用户让助理「记一下…」时助理也记在这里
// - 「随心聊」：在首页和助理说的话，自动带上时间记下（在笔记的助理面板里改笔记的对话不记）
// 网页和服务器共用（iOS 按同样的规则）。
// 英文：Jottings / Quick chat / Tomorrow。找小节时两种语言都认；新建小节时跟着这篇已有的小节的语言（都没有时用账号语言）。
import type { NoteLang } from "./lang";

export const JOT_HEADING = "随手记";
export const CHAT_HEADING = "随心聊";
export const JOT_HEADING_EN = "Jottings";
export const CHAT_HEADING_EN = "Quick chat";
export const TOMORROW_HEADINGS = ["明天", "Tomorrow"];
/// 这两节里的条目都可以转成页面、并入、写成博客
export const JOURNAL_HEADINGS = [JOT_HEADING, CHAT_HEADING, "对话记", JOT_HEADING_EN, CHAT_HEADING_EN];
const JOT_ALIASES = [JOT_HEADING, JOT_HEADING_EN];
const CHAT_ALIASES = [CHAT_HEADING, "对话记", CHAT_HEADING_EN];
/// 某种语言里的小节标题
export const journalHeadings = (lang: NoteLang) => (lang === "en" ? { jot: JOT_HEADING_EN, chat: CHAT_HEADING_EN, tomorrow: "Tomorrow" } : { jot: JOT_HEADING, chat: CHAT_HEADING, tomorrow: "明天" });
/// 只是客气话、不值得记的短回复（首页的这些话不记进随心聊；网页、服务器共用，iOS 同样的规则）
const TRIVIAL = /^(好的?|好吧|嗯+|哦+|噢+|行|可以|收到|知道了|明白了?|谢谢(你|啦)?|多谢|辛苦了|ok(ay)?|thanks?( you)?|thx|👍|🙏)[\s!！。.~～]*$/i;
export const worthJotting = (t: string) => !!t.trim() && !TRIVIAL.test(t.trim());

/// 手帐「随手记」「随心聊」两节里的条目（多行的接在一起，待办除外），和网页、iOS 的按钮认的一样
export function journalItems(md: string): string[] {
  const out: string[] = [];
  let level = 0;
  let fence = false;
  for (const line of md.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    const h = /^(#{1,6})[ \t]+(.*?)[ \t]*$/.exec(line);
    if (h) { if (level && h[1].length <= level) level = 0; if (!level && JOURNAL_HEADINGS.includes(h[2])) level = h[1].length; continue; }
    if (!level) continue;
    const item = /^[-*+][ \t]+(?!\[[ xX]\])(\S.*)$/.exec(line);
    if (item) out.push(item[1]);
    else if (/^[ \t]+\S/.test(line) && out.length) out[out.length - 1] += "\n" + line.trim();
  }
  return out;
}

/// 一条后面加过的「→ [[页面]]」（之前转成、写成、并入的页面）
export const jotLinks = (text: string) => [...text.matchAll(/→\s*\[\[([^\]\n|#]+)(?:[#|][^\]\n]*)?\]\]/g)].map((m) => m[1].trim());

/// 一条开头的时间（随心聊记下时带的）
export const jotTime = (text: string) => /^\s*(\d{1,2}:\d{2})\s/.exec(text)?.[1] ?? null;

/// 随心聊一条和首页那句原话比较用的样子：去掉开头的时间、后来加上的「→ [[页面]]」，空白合并。
/// 手帐里的一条（多行的接在一起）和对话里的用户消息得到同一个结果，就是同一句话
export function jotKey(text: string): string {
  return text.replace(/^\s*\d{1,2}:\d{2}\s+/, "").replace(/\s*→\s*\[\[[^\]\n]*\]\]/g, "").replace(/\s+/g, " ").trim();
}


/// 「## 随手记」（或别的标题）这一节的范围（标题行的下一行到下一个同级或更高级标题之前）；没有这一节为 null。偏移是字符下标
export function jotSection(md: string, heading = JOT_HEADING): { headingEnd: number; end: number } | null {
  let fence = false;
  let found: { level: number; headingEnd: number } | null = null;
  let pos = 0;
  for (const line of md.split("\n")) {
    const start = pos;
    pos += line.length + 1;
    // 跳过代码块里的「#」
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    const m = /^(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/.exec(line);
    if (!m) continue;
    const level = m[1].length;
    if (found) { if (level <= found.level) return { headingEnd: found.headingEnd, end: start }; continue; }
    if (m[2].trim() === heading) found = { level, headingEnd: Math.min(pos, md.length) };
  }
  return found ? { headingEnd: found.headingEnd, end: md.length } : null;
}

/// 一条随手记的文字：多行的后面几行缩进，挂在同一个列表项下
export function jotLine(text: string, time: string): string {
  const [first, ...rest] = text.trim().replace(/\r\n/g, "\n").split("\n");
  return `- ${time} ${first}` + rest.map((l) => "\n" + (l.trim() ? "  " + l : "")).join("");
}

/// 这篇里第一个找到的、名字在 names 里的小节
function sectionOf(md: string, names: string[]): { name: string; headingEnd: number; end: number } | null {
  for (const name of names) { const s = jotSection(md, name); if (s) return { name, ...s }; }
  return null;
}

/// 在随手记（或随心聊）这一节的末尾加一条。没有这一节就新建：随心聊放在随手记后面，否则在「明天」之前或文末。
/// heading 是两节里的哪一节（中英文写法都行）；找已有的小节时两种语言都认。
/// 新建小节的标题：这篇已经有随手记（或随心聊）时跟着它的语言，否则按 lang
export function appendJot(md: string, text: string, time: string, heading = JOT_HEADING, lang: NoteLang = "zh"): string {
  return appendJotItem(md, jotLine(text, time), heading, lang);
}

/// 和 appendJot 一样，只是加的是现成的一项（比如快速添加的待办「- [ ] 事项 📅 2026-12-10」）
export function appendJotItem(md: string, item: string, heading = JOT_HEADING, lang: NoteLang = "zh"): string {
  const chat = CHAT_ALIASES.includes(heading);
  const mine = chat ? CHAT_ALIASES : JOT_ALIASES;
  const sec = jotSection(md, heading) ?? sectionOf(md, mine);
  const other = sectionOf(md, chat ? JOT_ALIASES : CHAT_ALIASES);
  const l: NoteLang = other ? (other.name === JOT_HEADING_EN || other.name === CHAT_HEADING_EN ? "en" : "zh") : lang;
  if (!sec) heading = chat ? journalHeadings(l).chat : journalHeadings(l).jot;
  if (sec) {
    // 这一节里最后一个非空行之后（%%注释%% 和空行之前的内容保持不动）
    const body = md.slice(sec.headingEnd, sec.end);
    const trimmed = body.replace(/\s+$/, "");
    const insertAt = sec.headingEnd + trimmed.length;
    const before = md.slice(0, insertAt);
    const after = md.slice(insertAt);
    const lastLine = trimmed.slice(trimmed.lastIndexOf("\n") + 1);
    const sep = trimmed ? (/^([-*+]|\d+\.)[ \t]|^[ \t]+\S/.test(lastLine) ? "\n" : "\n\n") : before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
    const tail = after.replace(/^\n*/, "");
    return before + sep + item + "\n" + (tail ? "\n" + tail : "");
  }
  const block = `## ${heading}\n\n${item}\n`;
  const jots = chat ? sectionOf(md, JOT_ALIASES) : null;
  if (jots) {
    const before = md.slice(0, jots.end).replace(/\s+$/, "");
    const after = md.slice(jots.end).replace(/^\n*/, "");
    return before + "\n\n" + block + (after ? "\n" + after : "");
  }
  const tomorrow = /^##[ \t]+(明天|Tomorrow)[ \t]*$/m.exec(md);
  if (tomorrow) return md.slice(0, tomorrow.index) + block + "\n" + md.slice(tomorrow.index);
  return md + (md && !md.endsWith("\n") ? "\n\n" : md ? "\n" : "") + block;
}

/// 日记模板加上「## 随心聊」一节（放在随手记后面）：有随手记、还没有随心聊（或旧名对话记）时才加，否则原样返回。
/// 英文的 Jottings 后面加 Quick chat
export function withChatSection(md: string): string {
  const jots = sectionOf(md, JOT_ALIASES);
  if (!jots || sectionOf(md, CHAT_ALIASES)) return md;
  const before = md.slice(0, jots.end).replace(/\s+$/, "");
  const after = md.slice(jots.end).replace(/^\n*/, "");
  return before + "\n\n## " + (jots.name === JOT_HEADING_EN ? CHAT_HEADING_EN : CHAT_HEADING) + "\n" + (after ? "\n" + after : "");
}

/// 把今天已经在首页说过的话补进随心聊（今天的手帐删掉重建时用）：按时间顺序，已经有的（同一时间、同样的话）不重复
export function withChats(md: string, items: { text: string; time: string }[], lang: NoteLang = "zh"): string {
  let out = md;
  for (const it of items) {
    if (!worthJotting(it.text)) continue;
    if (out.includes(jotLine(it.text, it.time))) continue;
    out = appendJot(out, it.text, it.time, CHAT_HEADING, lang);
  }
  return out;
}

/// Validate all extracted tasks before writing one journal revision. Keep an
/// explicit null deadline: a travel date in the title is not a task deadline.
export function plannedTaskLines(items: unknown): string | null {
  if (!Array.isArray(items) || !items.length) return null;
  const lines = new Set<string>();
  for (const entry of items) {
    if (typeof entry?.text !== "string") return null;
    const text = entry.text.replace(/\s+/g, " ").trim();
    if (!text || text.length > 2000) return null;
    const due = entry.due;
    if (due != null) {
      if (typeof due !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(due)) return null;
      const ms = Date.parse(due + "T00:00:00Z");
      if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0,10) !== due) return null;
    }
    lines.add(`- [ ] ${text}${due ? " 📅 " + due : ""}`);
  }
  return [...lines].join("\n");
}
