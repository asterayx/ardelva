// 表格（结构化数据）：和知识库并行的一项功能。每张表有若干带类型的列，一行是一条记录。
// 数据存在用户自己的 SQLite（tbl_tables、tbl_rows），网页和服务器共用这里的类型。

export type ColumnType =
  | "text"      // 文本
  | "number"    // 数字
  | "date"      // 日期（YYYY-MM-DD，可带时间 YYYY-MM-DD HH:MM）
  | "select"    // 单选
  | "multi"     // 多选
  | "checkbox"  // 勾选
  | "relation"  // 关联：指向另一张表的行，或者知识库里的笔记
  | "formula";  // 公式：按同一行的其他列算出来

export const COLUMN_TYPES: ColumnType[] = ["text", "number", "date", "select", "multi", "checkbox", "relation", "formula"];

export interface Choice {
  name: string;
  /// 颜色名（gray、red、orange、yellow、green、teal、blue、purple、pink）
  color: string;
}

export const CHOICE_COLORS = ["gray", "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink"];

export interface NumberFormat {
  /// 小数位数（不设时按原样显示）
  decimals?: number | null;
  /// plain：普通；percent：0.25 显示成 25%；currency：前面加 symbol
  style?: "plain" | "percent" | "currency";
  symbol?: string;
}

export interface Column {
  /// 固定 id（改名不变）
  id: string;
  name: string;
  type: ColumnType;
  /// 单选、多选的选项
  choices?: Choice[];
  /// 日期是否带时间
  time?: boolean;
  /// 数字和公式结果的显示格式
  format?: NumberFormat;
  /// 关联：目标。table 为目标表 id；note 为 true 时关联知识库笔记
  target?: { table: string } | { note: true };
  /// 关联到表时：目标表里对应的反向列（自动建，两边看到的是同一份关联）
  inverse?: string | null;
  /// 关联：只能选一条
  single?: boolean;
  /// 公式（见 formula.ts）
  formula?: string;
  /// 说明（给助理和用户看）
  description?: string;
}

export interface ViewFilter {
  column: string;
  op: FilterOp;
  value?: unknown;
}

export type FilterOp =
  | "eq" | "ne" | "gt" | "gte" | "lt" | "lte"
  | "contains" | "not_contains" | "empty" | "not_empty" | "in";

export const FILTER_OPS: FilterOp[] = ["eq", "ne", "gt", "gte", "lt", "lte", "contains", "not_contains", "empty", "not_empty", "in"];

export interface ViewSort { column: string; desc?: boolean }

export interface TableView {
  id: string;
  name: string;
  filters: ViewFilter[];
  /// 多个筛选条件是「全部满足」还是「满足任一」
  match?: "all" | "any";
  sorts: ViewSort[];
  /// 隐藏的列 id
  hidden: string[];
  /// 列宽（像素），按列 id
  widths?: Record<string, number>;
}

export interface TableMeta {
  id: string;
  name: string;
  description: string;
  columns: Column[];
  views: TableView[];
  rev: number;
  seq: number;
  created: number;
  mtime: number;
  rows: number;
}

/// 单元格里存的值：文本、数字、日期是字符串或数字；多选、关联是字符串数组；勾选是布尔
export type CellValue = string | number | boolean | string[] | null;

export interface TableRow {
  id: string;
  rev: number;
  seq: number;
  created: number;
  mtime: number;
  /// 列 id → 值（公式列、反向关联列是算出来的）
  values: Record<string, CellValue>;
}

/// 关联列里一条的显示：行（或笔记）的 id 和名字
export interface LinkRef { id: string; title: string; missing?: boolean }

/// 发给网页的一行：values 带上算好的公式；links 是关联列每个 id 对应的名字
export interface RowOut extends TableRow {
  links: Record<string, LinkRef[]>;
  /// 公式出错的列：列 id → 错误（#ERROR! 等）
  errors?: Record<string, string>;
}

export interface QueryResult {
  total: number;
  rows: RowOut[];
}

export const LIMITS = {
  tables: 200,
  columns: 120,
  rowsPerTable: 20000,
  cellChars: 10000,
  views: 30,
};

/// 笔记里 ```table 块的结果（POST /api/tables/embed）
export interface TableEmbedResult {
  table: { id: string; name: string } | null;
  view: { id: string; name: string } | null;
  /// 要显示的列（按顺序）
  columns: Column[];
  rows: RowOut[];
  total: number;
  /// 写错的地方（已忽略）
  errors: string[];
  /// 给 App 编辑器显示的 Markdown
  markdown: string;
}

export interface FormulaSuggestion {
  formula: string;
  /// 建议的列名
  name: string;
  /// 一句话说明公式在算什么
  explain: string;
  /// 用前几行试算的结果
  preview: { title: string; value: string }[];
}

/// ```chart 块算好的数据（src/tables/chart.ts 说明写法）
export interface ChartResult {
  table: { id: string; name: string } | null;
  view: { id: string; name: string } | null;
  type: "bar" | "line" | "share";
  /// 标题（块里写的，或按统计内容生成的）
  title: string;
  /// 横轴是什么：列名（按月时带「（月）」）
  x: string;
  /// 横轴是日期、数字还是类别（日期、数字按顺序排，不按大小）
  xKind: "date" | "number" | "category";
  labels: string[];
  series: { name: string; values: (number | null)[] }[];
  /// 拆分出的几组可以叠起来画（计数、合计按拆分列分组时）
  stacked: boolean;
  /// 数值的显示格式（统计的是数字列的合计、平均等时沿用那一列的格式）
  format: NumberFormat | null;
  /// 参与统计的行数
  rows: number;
  /// 超出 limit 没画出来的组数
  more: number;
  errors: string[];
  /// 没有图形时显示的 Markdown（标题和数据表）
  markdown: string;
}
