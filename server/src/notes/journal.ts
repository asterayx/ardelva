// 今日手帐的「随手记」：一天里想到什么就记一条（前面带时间），问答的结论也记在这里；
// 之后可以把一条转成正式页面、并入已有页面、写成博客，晚上「整理今天」。网页和服务器共用（iOS 按同样的规则）。

export const JOT_HEADING = "随手记";

/// 「## 随手记」这一节的范围（标题行的下一行到下一个同级或更高级标题之前）；没有这一节为 null。偏移是字符下标
export function jotSection(md: string): { headingEnd: number; end: number } | null {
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
    if (m[2].trim() === JOT_HEADING) found = { level, headingEnd: Math.min(pos, md.length) };
  }
  return found ? { headingEnd: found.headingEnd, end: md.length } : null;
}

/// 一条随手记的文字：多行的后面几行缩进，挂在同一个列表项下
export function jotLine(text: string, time: string): string {
  const [first, ...rest] = text.trim().replace(/\r\n/g, "\n").split("\n");
  return `- ${time} ${first}` + rest.map((l) => "\n" + (l.trim() ? "  " + l : "")).join("");
}

/// 在随手记这一节的末尾加一条（没有这一节就在「明天」之前或文末新建）
export function appendJot(md: string, text: string, time: string): string {
  const item = jotLine(text, time);
  const sec = jotSection(md);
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
  const tomorrow = /^##[ \t]+明天[ \t]*$/m.exec(md);
  const block = `## ${JOT_HEADING}\n\n${item}\n`;
  if (tomorrow) return md.slice(0, tomorrow.index) + block + "\n" + md.slice(tomorrow.index);
  return md + (md && !md.endsWith("\n") ? "\n\n" : md ? "\n" : "") + block;
}
