// 今日手帐里两节原始记录，之后可以把一条转成正式页面、并入已有页面、写成博客，晚上「整理今天」：
// - 「随手记」：用户自己随手写的；用户让助理「记一下…」时助理也记在这里
// - 「随心聊」：在首页和助理说的话，自动带上时间记下（在笔记的助理面板里改笔记的对话不记）
// 网页和服务器共用（iOS 按同样的规则）。

export const JOT_HEADING = "随手记";
export const CHAT_HEADING = "随心聊";
/// 这两节里的条目都可以转成页面、并入、写成博客
export const JOURNAL_HEADINGS = [JOT_HEADING, CHAT_HEADING, "对话记"];
/// 只是客气话、不值得记的短回复（首页的这些话不记进随心聊；网页、服务器共用，iOS 同样的规则）
const TRIVIAL = /^(好的?|好吧|嗯+|哦+|噢+|行|可以|收到|知道了|明白了?|谢谢(你|啦)?|多谢|辛苦了|ok(ay)?|thanks?( you)?|thx|👍|🙏)[\s!！。.~～]*$/i;
export const worthJotting = (t: string) => !!t.trim() && !TRIVIAL.test(t.trim());

/// 随心聊以前叫「对话记」：已经有这一节的日记接着往里记
const CHAT_OLD = "对话记";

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

/// 在随手记（或随心聊）这一节的末尾加一条。没有这一节就新建：随心聊放在随手记后面，否则在「明天」之前或文末
export function appendJot(md: string, text: string, time: string, heading = JOT_HEADING): string {
  const item = jotLine(text, time);
  const sec = jotSection(md, heading) ?? (heading === CHAT_HEADING ? jotSection(md, CHAT_OLD) : null);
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
  const jots = heading !== JOT_HEADING ? jotSection(md, JOT_HEADING) : null;
  if (jots) {
    const before = md.slice(0, jots.end).replace(/\s+$/, "");
    const after = md.slice(jots.end).replace(/^\n*/, "");
    return before + "\n\n" + block + (after ? "\n" + after : "");
  }
  const tomorrow = /^##[ \t]+明天[ \t]*$/m.exec(md);
  if (tomorrow) return md.slice(0, tomorrow.index) + block + "\n" + md.slice(tomorrow.index);
  return md + (md && !md.endsWith("\n") ? "\n\n" : md ? "\n" : "") + block;
}

/// 日记模板加上「## 随心聊」一节（放在随手记后面）：有随手记、还没有随心聊（或旧名对话记）时才加，否则原样返回
export function withChatSection(md: string): string {
  const jots = jotSection(md, JOT_HEADING);
  if (!jots || jotSection(md, CHAT_HEADING) || jotSection(md, CHAT_OLD)) return md;
  const before = md.slice(0, jots.end).replace(/\s+$/, "");
  const after = md.slice(jots.end).replace(/^\n*/, "");
  return before + "\n\n## " + CHAT_HEADING + "\n" + (after ? "\n" + after : "");
}

/// 把今天已经在首页说过的话补进随心聊（今天的手帐删掉重建时用）：按时间顺序，已经有的（同一时间、同样的话）不重复
export function withChats(md: string, items: { text: string; time: string }[]): string {
  let out = md;
  for (const it of items) {
    if (!worthJotting(it.text)) continue;
    if (out.includes(jotLine(it.text, it.time))) continue;
    out = appendJot(out, it.text, it.time, CHAT_HEADING);
  }
  return out;
}
