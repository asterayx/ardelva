import type {Presentation} from "./presentation";
// 表格（结构化数据）：和知识库并行的一项功能。每张表有若干带类型的列，一行是一条记录。
// 数据存在用户自己的 SQLite（tbl_tables、tbl_rows），网页和服务器共用这里的类型。

export type ColumnType =
  | "text"         // 文本
  | "number"       // 数字
  | "date"         // 日期（YYYY-MM-DD，可带时间 YYYY-MM-DD HH:MM）
  | "select"       // 单选
  | "multi"        // 多选
  | "checkbox"     // 勾选
  | "relation"     // 关联：指向另一张表的行，或者知识库里的笔记
  | "formula"      // 公式：按同一行的其他列算出来
  | "url"          // 链接
  | "email"        // 邮箱
  | "phone"        // 电话
  | "rating"       // 评分（1..max 星）
  | "progress"     // 进度（0..100%）
  | "attachment"   // 附件（["<key>|<filename>", ...]）
  | "auto_number"  // 自动编号（服务器按序分配，只读）
  | "created_time" // 创建时间（系统只读）
  | "updated_time" // 更新时间（系统只读）
  | "lookup"       // 查找（沿关联列读取目标字段，只读）
  | "rollup";      // 汇总（沿关联列对目标字段聚合，只读）

export const COLUMN_TYPES: ColumnType[] = [
  "text", "number", "date", "select", "multi", "checkbox", "relation", "formula",
  "url", "email", "phone", "rating", "progress", "attachment",
  "auto_number", "created_time", "updated_time", "lookup", "rollup",
];

export type RollupFn = "count" | "sum" | "avg" | "min" | "max" | "count_distinct" | "count_empty" | "count_filled";
export const ROLLUP_FNS: RollupFn[] = ["count", "sum", "avg", "min", "max", "count_distinct", "count_empty", "count_filled"];

export function isReadOnlyColumn(c: Pick<Column, "type">): boolean {
  return c.type === "formula" || c.type === "auto_number" || c.type === "created_time" || c.type === "updated_time" || c.type === "lookup" || c.type === "rollup";
}

export interface Choice {
  name: string;
  /// 颜色名（gray、red、orange、yellow、green、teal、blue、purple、pink）
  color: string;
}

export const CHOICE_COLORS = ["gray", "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink"];

export interface NumberFormat {
  grouping?: boolean;
  /// 小数位数（不设时按原样显示）
  decimals?: number | null;
  /// plain：普通；percent：0.25 显示成 25%；currency：前面加 symbol
  style?: "plain" | "percent" | "currency";
  symbol?: string;
}

export interface LookupConfig {
  relationCol: string;
  targetCol: string;
}

export interface RollupConfig {
  relationCol: string;
  targetCol?: string;
  fn: RollupFn;
}

export interface Column {
  /// 固定 id（改名不变）
  id: string;
  name: string;
  type: ColumnType;
  /// 单选、多选的选项
  choices?: Choice[];
  choiceRange?: import("./choiceRange").ChoiceRange | null;
  /// 日期是否带时间
  time?: boolean;
  /// 数字、公式和汇总结果的显示格式
  format?: NumberFormat;
  /// 关联：目标。table 为目标表 id；note 为 true 时关联知识库笔记
  target?: { table: string } | { note: true };
  /// 关联到表时：目标表里对应的反向列（自动建，两边看到的是同一份关联）
  inverse?: string | null;
  /// 关联：只能选一条
  single?: boolean;
  /// 公式（见 formula.ts）
  formula?: string;
  /// 评分上限（3..10，默认 5）
  max?: number;
  /// 自动编号前缀与补零位数（0..8）
  prefix?: string;
  pad?: number;
  /// 可视化查找（Lookup）配置
  lookup?: LookupConfig;
  /// 可视化汇总（Rollup）配置
  rollup?: RollupConfig;
  /// 字段约束与默认值（仅存储型可编辑列生效）
  required?: boolean;
  unique?: boolean;
  defaultValue?: CellValue;
  /// AI 自动填充配置（仅 text / select / multi / number 列生效）
  ai?: ColumnAiConfig;
  /// Excel formula cells with explicit numeric or blank exceptions stored on rows.
  mixed?: boolean;
  sheetOps?: Record<string,import("./special").SheetOp>;
  /// Hidden workbook range for exact lookups. No per-row list of foreign IDs.
  sheetRange?: boolean;
  formulaLink?: boolean; // finite Excel references, identified by row IDs
  /// 说明（给助理和用户看）
  description?: string;
}

export interface ColumnAiConfig {
  prompt: string;
  autoOnAdd?: boolean;
}

export interface ViewFilter {
  column: string;
  op: FilterOp;
  value?: unknown;
}

export interface FilterGroup {
  match: "all" | "any";
  filters: ViewFilter[];
}

export type FilterOp =
  | "eq" | "ne" | "gt" | "gte" | "lt" | "lte"
  | "contains" | "not_contains" | "empty" | "not_empty" | "in";

export const FILTER_OPS: FilterOp[] = ["eq", "ne", "gt", "gte", "lt", "lte", "contains", "not_contains", "empty", "not_empty", "in"];

export interface ViewSort { column: string; desc?: boolean }

export interface TableView extends Presentation {
  id: string;
  name: string;
  filters: ViewFilter[];
  /// 二级嵌套条件组（与平铺 filters 共同按顶层 match 组合，向后兼容）
  filterGroups?: FilterGroup[];
  /// 多个筛选条件是「全部满足」还是「满足任一」
  match?: "all" | "any";
  sorts: ViewSort[];
  /// 隐藏的列 id
  hidden: string[];
  /// 列宽（像素），按列 id
  widths?: Record<string, number>;
}

