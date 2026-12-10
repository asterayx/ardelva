// 笔记里的 ```table 块：把一张表格（或它的一个视图）嵌进笔记，只读显示，数据实时来自表格。
// 网页编辑器和 iPhone / Mac 的编辑器都向服务器要结果（POST /api/tables/embed），规则只在这里一份。
//
// 每行一项（中英文都认）；第一行没写「表格:」时就是表格名：
//   订单                       表格名或 id（也可以写 table: 订单 / 表格：订单）
//   view: 本月                 用哪个视图的筛选、排序和隐藏列（视图: 本月）
//   columns: 订单号, 金额       只显示这些列，按这个顺序（列: …）
//   limit: 10                  最多显示几行（行数: 10），默认 20，最多 200

export interface TableEmbedQuery {
  table: string;
  view: string;
  columns: string[];
  limit: number;
  errors: string[];
}

export const EMBED_DEFAULT_LIMIT = 20;
export const EMBED_MAX_LIMIT = 200;

const KEYS: Record<string, keyof Omit<TableEmbedQuery, "errors">> = {
  table: "table", "表格": "table", "表": "table",
  view: "view", "视图": "view",
  columns: "columns", column: "columns", "列": "columns", fields: "columns",
  limit: "limit", "行数": "limit", "最多": "limit", rows: "limit",
};

export function parseTableEmbed(source: string): TableEmbedQuery {
  const q: TableEmbedQuery = { table: "", view: "", columns: [], limit: EMBED_DEFAULT_LIMIT, errors: [] };
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;
    const m = /^([^:：]+)[:：]\s*(.*)$/.exec(line);
    const key = m ? KEYS[m[1].trim().toLowerCase()] : undefined;
    if (!key) {
      if (!q.table) q.table = line;
      else q.errors.push(line);
      continue;
    }
    const v = m![2].trim();
    if (key === "table") q.table = v;
    else if (key === "view") q.view = v;
    else if (key === "columns") q.columns = v.split(/[,，、]/).map((s) => s.trim()).filter(Boolean);
    else {
      const n = Number(v.replace(/[^\d]/g, ""));
      if (Number.isFinite(n) && n > 0) q.limit = Math.min(EMBED_MAX_LIMIT, Math.trunc(n));
      else q.errors.push(line);
    }
  }
  return q;
}

/// 生成 ```table 块的源码（网页「嵌入到笔记」、助理用）
export function tableEmbedSource(table: string, view?: string): string {
  return ["```table", table, ...(view ? [`view: ${view}`] : []), "```"].join("\n");
}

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
