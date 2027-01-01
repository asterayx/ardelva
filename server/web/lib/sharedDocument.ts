// 分享阅读页（web/ui/LinkSharing.tsx 的 Document）显示的内容

/// 笔记的第一行就是和标题一样的一级标题时去掉它（页面上已经有标题了）
export function withoutTitle(text: string, title: string | undefined): string {
  const m = /^\s*#[ \t]+(.+?)[ \t#]*(?:\n+|$)/.exec(text);
  return m && title && m[1].trim() === title.trim() ? text.slice(m[0].length) : text;
}
