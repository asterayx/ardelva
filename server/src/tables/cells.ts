/// 笔记里的 Markdown 表格转成表格时的文字：行内 Markdown 去掉标记（加粗、斜体、删除线、高亮、行内代码），
/// [[笔记|别名]] 取别名或笔记名，[文字](地址) 取文字，<br> 换成空格
export function plainCell(s: string): string {
  return s
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!?\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
    .replace(/!?\[\[([^\]]+)\]\]/g, (_, t: string) => t.split("#")[0] || t)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(~~|==)(.+?)\1/g, "$2")
    .replace(/(^|[^\w*])\*(?!\s)([^*]+?)\*(?!\w)/g, "$1$2")
    .replace(/(^|[^\w_])_(?!\s)([^_]+?)_(?!\w)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}
