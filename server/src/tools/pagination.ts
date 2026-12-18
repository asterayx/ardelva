import { Schema, TOOL_RESULT_CHARS, argNumber } from "../tool";

// 运行器最多保留 20000 个字符，给来源、标题和续读提示留出空间。
const PAGE_CHUNK = TOOL_RESULT_CHARS - 2_000;

export const pageParams = {
  offset: Schema.number("从正文的第几个字符开始读，默认 0。续读时照抄上一段末尾给出的 offset"),
  max_chars: Schema.number(`每段正文的字符数，最少 1000，默认和上限都是 ${PAGE_CHUNK}`),
};

export function pagedText(header: string, content: string, args: Record<string, unknown>): string {
  const limit = Math.max(1000, Math.min(Math.trunc(argNumber(args, "max_chars") ?? PAGE_CHUNK), PAGE_CHUNK));
  const total = content.length;
  const start = Math.min(Math.max(0, Math.trunc(argNumber(args, "offset") ?? 0)), total);
  let end = Math.min(total, start + limit);
  if (end < total) {
    // 尽量在换行处断开，不拆开 UTF-16 代理对。
    const nl = content.lastIndexOf("\n", end - 1);
    if (nl > start + limit * 0.6) end = nl + 1;
    else if (/[\uD800-\uDBFF]/.test(content[end - 1])) end--;
  }
  const source = header.length > 1700 ? header.slice(0, 1698) + "…\n" : header;
  const head = start > 0 || end < total ? `（全文 ${total} 字，这一段是第 ${start}–${end} 字）\n` : "";
  const tail = end < total ? `\n…[后面还有 ${total - end} 字没读，需要时用 offset=${end} 继续读]` : start > 0 ? "\n[已读到结尾]" : "";
  return source + head + "\n" + content.slice(start, end) + tail;
}