// A standalone table is an implicit one-sheet workbook. The sheet keeps its
// original table ID and view IDs when grouped, including all app bindings.
export interface WorkbookMembership {
  source?: string;
  /** Only sheets trashed together share this token. */
  trashBatch?: string;
  folder?: string;
  id: string;
  name: string;
  sheet: string;
  position: number;
}

export interface TableMeta {
  workbook?: WorkbookMembership;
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

/// 单元格里存的值：文本、数字、日期是字符串或数字；多选、关联、附件是字符串数组；勾选是布尔
export type CellValue = string | number | boolean | string[] | null;

export interface TableRow {
  id: string;
  rev: number;
  seq: number;
  created: number;
  mtime: number;
  /// 列 id → 值（公式列、查找/汇总列、时间系统列是算出来的）
  values: Record<string, CellValue>;
}

/// 关联列里一条的显示：行（或笔记）的 id 和名字，可选附带前两个辅助字段预览
export interface LinkRef { id: string; title: string; missing?: boolean; preview?: string[] }

/// 发给网页的一行：values 带上算好的公式；links 是关联列每个 id 对应的名字
export interface RowOut extends TableRow {
  links: Record<string, LinkRef[]>;
  /// 公式出错的列：列 id → 错误（#ERROR! 等）
  errors?: Record<string, string>;
}

export { COND_COLORS, SUMMARY_FNS, layouts, type CondColor, type CondFormatRule, type DashboardChart, type SummaryFn } from "./presentation";

export interface ColumnSummaryValue {
  fn: import("./presentation").SummaryFn;
  value: CellValue;
  display: string;
}

export interface QueryResult {
  total: number;
  rows: RowOut[];
  summaries?: Record<string, ColumnSummaryValue>;
}

export const LIMITS = {
  tables: 200,
  columns: 120,
  rowsPerTable: 20000,
  cellChars: 10000,
  views: 30,
};

export interface FormulaSuggestion {
  formula: string;
  /// 建议的列名
  name: string;
  /// 一句话说明公式在算什么
  explain: string;
  /// 用前几行试算的结果
  preview: { title: string; value: string }[];
}

/// 谁改的：user 用户在表格页改的；assistant 助理用工具改的；suggestion 用户接受了助理的记录建议；import 从文件追加；restore 从修改记录恢复；form 外部收集表单提交
export type RowActor = "user" | "assistant" | "suggestion" | "import" | "restore" | "form" | "automation";

/// 修改记录或记录建议里的一格：列名、原来的值、新的值（都是显示用的文字）
export interface ChangeField {
  /// 列 id；列已经删掉时为空串
  id: string;
  name: string;
  old: string;
  value: string;
}

/// 行的修改记录（GET /api/tables/:id/history）
export interface RowLogEntry {
  /// 记录的编号（越大越新；翻页、恢复时用）
  n: number;
  rowId: string;
  ts: number;
  action: "add" | "update" | "delete";
  actor: RowActor;
  /// 当时这一行的名字（第一列）
  title: string;
  /// update：改了哪些列；delete：删掉时各列的值；add 没有
  fields: ChangeField[];
  /// 已经恢复过
  undone: boolean;
  /// 现在还能不能恢复（行或表的情况变了就不能了），不能时 reason 说明原因
  restorable: boolean;
  reason?: string;
}

/// 助理建议的一条记录（GET /api/tables/:id/suggestions）
export interface RowSuggestionView {
  id: string;
  action: "add" | "update";
  /// update：要改的那一行；行已经不在时 missing = true（不能接受，只能忽略）
  rowId: string | null;
  rowTitle: string;
  missing: boolean;
  fields: ChangeField[];
  reason: string;
  /// 来自哪次对话（标题）
  source: string;
  ts: number;
}

export type TableActivitySource = RowActor | "replica";
export interface TableActivity {
  id: number;
  table: string;
  name: string;
  start: string;
  end: string;
  actor: TableActivitySource;
  conv: string | null;
  created: boolean;
  imported: boolean;
  added: number;
  updated: number;
  removed: number;
}
export interface ActivityResult {run:string;conv:string;name:string;file:string|null;clock:string}
export interface ActivityPage { results?:ActivityResult[]; enabled: boolean; items: TableActivity[] }

// MARK: 收集表单（Form View）

export interface FormFieldConfig {
  columnId: string;
  required?: boolean;
  label?: string;
  placeholder?: string;
}

export interface TableFormConfig {
  id: string;
  tableId: string;
  title: string;
  intro: string;
  successMsg: string;
  enabled: boolean;
  fields: FormFieldConfig[];
  submitCount: number;
  created: number;
  mtime: number;
  url?: string;
}

export interface PublicFormField {
  id: string;
  name: string;
  type: ColumnType;
  required: boolean;
  choices?: Choice[];
  time?: boolean;
  max?: number;
  description?: string;
  placeholder?: string;
}

export interface PublicFormView {
  title: string;
  intro: string;
  successMsg: string;
  fields: PublicFormField[];
}

// MARK: 轻量自动化规则（Automations）

export type AutomationTrigger =
  | { type: "row_added" }
  | { type: "field_changed"; columnId: string; equals?: string }
  | { type: "date_approaching"; columnId: string; daysBefore: number };

export type AutomationAction =
  | { type: "set_field"; columnId: string; value: CellValue }
  | { type: "notify"; message: string };

export interface TableAutomation {
  id: string;
  tableId: string;
  name: string;
  enabled: boolean;
  trigger: AutomationTrigger;
  action: AutomationAction;
  lastRun: number;
  runCount: number;
  created: number;
  mtime: number;
}

export interface AutomationLogEntry {
  id: number;
  automationId: string;
  rowId: string;
  status: "ok" | "error";
  message: string;
  ts: number;
}
