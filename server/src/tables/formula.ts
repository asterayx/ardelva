// 表格的公式列：按同一行的其他列算出来，写法接近 Airtable / Excel。
//
// - 引用列：{列名}；关联列可以往下取目标表的列：{客户.行业}，得到每条关联记录的值（一组）。
//   直接写 {关联列} 得到关联记录的名字（一组）。多选列也是一组。
// - 运算：+ - * / ^，& 连接文字，= <> != < > <= >= 比较。空值在算术里当 0、在文字里当空串。
//   日期是「YYYY-MM-DD」（可带「 HH:MM」）文字：日期 - 日期 = 相差的天数，日期 ± 数字 = 加减天数。
// - 函数（名字不分大小写）：
//   逻辑 IF IFS SWITCH AND OR NOT IFERROR ISBLANK
//   数学 SUM AVERAGE(AVG) MIN MAX COUNT COUNTA ROUND ROUNDUP ROUNDDOWN ABS INT MOD POWER SQRT
//   文字 CONCAT JOIN LEN UPPER LOWER TRIM LEFT RIGHT MID FIND SUBSTITUTE CONTAINS TEXT VALUE
//   日期 TODAY NOW DATE YEAR MONTH DAY WEEKDAY(周一=1…周日=7) DATEADD(日期, 数, "day|week|month|year") DATEDIF(起, 止, "day|month|year")
//   一组值（关联、多选）可以交给 SUM、AVERAGE、MIN、MAX、COUNT、COUNTA、JOIN、CONCAT。
// 出错时结果是 #ERROR! 这类错误值（见 FORMULA_ERRORS），不会影响别的列。
import type { Column } from "./types";

export type Err = { err: string };
export type Val = number | string | boolean | null | Err | Val[];

export const FORMULA_ERRORS = ["#DIV/0!", "#REF!", "#NAME?", "#VALUE!", "#CYCLE!", "#ERROR!", "#N/A"];

export const isErr = (v: unknown): v is Err => typeof v === "object" && v !== null && !Array.isArray(v) && "err" in v;
const E = (err: string): Err => ({ err });

// MARK: 词法

type Tok =
  | { t: "num"; v: number }
  | { t: "str"; v: string; raw?: string }
  | { t: "ref"; v: string }
  | { t: "id"; v: string }
  | { t: "op"; v: string }
  | { t: "("} | { t: ")" } | { t: "," };

export class FormulaError extends Error {}
export class MissingReference extends FormulaError {}

const REGEX_PRESERVE_ESCAPES = new Set([
  "d", "D", "s", "S", "w", "W", "b", "B", ".", "+", "*", "?", "(", ")", "[", "]", "{", "}", "^", "$", "|",
]);

/// 统一扫描公式字符串字面量（供词法分析、引用改写和编辑器高亮共用）：
/// value 保持与历史版本一致的普通转义语义；rawValue 保留正则转义供 REGEX* 函数的模式字面量使用
export function scanFormulaString(src: string, start: number): { end: number; value: string; rawValue: string; closed: boolean } {
  const ch = src[start];
  const close = ch === "“" ? "”" : ch;
  let value = "";
  let rawValue = "";
  let j = start + 1;
  while (j < src.length) {
    if (src[j] === "\\" && j + 1 < src.length) {
      const nxt = src[j + 1];
      // 普通字面量：保持旧版语义（消费反斜杠，仅转义后续单字符）
      value += nxt;
      // 正则模式字面量：仅双反斜杠与闭合引号解转义，其余正则转义保留反斜杠
      if (nxt === close || (close === "”" && nxt === '"') || nxt === "\\") {
        rawValue += nxt;
      } else if (REGEX_PRESERVE_ESCAPES.has(nxt)) {
        rawValue += "\\" + nxt;
      } else {
        rawValue += nxt;
      }
      j += 2;
      continue;
    }
    if (src[j] === close || (close === "”" && src[j] === '"')) {
      return { end: j + 1, value, rawValue, closed: true };
    }
    value += src[j];
    rawValue += src[j];
    j++;
  }
  return { end: src.length, value, rawValue, closed: false };
}

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "{") {
      const j = src.indexOf("}", i + 1);
      if (j < 0) throw new FormulaError("列名少了右花括号 }");
      const name = src.slice(i + 1, j).trim();
      if (!name) throw new FormulaError("花括号里要写列名");
      out.push({ t: "ref", v: name });
      i = j + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "“" || ch === "”") {
      const scanned = scanFormulaString(src, i);
      if (!scanned.closed) throw new FormulaError("文字少了结尾的引号");
      out.push(scanned.rawValue !== scanned.value ? { t: "str", v: scanned.value, raw: scanned.rawValue } : { t: "str", v: scanned.value });
      i = scanned.end;
      continue;
    }
    const num = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) { out.push({ t: "num", v: Number(num[0]) }); i += num[0].length; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
    if (id) { out.push({ t: "id", v: id[0] }); i += id[0].length; continue; }
    const two = src.slice(i, i + 2);
    if (["<=", ">=", "<>", "!=", "=="].includes(two)) { out.push({ t: "op", v: two === "==" ? "=" : two === "!=" ? "<>" : two }); i += 2; continue; }
    if ("+-*/^&=<>%".includes(ch)) { out.push({ t: "op", v: ch }); i++; continue; }
    if (ch === "（") { out.push({ t: "(" }); i++; continue; }
    if (ch === "）") { out.push({ t: ")" }); i++; continue; }
    if (ch === "，") { out.push({ t: "," }); i++; continue; }
    if (ch === "(" || ch === ")" || ch === ",") { out.push({ t: ch } as Tok); i++; continue; }
    if (ch === ";") { out.push({ t: "," }); i++; continue; }
    const word = /^[\p{L}\p{N}_]+/u.exec(src.slice(i));
    if (word) throw new FormulaError(`看不懂「${word[0]}」：列名要写在花括号里，例如 {${word[0]}}`);
    throw new FormulaError(`看不懂的字符「${ch}」`);
  }
  return out;
}

// MARK: 语法

export type Node =
  | { k: "lit"; v: Val; rawStr?: string }
  | { k: "col"; id: string }
  | { k: "lookup"; rel: string; target: string }
  | { k: "un"; op: string; a: Node }
  | { k: "bin"; op: string; a: Node; b: Node }
  | { k: "call"; name: string; args: Node[] };

/// 解析列引用：{列名} 或 {关联列.目标列}
export interface RefResolver {
  column(name: string): Column | null;
  /// 关联列指向的表里按名字找列（关联笔记、找不到时 null）
  targetColumn(rel: Column, name: string): Column | null;
}

const FUNCS = new Set([
  "XLOOKUP", "IF", "IFS", "SWITCH", "AND", "OR", "NOT", "IFERROR", "ISBLANK", "COALESCE",
  "SUM", "SUMIF", "AVERAGE", "AVG", "AVERAGEIF", "MIN", "MAX", "COUNT", "COUNTA", "COUNTIF",
  "ROUND", "ROUNDUP", "ROUNDDOWN", "ABS", "INT", "MOD", "POWER", "SQRT",
  "FILTER", "UNIQUE", "SORT", "INDEX",
  "CONCAT", "CONCATENATE", "JOIN", "LEN", "UPPER", "LOWER", "TRIM", "LEFT", "RIGHT", "MID", "FIND", "SUBSTITUTE", "CONTAINS", "TEXT", "VALUE",
  "REGEXMATCH", "REGEXEXTRACT", "REGEXREPLACE",
  "TODAY", "NOW", "DATE", "YEAR", "MONTH", "DAY", "WEEKDAY", "DATEADD", "DATEDIF", "DATEFORMAT", "WORKDAY", "NETWORKDAYS",
]);

export interface FormulaFuncDoc {
  name: string;
  cat: "logic" | "math" | "text" | "date" | "array";
  sig: string;
  zh: string;
  en: string;
  ex: string;
}

export const FORMULA_FUNCTIONS: readonly FormulaFuncDoc[] = [
  // Logic
  { name: "IF", cat: "logic", sig: "IF(条件, 真值, [假值])", zh: "按条件返回不同结果", en: "Return value based on condition", ex: 'IF({金额} > 1000, "大单", "普通")' },
  { name: "IFS", cat: "logic", sig: "IFS(条件1, 值1, 条件2, 值2, ...)", zh: "多分支条件判断", en: "Evaluate multiple conditions in order", ex: 'IFS({分数} >= 90, "优", {分数} >= 60, "及格", TRUE, "不及格")' },
  { name: "SWITCH", cat: "logic", sig: "SWITCH(值, 匹配1, 结果1, ..., [默认])", zh: "按值精确匹配分支", en: "Match an expression against cases", ex: 'SWITCH({阶段}, "草稿", 0, "已签", 1, 0.5)' },
  { name: "COALESCE", cat: "logic", sig: "COALESCE(值1, 值2, ...)", zh: "返回第一个非空值", en: "Return the first non-blank value", ex: 'COALESCE({昵称}, {姓名}, "匿名")' },
  { name: "AND", cat: "logic", sig: "AND(条件1, 条件2, ...)", zh: "全部为真时返回 TRUE", en: "True if all arguments are true", ex: 'AND({金额} > 0, {已付})' },
  { name: "OR", cat: "logic", sig: "OR(条件1, 条件2, ...)", zh: "任一为真时返回 TRUE", en: "True if any argument is true", ex: 'OR({状态} = "急", {优先级} = "高")' },
  { name: "NOT", cat: "logic", sig: "NOT(条件)", zh: "逻辑取反", en: "Negate a boolean value", ex: "NOT({已完成})" },
  { name: "IFERROR", cat: "logic", sig: "IFERROR(表达式, 替代值)", zh: "出错时返回替代值", en: "Fallback value if expression errors", ex: "IFERROR({毛利} / {营收}, 0)" },
  { name: "ISBLANK", cat: "logic", sig: "ISBLANK(值)", zh: "判断是否为空", en: "Check whether a value is blank", ex: 'IF(ISBLANK({备注}), "无", {备注})' },
  // Math & conditional aggregation
  { name: "SUM", cat: "math", sig: "SUM(值1, ...)", zh: "对数值或关联列表求和", en: "Sum numbers or a list", ex: "SUM({订单.金额})" },
  { name: "SUMIF", cat: "math", sig: 'SUMIF(范围, 条件, [求和范围])', zh: "按条件对列表求和", en: "Sum items matching a criterion", ex: 'SUMIF({订单.状态}, "已付", {订单.金额})' },
  { name: "AVERAGE", cat: "math", sig: "AVERAGE(值1, ...)", zh: "求平均值", en: "Average of numbers", ex: "AVERAGE({订单.金额})" },
  { name: "AVERAGEIF", cat: "math", sig: 'AVERAGEIF(范围, 条件, [均值范围])', zh: "按条件求平均值", en: "Average items matching a criterion", ex: 'AVERAGEIF({订单.状态}, "已付", {订单.金额})' },
  { name: "COUNT", cat: "math", sig: "COUNT(值1, ...)", zh: "统计数字个数", en: "Count numeric values", ex: "COUNT({订单.金额})" },
  { name: "COUNTA", cat: "math", sig: "COUNTA(值1, ...)", zh: "统计非空项个数", en: "Count non-empty values", ex: "COUNTA({关联订单})" },
  { name: "COUNTIF", cat: "math", sig: 'COUNTIF(范围, 条件)', zh: "按条件统计项数", en: "Count items matching a criterion", ex: 'COUNTIF({订单.状态}, "已付")' },
  { name: "MIN", cat: "math", sig: "MIN(值1, ...)", zh: "求最小值或最早日期", en: "Minimum number or earliest date", ex: "MIN({订单.金额})" },
  { name: "MAX", cat: "math", sig: "MAX(值1, ...)", zh: "求最大值或最晚日期", en: "Maximum number or latest date", ex: "MAX({订单.金额})" },
  { name: "ROUND", cat: "math", sig: "ROUND(数字, [小数位])", zh: "四舍五入", en: "Round to decimal places", ex: "ROUND({单价} * {数量}, 2)" },
  { name: "ROUNDUP", cat: "math", sig: "ROUNDUP(数字, [小数位])", zh: "向上取整/舍入", en: "Round away from zero", ex: "ROUNDUP({工时}, 0)" },
  { name: "ROUNDDOWN", cat: "math", sig: "ROUNDDOWN(数字, [小数位])", zh: "向下截断舍入", en: "Round toward zero", ex: "ROUNDDOWN({折扣}, 2)" },
  { name: "ABS", cat: "math", sig: "ABS(数字)", zh: "绝对值", en: "Absolute value", ex: "ABS({预算} - {实际})" },
  { name: "INT", cat: "math", sig: "INT(数字)", zh: "向下取整", en: "Floor to integer", ex: "INT({天数} / 7)" },
  { name: "MOD", cat: "math", sig: "MOD(被除数, 除数)", zh: "求余数", en: "Remainder after division", ex: "MOD({序号}, 2)" },
  { name: "POWER", cat: "math", sig: "POWER(底数, 指数)", zh: "幂运算", en: "Raise to a power", ex: "POWER(1 + {利率}, {年数})" },
  { name: "SQRT", cat: "math", sig: "SQRT(数字)", zh: "平方根", en: "Square root", ex: "SQRT({面积})" },
  // Array & lookup
  { name: "FILTER", cat: "array", sig: 'FILTER(列表, 条件或条件列, [条件])', zh: "按条件过滤列表", en: "Filter list elements by criteria", ex: 'JOIN(FILTER({订单.名称}, {订单.金额}, ">500"), "、")' },
  { name: "UNIQUE", cat: "array", sig: "UNIQUE(列表)", zh: "去除列表重复项", en: "Remove duplicate values from list", ex: 'JOIN(UNIQUE({订单.阶段}), ", ")' },
  { name: "SORT", cat: "array", sig: "SORT(列表, [降序])", zh: "对列表排序（默认升序）", en: "Sort list ascending or descending", ex: "SORT({标签}, FALSE)" },
  { name: "INDEX", cat: "array", sig: "INDEX(列表, 位置)", zh: "取列表第 N 项（支持负数从尾取）", en: "Get 1-based item from list", ex: "INDEX(SORT({订单.金额}, TRUE), 1)" },
  { name: "XLOOKUP", cat: "array", sig: "XLOOKUP(查找值, 键列表, 结果列表)", zh: "按键在关联列表中精确查找", en: "Exact lookup across paired lists", ex: "XLOOKUP({代码}, {明细.代码}, {明细.单价})" },
  // Text & regex
  { name: "CONCAT", cat: "text", sig: "CONCAT(文本1, 文本2, ...)", zh: "拼接多段文字", en: "Concatenate text values", ex: 'CONCAT({前缀}, "-", {编号})' },
  { name: "JOIN", cat: "text", sig: 'JOIN(列表, [分隔符])', zh: "用分隔符连接列表", en: "Join list items with separator", ex: 'JOIN({标签}, " / ")' },
  { name: "LEN", cat: "text", sig: "LEN(文本)", zh: "计算字符长度", en: "Character count", ex: "LEN({标题})" },
  { name: "UPPER", cat: "text", sig: "UPPER(文本)", zh: "转为大写", en: "Convert to uppercase", ex: "UPPER({代码})" },
  { name: "LOWER", cat: "text", sig: "LOWER(文本)", zh: "转为小写", en: "Convert to lowercase", ex: "LOWER({邮箱})" },
  { name: "TRIM", cat: "text", sig: "TRIM(文本)", zh: "去除首尾和多余空格", en: "Trim excess whitespace", ex: "TRIM({名称})" },
  { name: "LEFT", cat: "text", sig: "LEFT(文本, [位数])", zh: "从左侧截取字符", en: "Take characters from start", ex: "LEFT({手机号}, 3)" },
  { name: "RIGHT", cat: "text", sig: "RIGHT(文本, [位数])", zh: "从右侧截取字符", en: "Take characters from end", ex: "RIGHT({手机号}, 4)" },
  { name: "MID", cat: "text", sig: "MID(文本, 起始位, 长度)", zh: "从中间截取字符（1 起始）", en: "Substring starting at 1-based index", ex: "MID({编号}, 4, 3)" },
  { name: "FIND", cat: "text", sig: "FIND(查找串, 文本, [起始位])", zh: "查找子串位置（找不到返回 0）", en: "Find 1-based substring index", ex: 'FIND("@", {邮箱})' },
  { name: "SUBSTITUTE", cat: "text", sig: "SUBSTITUTE(文本, 旧文本, 新文本)", zh: "替换文字", en: "Replace occurrences of text", ex: 'SUBSTITUTE({路径}, "/", "-")' },
  { name: "CONTAINS", cat: "text", sig: "CONTAINS(文本或列表, 关键词)", zh: "判断是否包含关键词", en: "Check if text or list contains keyword", ex: 'CONTAINS({标题}, "紧急")' },
  { name: "REGEXMATCH", cat: "text", sig: 'REGEXMATCH(文本, 正则)', zh: "判断文本是否匹配正则", en: "Test text against a regular expression", ex: 'REGEXMATCH({邮箱}, "^[^@]+@example\\.com$")' },
  { name: "REGEXEXTRACT", cat: "text", sig: 'REGEXEXTRACT(文本, 正则)', zh: "按正则提取匹配内容（优先第一分组）", en: "Extract regex match or first capture group", ex: 'REGEXEXTRACT({标题}, "#(\\d+)")' },
  { name: "REGEXREPLACE", cat: "text", sig: 'REGEXREPLACE(文本, 正则, 替换文本)', zh: "按正则替换匹配内容", en: "Replace regex matches in text", ex: 'REGEXREPLACE({电话}, "[^0-9]", "")' },
  { name: "TEXT", cat: "text", sig: "TEXT(值)", zh: "将任意值转为文字", en: "Convert value to text", ex: "TEXT({金额})" },
  { name: "VALUE", cat: "text", sig: "VALUE(文本)", zh: "将文字转为数字", en: "Parse text as number", ex: "VALUE({单价文本})" },
  // Date
  { name: "TODAY", cat: "date", sig: "TODAY()", zh: "返回今天日期（YYYY-MM-DD）", en: "Today's date", ex: "DATEDIF(TODAY(), {截止日}, \"day\")" },
  { name: "NOW", cat: "date", sig: "NOW()", zh: "返回当前日期时间", en: "Current date and time", ex: "NOW()" },
  { name: "DATE", cat: "date", sig: "DATE(年, 月, 日)", zh: "按年月日构造日期", en: "Build a date from year, month, day", ex: "DATE(2026, 12, 31)" },
  { name: "YEAR", cat: "date", sig: "YEAR(日期)", zh: "提取年份", en: "Extract year", ex: "YEAR({签约日})" },
  { name: "MONTH", cat: "date", sig: "MONTH(日期)", zh: "提取月份（1–12）", en: "Extract month (1-12)", ex: "MONTH({签约日})" },
  { name: "DAY", cat: "date", sig: "DAY(日期)", zh: "提取日（1–31）", en: "Extract day of month", ex: "DAY({签约日})" },
  { name: "WEEKDAY", cat: "date", sig: "WEEKDAY(日期)", zh: "星期几（周一=1…周日=7）", en: "Day of week (Mon=1..Sun=7)", ex: "WEEKDAY({截止日})" },
  { name: "DATEADD", cat: "date", sig: 'DATEADD(日期, 数量, "day|week|month|year")', zh: "日期加减指定单位", en: "Add days, weeks, months, or years", ex: 'DATEADD({开始日}, 30, "day")' },
  { name: "DATEDIF", cat: "date", sig: 'DATEDIF(开始日期, 结束日期, "day|month|year")', zh: "计算两个日期的间隔", en: "Difference between two dates", ex: 'DATEDIF({开始日}, {结束日}, "day")' },
  { name: "DATEFORMAT", cat: "date", sig: 'DATEFORMAT(日期, "YYYY年MM月DD日")', zh: "按模板格式化日期（YYYY/MM/DD/HH/mm）", en: "Format date with pattern tokens", ex: 'DATEFORMAT({截止日}, "YYYY/MM/DD")' },
  { name: "WORKDAY", cat: "date", sig: "WORKDAY(起始日期, 工作日数)", zh: "推算增减若干工作日后的日期（跳过周末）", en: "Add or subtract business days (Mon-Fri)", ex: "WORKDAY({立项日}, 10)" },
  { name: "NETWORKDAYS", cat: "date", sig: "NETWORKDAYS(开始日期, 结束日期)", zh: "计算两日期间的工作日数（含起止日，跳过周末）", en: "Count inclusive business days (Mon-Fri)", ex: "NETWORKDAYS({开始日}, {结束日})" },
];

export function parseFormula(src: string, refs: RefResolver): Node {
  const s = src.trim().replace(/^=/, "");
  if (!s.trim()) throw new FormulaError("公式是空的");
  const toks = tokenize(s);
  let p = 0;
  const peek = () => toks[p];
  const isOp = (...ops: string[]) => { const t = peek(); return t?.t === "op" && ops.includes(t.v); };
  const expect = (t: Tok["t"]) => {
    if (peek()?.t !== t) throw new FormulaError(t === ")" ? "括号没有配对" : `这里应该是「${t}」`);
    p++;
  };

  const resolve = (name: string): Node => {
    if(name==="#REF!")return {k:"lit",v:E("#REF!")};
    const c = refs.column(name);
    if (c) return { k: "col", id: c.id };
    const dot = name.indexOf(".");
    if (dot > 0) {
      const rel = refs.column(name.slice(0, dot).trim());
      if (rel?.type === "relation") {
        const tc = refs.targetColumn(rel, name.slice(dot + 1).trim());
        if (tc) return { k: "lookup", rel: rel.id, target: tc.id };
        throw new MissingReference(`关联列「${rel.name}」指向的表里没有「${name.slice(dot + 1).trim()}」这一列`);
      }
    }
    throw new MissingReference(`没有叫「${name}」的列`);
  };

  const cmp = (): Node => {
    let a = cat();
    while (isOp("=", "<>", "<", ">", "<=", ">=")) { const op = (toks[p++] as { v: string }).v; a = { k: "bin", op, a, b: cat() }; }
    return a;
  };
  const cat = (): Node => {
    let a = add();
    while (isOp("&")) { p++; a = { k: "bin", op: "&", a, b: add() }; }
    return a;
  };
  const add = (): Node => {
    let a = mul();
    while (isOp("+", "-")) { const op = (toks[p++] as { v: string }).v; a = { k: "bin", op, a, b: mul() }; }
    return a;
  };
  const mul = (): Node => {
    let a = pow();
    while (isOp("*", "/")) { const op = (toks[p++] as { v: string }).v; a = { k: "bin", op, a, b: pow() }; }
    return a;
  };
  const pow = (): Node => {
    const a = unary();
    if (isOp("^")) { p++; return { k: "bin", op: "^", a, b: pow() }; }
    return a;
  };
  const unary = (): Node => {
    if (isOp("-", "+")) { const op = (toks[p++] as { v: string }).v; return { k: "un", op, a: unary() }; }
    return postfix();
  };
  const postfix = (): Node => {
    let a = atom();
    while (isOp("%")) { p++; a = { k: "bin", op: "/", a, b: { k: "lit", v: 100 } }; }
    return a;
  };
  const atom = (): Node => {
    const t = toks[p++];
    if (!t) throw new FormulaError("公式不完整");
    switch (t.t) {
      case "num": return { k: "lit", v: t.v };
      case "str": return t.raw !== undefined ? { k: "lit", v: t.v, rawStr: t.raw } : { k: "lit", v: t.v };
      case "ref": return resolve(t.v);
      case "(": { const e = cmp(); expect(")"); return e; }
      case "id": {
        const name = t.v.toUpperCase();
        if (peek()?.t !== "(") {
          if (name === "TRUE") return { k: "lit", v: true };
          if (name === "FALSE") return { k: "lit", v: false };
          throw new FormulaError(`看不懂「${t.v}」：列名要写在花括号里，例如 {${t.v}}`);
        }
        if (!FUNCS.has(name)) throw new FormulaError(`没有函数 ${t.v}`);
        p++;
        const args: Node[] = [];
        if (peek()?.t !== ")") {
          for (;;) {
            args.push(cmp());
            if (peek()?.t === ",") { p++; continue; }
            break;
          }
        }
        expect(")");
        return { k: "call", name: name === "AVG" ? "AVERAGE" : name === "CONCATENATE" ? "CONCAT" : name, args };
      }
      default: throw new FormulaError("公式写法不对");
    }
  };

  const root = cmp();
  if (p < toks.length) throw new FormulaError("公式写法不对：多出了一部分");
  return root;
}

/// 公式里用到的本表的列（关联取值记关联列本身）
export function formulaDeps(n: Node, out = new Set<string>()): Set<string> {
  switch (n.k) {
    case "col": out.add(n.id); break;
    case "lookup": out.add(n.rel); break;
    case "un": formulaDeps(n.a, out); break;
    case "bin": formulaDeps(n.a, out); formulaDeps(n.b, out); break;
    case "call": for (const a of n.args) formulaDeps(a, out); break;
  }
  return out;
}

/// 改名时改写公式里的引用：fn 收到花括号里的原文，返回新的原文（不变时原样返回）
export function rewriteRefs(src: string, fn: (ref: string) => string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === "“" || ch === "”") {
      const scanned = scanFormulaString(src, i);
      out += src.slice(i, scanned.end);
      i = scanned.end;
      continue;
    }
    if (ch === "{") {
      const j = src.indexOf("}", i + 1);
      if (j < 0) { out += src.slice(i); break; }
      const inner = src.slice(i + 1, j);
      out += `{${fn(inner.trim())}}`;
      i = j + 1;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

// MARK: 取值

export interface EvalEnv {
  /// 本行某一列的值（公式列会递归算好）
  get(colId: string): Val;
  /// 关联列连着的各条记录的某一列
  lookup(relColId: string, targetColId: string): Val[];
  /// 今天（用户时区），YYYY-MM-DD；现在，YYYY-MM-DD HH:MM
  today: string;
  now: string;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/;
export const isDate = (v: unknown): v is string => typeof v === "string" && dateParts(v) !== null;

function dateParts(s: string): { y: number; m: number; d: number; h: number; min: number; time: boolean } | null {
  const m = DATE_RE.exec(s);
  if (!m) return null;
  const y = +m[1], mon = +m[2], d = +m[3], h = m[4] ? +m[4] : 0, min = m[5] ? +m[5] : 0;
  if (mon < 1 || mon > 12 || d < 1 || d > 31 || h < 0 || h > 23 || min < 0 || min > 59) return null;
  const dt = new Date(Date.UTC(y, mon - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== mon || dt.getUTCDate() !== d) return null;
  return { y, m: mon, d, h, min, time: !!m[4] };
}
/// 日期 → 从 1970-01-01 起的天数（带时间时含小数）
function dayNumber(s: string): number | null {
  const p = dateParts(s);
  if (!p) return null;
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min) / 86400_000;
}
const pad = (n: number) => String(n).padStart(2, "0");
function fromDayNumber(n: number, time: boolean): string {
  const d = new Date(Math.round(n * 86400_000));
  const s = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  return time ? `${s} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}` : s;
}

function flat(v: Val): Val[] {
  return Array.isArray(v) ? v.flatMap(flat) : [v];
}

/// 一组值放进需要单个值的地方：空 → null，一个 → 它本身，多个 → 用「, 」连起来的文字
function scalar(v: Val): Val {
  if (!Array.isArray(v)) return v;
  const f = flat(v);
  const e = f.find(isErr);
  if (e) return e;
  if (f.length === 0) return null;
  if (f.length === 1) return f[0];
  return f.map((x) => toText(x)).join(", ");
}

export function toText(v: Val): string {
  if (v === null) return "";
  if (Array.isArray(v)) return flat(v).map(toText).join(", ");
  if (isErr(v)) return v.err;
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "number") return formatPlain(v);
  return v;
}

export function formatPlain(n: number): string {
  if (!Number.isFinite(n)) return "#VALUE!";
  if (Number.isInteger(n)) return String(n);
  return String(Math.round(n * 1e10) / 1e10);
}

function toNum(v: Val): number | Err {
  v = scalar(v);
  if (isErr(v)) return v;
  if (v === null || v === "") return 0;
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  const s = String(v).replace(/[,，\s]/g, "").replace(/^[¥$￥€£]/, "");
  const pct = /%$/.test(s);
  const n = Number(pct ? s.slice(0, -1) : s);
  if (s === "" || isNaN(n)) return E("#VALUE!");
  return pct ? n / 100 : n;
}

function toBool(v: Val): boolean | Err {
  v = scalar(v);
  if (isErr(v)) return v;
  if (v === null) return false;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  const s = toText(v).trim().toUpperCase();
  if (s === "TRUE" || s === "是") return true;
  if (s === "FALSE" || s === "否" || s === "") return false;
  return true;
}

function isBlank(v: Val): boolean {
  if (Array.isArray(v)) return flat(v).every(isBlank);
  return v === null || v === "" ;
}

/// 比较：数字按大小、日期按先后、其余按文字（不分大小写）
export function compareVals(a: Val, b: Val): number {
  a = scalar(a); b = scalar(b);
  if (a === null || a === "") a = typeof b === "number" ? 0 : "";
  if (b === null || b === "") b = typeof a === "number" ? 0 : "";
  if (typeof a === "boolean") a = a ? 1 : 0;
  if (typeof b === "boolean") b = b ? 1 : 0;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "number" || typeof b === "number") {
    const x = toNum(a as Val), y = toNum(b as Val);
    if (!isErr(x) && !isErr(y)) return x - y;
  }
  const sa = toText(a as Val).toLowerCase(), sb = toText(b as Val).toLowerCase();
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function numbers(args: Val[]): number[] | Err {
  const out: number[] = [];
  for (const v of args.flatMap(flat)) {
    if (isErr(v)) return v;
    if (v === null || v === "") continue;
    if (typeof v === "number") { out.push(v); continue; }
    if (typeof v === "boolean") continue;
    const n = toNum(v);
    if (!isErr(n)) out.push(n);
  }
  return out;
}

function roundTo(n: number, d: number, mode: "round" | "up" | "down"): number {
  const f = Math.pow(10, d);
  const x = n * f;
  const r = mode === "round" ? Math.sign(x) * Math.round(Math.abs(x) + 1e-9) : mode === "up" ? Math.sign(x) * Math.ceil(Math.abs(x) - 1e-9) : Math.sign(x) * Math.floor(Math.abs(x) + 1e-9);
  return r / f;
}

function addMonths(s: string, months: number): string | null {
  const p = dateParts(s);
  if (!p) return null;
  const total = p.y * 12 + (p.m - 1) + months;
  const y = Math.floor(total / 12), m = total % 12;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const d = Math.min(p.d, last);
  const base = `${y}-${pad(m + 1)}-${pad(d)}`;
  return p.time ? `${base} ${pad(p.h)}:${pad(p.min)}` : base;
}

// Bound intermediate strings as well as final cells. Test sizes before materializing results.
const maxFormulaText = 16384;
function boundedJoin(parts: string[], separator: string): string | Err {
  let size = Math.max(0, parts.length - 1) * separator.length;
  for (const p of parts) {
    size += p.length;
    if (size > maxFormulaText) return E("#VALUE!");
  }
  return parts.join(separator);
}

export function evaluate(n: Node, env: EvalEnv): Val {
  const result = compute(n, env);
  if (typeof result === "string" && result.length > maxFormulaText) return E("#VALUE!");
  if (Array.isArray(result)) {
    let remaining = maxFormulaText;
    for (const part of flat(result)) {
      remaining -= toText(part).length + 2;
      if (remaining < 0) return E("#VALUE!");
    }
  }
  return result;
}

function compute(n: Node, env: EvalEnv): Val {
  switch (n.k) {
    case "lit": return n.v;
    case "col": return env.get(n.id);
    case "lookup": return env.lookup(n.rel, n.target);
    case "un": {
      const x = toNum(evaluate(n.a, env));
      if (isErr(x)) return x;
      return n.op === "-" ? -x : x;
    }
    case "bin": return binary(n.op, evaluate(n.a, env), evaluate(n.b, env));
    case "call": return call(n.name, n.args, env);
  }
}

function binary(op: string, a: Val, b: Val): Val {
  if (op === "&") {
    const e = [a, b].flatMap(flat).find(isErr);
    return e ?? boundedJoin([toText(a), toText(b)], "");
  }
  a = scalar(a); b = scalar(b);
  if (isErr(a)) return a;
  if (isErr(b)) return b;
  if (["=", "<>", "<", ">", "<=", ">="].includes(op)) {
    const d = compareVals(a, b);
    switch (op) {
      case "=": return d === 0;
      case "<>": return d !== 0;
      case "<": return d < 0;
      case ">": return d > 0;
      case "<=": return d <= 0;
      default: return d >= 0;
    }
  }
  // 日期运算
  if (op === "-" && isDate(a) && isDate(b)) {
    const x = dayNumber(a)!, y = dayNumber(b)!;
    return Math.round((x - y) * 1e6) / 1e6;
  }
  if ((op === "+" || op === "-") && isDate(a) && !isDate(b)) {
    const y = toNum(b);
    if (isErr(y)) return y;
    return fromDayNumber(dayNumber(a)! + (op === "+" ? y : -y), dateParts(a)!.time || !Number.isInteger(y));
  }
  if (op === "+" && isDate(b) && !isDate(a)) return binary("+", b, a);
  const x = toNum(a), y = toNum(b);
  if (isErr(x)) return x;
  if (isErr(y)) return y;
  switch (op) {
    case "+": return x + y;
    case "-": return x - y;
    case "*": return x * y;
    case "/": return y === 0 ? E("#DIV/0!") : x / y;
    case "^": { const r = Math.pow(x, y); return Number.isFinite(r) ? r : E("#VALUE!"); }
  }
  return E("#ERROR!");
}

const MAX_REGEX_PATTERN = 200;
const MAX_REGEX_INPUT = 10_000;
const MAX_REGEX_REPLACEMENTS = 5_000;

/// ReDoS 防护：限制模式长度、禁止嵌套量词、同层多个无界量词（O(n^k) 回溯）、超大重复次数与反向引用
function safeRegex(pattern: string, flags = ""): RegExp | Err {
  if (pattern.length > MAX_REGEX_PATTERN) return E("#VALUE!");
  // Reject backreferences which can trigger exponential backtracking
  if (/\\[1-9]/.test(pattern)) return E("#VALUE!");
  // Reject huge explicit repetition bounds {m,n} where m or n > 100
  const braceRe = /\{(\d+)(?:,(\d*))?\}/g;
  let bm: RegExpExecArray | null;
  while ((bm = braceRe.exec(pattern))) {
    const a = Number(bm[1]), b = bm[2] ? Number(bm[2]) : a;
    if (a > 100 || b > 100) return E("#VALUE!");
  }
  const readQuant = (idx: number): { isQuant: boolean; unbounded: boolean; end: number } => {
    const c = pattern[idx];
    if (c === "*" || c === "+") {
      const end = pattern[idx + 1] === "?" ? idx + 1 : idx;
      return { isQuant: true, unbounded: true, end };
    }
    if (c === "{") {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(idx));
      if (m) {
        const unbounded = !!m[2] && !m[3];
        let end = idx + m[0].length - 1;
        if (pattern[end + 1] === "?") end++;
        return { isQuant: true, unbounded, end };
      }
    }
    return { isQuant: false, unbounded: false, end: idx };
  };
  // Track per-group quantifiers, alternation, and unbounded quantifier count within each branch
  const stack: { hasQuant: boolean; hasAlt: boolean; branchUnbounded: number; maxUnbounded: number }[] = [
    { hasQuant: false, hasAlt: false, branchUnbounded: 0, maxUnbounded: 0 },
  ];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") { i++; continue; }
    if (inClass) { if (ch === "]") inClass = false; continue; }
    if (ch === "[") { inClass = true; continue; }
    if (ch === "(") {
      stack.push({ hasQuant: false, hasAlt: false, branchUnbounded: 0, maxUnbounded: 0 });
      continue;
    }
    if (ch === "|") {
      const top = stack[stack.length - 1];
      top.hasAlt = true;
      top.maxUnbounded = Math.max(top.maxUnbounded, top.branchUnbounded);
      top.branchUnbounded = 0;
      continue;
    }
    if (ch === ")") {
      if (stack.length <= 1) return E("#VALUE!");
      const grp = stack.pop()!;
      const grpMaxUnb = Math.max(grp.maxUnbounded, grp.branchUnbounded);
      const q = readQuant(i + 1);
      if (q.isQuant) {
        if (grp.hasQuant || grp.hasAlt) return E("#VALUE!");
        i = q.end;
      }
      const parent = stack[stack.length - 1];
      if (grp.hasQuant || q.isQuant) parent.hasQuant = true;
      const addedUnb = q.unbounded ? 1 : grpMaxUnb;
      parent.branchUnbounded += addedUnb;
      if (parent.branchUnbounded >= 2) return E("#VALUE!");
      continue;
    }
    const q = readQuant(i);
    if (q.isQuant) {
      const top = stack[stack.length - 1];
      top.hasQuant = true;
      if (q.unbounded) {
        top.branchUnbounded++;
        if (top.branchUnbounded >= 2) return E("#VALUE!");
      }
      i = q.end;
    }
  }
  try {
    return new RegExp(pattern, flags);
  } catch {
    return E("#VALUE!");
  }
}

function normBoolString(v: Val): Val {
  if (typeof v === "string") {
    const up = v.trim().toUpperCase();
    if (up === "TRUE") return true;
    if (up === "FALSE") return false;
  }
  return v;
}

function matchesScalarOp(rawItem: Val, op: string, rawRhs: Val): boolean {
  const v = scalar(rawItem);
  const rhs = scalar(rawRhs);
  if (isErr(v) || isErr(rhs)) return false;
  const vBlank = v === null || v === "";
  const rBlank = rhs === null || rhs === "";
  if (op === "=" || op === "<>") {
    if (vBlank || rBlank) return op === "=" ? (vBlank && rBlank) : !(vBlank && rBlank);
    const nv = normBoolString(v), nr = normBoolString(rhs);
    if (typeof nv === "boolean" || typeof nr === "boolean") {
      const eq = typeof nv === "boolean" && typeof nr === "boolean" && nv === nr;
      return op === "=" ? eq : !eq;
    }
    const eq = compareVals(nv, nr) === 0;
    return op === "=" ? eq : !eq;
  }
  if (vBlank) return false;
  if (typeof rhs === "number") {
    const vn = typeof v === "number" ? v : typeof v === "boolean" ? null : toNum(v);
    if (vn === null || isErr(vn)) return false;
    switch (op) {
      case "<": return vn < rhs;
      case "<=": return vn <= rhs;
      case ">": return vn > rhs;
      case ">=": return vn >= rhs;
    }
    return false;
  }
  const cmp = compareVals(v, rhs);
  switch (op) {
    case "<": return cmp < 0;
    case "<=": return cmp <= 0;
    case ">": return cmp > 0;
    case ">=": return cmp >= 0;
  }
  return false;
}

function parseCriteriaSpec(criteria: Val): { op: string; rhs: Val } | null {
  const c = scalar(criteria);
  if (isErr(c)) return null;
  if (typeof c === "string") {
    const m = /^(<=|>=|<>|!=|=|<|>)(.*)$/.exec(c.trim());
    if (m) {
      const op = m[1] === "!=" ? "<>" : m[1];
      const rhsRaw = m[2].trim();
      const rhs: Val = rhsRaw !== "" && !isNaN(Number(rhsRaw)) ? Number(rhsRaw) : rhsRaw;
      return { op, rhs };
    }
  }
  return { op: "=", rhs: c };
}

/// SUMIF / COUNTIF / AVERAGEIF / FILTER 共用条件匹配（按记录支持多值嵌套数组，避免展开错位）
function matchesCriteria(item: Val, criteria: Val): boolean {
  const spec = parseCriteriaSpec(criteria);
  if (!spec) return false;
  return matchesItemOp(item, spec.op, spec.rhs);
}

function matchesItemOp(item: Val, op: string, rhs: Val): boolean {
  if (Array.isArray(item)) {
    const els = flat(item);
    if (op === "<>") return els.every((el) => matchesScalarOp(el, "<>", rhs));
    return els.some((el) => matchesScalarOp(el, op, rhs));
  }
  return matchesScalarOp(item, op, rhs);
}

function formatDatePattern(s: string, fmt: string): string | Err {
  const p = dateParts(s);
  if (!p) return E("#VALUE!");
  const tokens: Record<string, string> = {
    YYYY: String(p.y).padStart(4, "0"),
    YY: String(p.y % 100).padStart(2, "0"),
    MM: pad(p.m),
    M: String(p.m),
    DD: pad(p.d),
    D: String(p.d),
    HH: pad(p.h),
    H: String(p.h),
    mm: pad(p.min),
    m: String(p.min),
  };
  return fmt.replace(
    /\[([^\]]*)\]|(?<![A-Za-z])(YYYY|YY|MM|M|DD|D|HH|H|mm|m)(?![A-Za-z])/g,
    (match, lit?: string, tok?: string) => (lit !== undefined ? lit : tok ? (tokens[tok] ?? tok) : match),
  );
}

function addWorkdays(start: string, days: number): string | Err {
  const dn = dayNumber(start);
  if (dn === null) return E("#VALUE!");
  const n = Math.trunc(days);
  if (Math.abs(n) > 10_000) return E("#VALUE!");
  let cur = Math.floor(dn);
  let left = Math.abs(n);
  const step = n >= 0 ? 1 : -1;
  while (left > 0) {
    cur += step;
    const wd = new Date(cur * 86400_000).getUTCDay();
    if (wd !== 0 && wd !== 6) left--;
  }
  return fromDayNumber(cur, false);
}

function countWorkdays(start: string, end: string): number | Err {
  const a = dayNumber(start), b = dayNumber(end);
  if (a === null || b === null) return E("#VALUE!");
  const da = Math.floor(a), db = Math.floor(b);
  if (Math.abs(db - da) > 50_000) return E("#VALUE!");
  const sign = db >= da ? 1 : -1;
  const lo = Math.min(da, db), hi = Math.max(da, db);
  // Fast O(1) calculation: full weeks * 5 + remainder days
  const totalDays = hi - lo + 1;
  const fullWeeks = Math.floor(totalDays / 7);
  let count = fullWeeks * 5;
  const rem = totalDays % 7;
  const startDow = new Date(lo * 86400_000).getUTCDay();
  for (let i = 0; i < rem; i++) {
    const dow = (startDow + i) % 7;
    if (dow !== 0 && dow !== 6) count++;
  }
  return sign * count;
}

const CMP_OPS = new Set(["=", "<>", "<", ">", "<=", ">="]);

function call(name: string, argNodes: Node[], env: EvalEnv): Val {
  // 惰性求值的几个
  const ev = (i: number) => evaluate(argNodes[i], env);
  const argc = (min: number, max = min) => argNodes.length >= min && argNodes.length <= max;
  switch (name) {
    case "IF": {
      if (!argc(2, 3)) return E("#VALUE!");
      const c = toBool(ev(0));
      if (isErr(c)) return c;
      return c ? ev(1) : argNodes.length > 2 ? ev(2) : null;
    }
    case "IFS": {
      if (argNodes.length < 2 || argNodes.length % 2) return E("#VALUE!");
      for (let i = 0; i < argNodes.length; i += 2) {
        const c = toBool(ev(i));
        if (isErr(c)) return c;
        if (c) return ev(i + 1);
      }
      return null;
    }
    case "SWITCH": {
      if (argNodes.length < 3) return E("#VALUE!");
      const x = ev(0);
      if (isErr(x)) return x;
      let i = 1;
      for (; i + 1 < argNodes.length; i += 2) if (compareVals(x, ev(i)) === 0) return ev(i + 1);
      return i < argNodes.length ? ev(i) : null;
    }
    case "IFERROR": {
      if (!argc(2)) return E("#VALUE!");
      const v = ev(0);
      return isErr(v) || (Array.isArray(v) && flat(v).some(isErr)) ? ev(1) : v;
    }
    case "COALESCE": {
      if (argNodes.length < 1) return E("#VALUE!");
      for (let i = 0; i < argNodes.length; i++) {
        const v = ev(i);
        if (isErr(v)) return v;
        if (!isBlank(v)) return v;
      }
      return null;
    }
    case "FILTER": {
      if (!argc(2, 3)) return E("#VALUE!");
      const rawItems = ev(0);
      const itemErr = flat(rawItems).find(isErr);
      if (itemErr) return itemErr;
      const items: Val[] = Array.isArray(rawItems) ? rawItems : [rawItems];
      if (argNodes.length === 3) {
        const rawKeys = ev(1), crit = ev(2);
        const e = [rawKeys, crit].flatMap(flat).find(isErr);
        if (e) return e;
        const keys: Val[] = Array.isArray(rawKeys) ? rawKeys : [rawKeys];
        if (keys.length !== items.length) return E("#VALUE!");
        const out: Val[] = [];
        for (let i = 0; i < items.length; i++) if (matchesCriteria(keys[i], crit)) out.push(items[i]);
        return out;
      }
      // Support element-wise comparison predicate: FILTER({订单.名称}, {订单.金额} > 500)
      const condNode = argNodes[1];
      if (condNode.k === "bin" && CMP_OPS.has(condNode.op)) {
        const lhs = evaluate(condNode.a, env);
        const rhs = evaluate(condNode.b, env);
        const e = [lhs, rhs].flatMap(flat).find(isErr);
        if (e) return e;
        if (Array.isArray(lhs) && !Array.isArray(rhs)) {
          if (lhs.length !== items.length) return E("#VALUE!");
          const out: Val[] = [];
          for (let i = 0; i < items.length; i++) if (matchesItemOp(lhs[i], condNode.op, rhs)) out.push(items[i]);
          return out;
        }
        if (!Array.isArray(lhs) && Array.isArray(rhs)) {
          if (rhs.length !== items.length) return E("#VALUE!");
          const flip: Record<string, string> = { "=": "=", "<>": "<>", "<": ">", ">": "<", "<=": ">=", ">=": "<=" };
          const out: Val[] = [];
          for (let i = 0; i < items.length; i++) if (matchesItemOp(rhs[i], flip[condNode.op], lhs)) out.push(items[i]);
          return out;
        }
      }
      const arg1 = ev(1);
      const e1 = flat(arg1).find(isErr);
      if (e1) return e1;
      if (Array.isArray(arg1)) {
        if (arg1.length !== items.length) return E("#VALUE!");
        const out: Val[] = [];
        for (let i = 0; i < items.length; i++) {
          const b = toBool(arg1[i]);
          if (isErr(b)) return b;
          if (b) out.push(items[i]);
        }
        return out;
      }
      return items.filter((it) => matchesCriteria(it, arg1));
    }
  }
  const args = argNodes.map((a) => evaluate(a, env));
  const s = (i: number) => scalar(args[i]);
  const num = (i: number) => toNum(args[i]);
  const text = (i: number): string | Err => { const v = s(i); return isErr(v) ? v : toText(v); };
  const firstErr = () => args.flatMap(flat).find(isErr);
  switch (name) {
    case "XLOOKUP": {
      if (args.some(isErr)) return args.find(isErr)!;
      // Exact match per record (supports nested multi-value array cells without index shift)
      if (!argc(3) || !Array.isArray(args[1]) || !Array.isArray(args[2]) || args[1].length !== args[2].length) return E("#VALUE!");
      const needle = s(0);
      if (isErr(needle)) return needle;
      for (const [i, value] of args[1].entries()) {
        if (isErr(value)) return value;
        if (matchesItemOp(value, "=", needle)) return args[2][i];
      }
      return E("#N/A");
    }
    case "AND": case "OR": {
      if (!args.length) return E("#VALUE!");
      const bs: boolean[] = [];
      for (const v of args.flatMap(flat)) { const b = toBool(v); if (isErr(b)) return b; bs.push(b); }
      return name === "AND" ? bs.every(Boolean) : bs.some(Boolean);
    }
    case "NOT": { if (!argc(1)) return E("#VALUE!"); const b = toBool(args[0]); return isErr(b) ? b : !b; }
    case "ISBLANK": return argc(1) ? isBlank(args[0]) : E("#VALUE!");
    case "SUM": { const ns = numbers(args); return isErr(ns) ? ns : ns.reduce((x, y) => x + y, 0); }
    case "SUMIF": case "AVERAGEIF": {
      if (!argc(2, 3)) return E("#VALUE!");
      const e = firstErr();
      if (e) return e;
      const keys: Val[] = Array.isArray(args[0]) ? args[0] : [args[0]];
      const crit = args[1];
      const vals: Val[] = args.length > 2 ? (Array.isArray(args[2]) ? args[2] : [args[2]]) : keys;
      if (args.length > 2 && keys.length !== vals.length) return E("#VALUE!");
      const matched: Val[] = [];
      for (let i = 0; i < keys.length; i++) {
        if (matchesCriteria(keys[i], crit)) matched.push(vals[i]);
      }
      const ns = numbers(matched);
      if (isErr(ns)) return ns;
      if (name === "SUMIF") return ns.reduce((x, y) => x + y, 0);
      return ns.length ? ns.reduce((x, y) => x + y, 0) / ns.length : E("#DIV/0!");
    }
    case "COUNTIF": {
      if (!argc(2)) return E("#VALUE!");
      const e = firstErr();
      if (e) return e;
      const items: Val[] = Array.isArray(args[0]) ? args[0] : [args[0]];
      const crit = args[1];
      let cnt = 0;
      for (const it of items) if (matchesCriteria(it, crit)) cnt++;
      return cnt;
    }
    case "UNIQUE": {
      if (!argc(1)) return E("#VALUE!");
      const e = firstErr();
      if (e) return e;
      const seen = new Set<string>();
      const out: Val[] = [];
      for (const it of flat(args[0])) {
        if (it === null || it === "") continue;
        const key = `${typeof it}:${toText(it)}`;
        if (!seen.has(key)) { seen.add(key); out.push(it); }
      }
      return out;
    }
    case "SORT": {
      if (!argc(1, 2)) return E("#VALUE!");
      const e = firstErr();
      if (e) return e;
      const desc = args.length > 1 ? toBool(args[1]) : false;
      if (isErr(desc)) return desc;
      const list = flat(args[0]).filter((v) => v !== null && v !== "");
      list.sort((a, b) => (desc ? -compareVals(a, b) : compareVals(a, b)));
      return list;
    }
    case "INDEX": {
      if (!argc(2)) return E("#VALUE!");
      const e = firstErr();
      if (e) return e;
      const list = flat(args[0]);
      const pos = num(1);
      if (isErr(pos)) return pos;
      const idx = Math.trunc(pos);
      if (idx === 0) return E("#REF!");
      const resolved = idx > 0 ? idx - 1 : list.length + idx;
      if (resolved < 0 || resolved >= list.length) return E("#REF!");
      return list[resolved];
    }
    case "AVERAGE": { const ns = numbers(args); if (isErr(ns)) return ns; return ns.length ? ns.reduce((x, y) => x + y, 0) / ns.length : E("#DIV/0!"); }
    case "MIN": case "MAX": {
      const all = args.flatMap(flat).filter((v) => v !== null && v !== "");
      const e = all.find(isErr);
      if (e) return e;
      if (all.length && all.every(isDate)) {
        const sorted = [...all].sort((a, b) => compareVals(a, b));
        return name === "MIN" ? sorted[0] : sorted[sorted.length - 1];
      }
      const ns = numbers(args);
      if (isErr(ns)) return ns;
      return ns.length ? (name === "MIN" ? Math.min(...ns) : Math.max(...ns)) : 0;
    }
    case "COUNT": return args.flatMap(flat).find(v=>isErr(v) && v.err==="#REF!") ?? args.flatMap(flat).filter((v) => typeof v === "number" || (typeof v === "string" && v.trim() !== "" && !isNaN(Number(v)))).length;
    case "COUNTA": return args.flatMap(flat).filter((v) => v !== null && v !== "" && v !== false).length;
    case "ROUND": case "ROUNDUP": case "ROUNDDOWN": {
      if (!argc(1, 2)) return E("#VALUE!");
      const x = num(0), d = args.length > 1 ? num(1) : 0;
      if (isErr(x)) return x;
      if (isErr(d)) return d;
      return roundTo(x, Math.trunc(d), name === "ROUND" ? "round" : name === "ROUNDUP" ? "up" : "down");
    }
    case "ABS": { if (!argc(1)) return E("#VALUE!"); const x = num(0); return isErr(x) ? x : Math.abs(x); }
    case "INT": { if (!argc(1)) return E("#VALUE!"); const x = num(0); return isErr(x) ? x : Math.floor(x); }
    case "MOD": {
      if (!argc(2)) return E("#VALUE!");
      const x = num(0), y = num(1);
      if (isErr(x)) return x;
      if (isErr(y)) return y;
      if (y === 0) return E("#DIV/0!");
      return x - y * Math.floor(x / y);
    }
    case "POWER": {
      if (!argc(2)) return E("#VALUE!");
      return binary("^", s(0), s(1));
    }
    case "SQRT": { if (!argc(1)) return E("#VALUE!"); const x = num(0); return isErr(x) ? x : x < 0 ? E("#VALUE!") : Math.sqrt(x); }
    case "CONCAT": { const e = firstErr(); return e ?? boundedJoin(args.map(toText), ""); }
    case "JOIN": {
      if (!argc(1, 2)) return E("#VALUE!");
      const e = firstErr();
      if (e) return e;
      const sep = args.length > 1 ? toText(s(1)) : ", ";
      return boundedJoin(flat(args[0]).filter((v) => v !== null && v !== "").map(toText), sep);
    }
    case "LEN": { if (!argc(1)) return E("#VALUE!"); const t = text(0); return isErr(t) ? t : [...t].length; }
    case "UPPER": case "LOWER": case "TRIM": {
      if (!argc(1)) return E("#VALUE!");
      const t = text(0);
      if (isErr(t)) return t;
      return name === "UPPER" ? t.toUpperCase() : name === "LOWER" ? t.toLowerCase() : t.trim().replace(/\s+/g, " ");
    }
    case "LEFT": case "RIGHT": {
      if (!argc(1, 2)) return E("#VALUE!");
      const t = text(0), k = args.length > 1 ? num(1) : 1;
      if (isErr(t)) return t;
      if (isErr(k) || k < 0) return E("#VALUE!");
      const cs = [...t];
      return name === "LEFT" ? cs.slice(0, k).join("") : cs.slice(Math.max(0, cs.length - k)).join("");
    }
    case "MID": {
      if (!argc(3)) return E("#VALUE!");
      const t = text(0), st = num(1), k = num(2);
      if (isErr(t)) return t;
      if (isErr(st) || isErr(k) || st < 1 || k < 0) return E("#VALUE!");
      return [...t].slice(st - 1, st - 1 + k).join("");
    }
    case "FIND": {
      if (!argc(2, 3)) return E("#VALUE!");
      const needle = text(0), hay = text(1), from = args.length > 2 ? num(2) : 1;
      if (isErr(needle)) return needle;
      if (isErr(hay)) return hay;
      if (isErr(from)) return from;
      const cs = [...hay];
      const idx = cs.join("").indexOf(needle, cs.slice(0, Math.max(0, from - 1)).join("").length);
      return idx < 0 ? 0 : [...hay.slice(0, idx)].length + 1;
    }
    case "SUBSTITUTE": {
      if (!argc(3)) return E("#VALUE!");
      const t = text(0), a = text(1), b = text(2);
      if (isErr(t)) return t;
      if (isErr(a)) return a;
      if (isErr(b)) return b;
      return a ? boundedJoin(t.split(a), b) : t;
    }
    case "CONTAINS": {
      if (!argc(2)) return E("#VALUE!");
      const needle = text(1);
      if (isErr(needle)) return needle;
      const n = needle.toLowerCase();
      if (Array.isArray(args[0])) return flat(args[0]).some((v) => toText(v).toLowerCase() === n || toText(v).toLowerCase().includes(n));
      const t = text(0);
      return isErr(t) ? t : t.toLowerCase().includes(n);
    }
    case "REGEXMATCH": {
      if (!argc(2)) return E("#VALUE!");
      const t = text(0);
      const patNode = argNodes[1];
      const pat = patNode?.k === "lit" && patNode.rawStr !== undefined ? patNode.rawStr : text(1);
      if (isErr(t)) return t;
      if (isErr(pat)) return pat;
      if (t.length > MAX_REGEX_INPUT) return E("#VALUE!");
      const re = safeRegex(pat);
      if (isErr(re)) return re;
      return re.test(t);
    }
    case "REGEXEXTRACT": {
      if (!argc(2)) return E("#VALUE!");
      const t = text(0);
      const patNode = argNodes[1];
      const pat = patNode?.k === "lit" && patNode.rawStr !== undefined ? patNode.rawStr : text(1);
      if (isErr(t)) return t;
      if (isErr(pat)) return pat;
      if (t.length > MAX_REGEX_INPUT) return E("#VALUE!");
      const re = safeRegex(pat);
      if (isErr(re)) return re;
      const m = re.exec(t);
      if (!m) return "";
      return m[1] !== undefined ? m[1] : m[0];
    }
    case "REGEXREPLACE": {
      if (!argc(3)) return E("#VALUE!");
      const t = text(0);
      const patNode = argNodes[1];
      const pat = patNode?.k === "lit" && patNode.rawStr !== undefined ? patNode.rawStr : text(1);
      const rep = text(2);
      if (isErr(t)) return t;
      if (isErr(pat)) return pat;
      if (isErr(rep)) return rep;
      if (t.length > MAX_REGEX_INPUT || rep.length > maxFormulaText) return E("#VALUE!");
      const re = safeRegex(pat, "g");
      if (isErr(re)) return re;
      const LIMIT_ERR = Symbol("regex_limit");
      let outLen = 0;
      let lastIdx = 0;
      let count = 0;
      try {
        const res = t.replace(re, (...cbArgs: unknown[]) => {
          count++;
          if (count > MAX_REGEX_REPLACEMENTS) throw LIMIT_ERR;
          const match = cbArgs[0] as string;
          const offset = cbArgs[cbArgs.length - 2] as number;
          const str = cbArgs[cbArgs.length - 1] as string;
          const groups = cbArgs.slice(1, cbArgs.length - 2) as (string | undefined)[];
          outLen += Math.max(0, offset - lastIdx);
          lastIdx = offset + match.length;
          const expanded = rep.replace(/\$(\$|&|`|'|\d{1,2})/g, (tok, kind: string) => {
            if (kind === "$") return "$";
            if (kind === "&") return match;
            if (kind === "`") return str.slice(0, offset);
            if (kind === "'") return str.slice(offset + match.length);
            const idx = Number(kind);
            return idx >= 1 && idx <= groups.length ? (groups[idx - 1] ?? "") : tok;
          });
          outLen += expanded.length;
          if (outLen > maxFormulaText) throw LIMIT_ERR;
          return expanded;
        });
        outLen += Math.max(0, t.length - lastIdx);
        return outLen > maxFormulaText || res.length > maxFormulaText ? E("#VALUE!") : res;
      } catch (err) {
        if (err === LIMIT_ERR) return E("#VALUE!");
        throw err;
      }
    }
    case "TEXT": { if (!argc(1)) return E("#VALUE!"); const e = firstErr(); return e ?? toText(args[0]); }
    case "VALUE": { if (!argc(1)) return E("#VALUE!"); return num(0); }
    case "TODAY": return env.today;
    case "NOW": return env.now;
    case "DATE": {
      if (!argc(3)) return E("#VALUE!");
      const y = num(0), m = num(1), d = num(2);
      for (const x of [y, m, d]) if (isErr(x)) return x;
      const t = new Date(Date.UTC(y as number, (m as number) - 1, d as number));
      if (isNaN(t.getTime())) return E("#VALUE!");
      return fromDayNumber(t.getTime() / 86400_000, false);
    }
    case "YEAR": case "MONTH": case "DAY": case "WEEKDAY": {
      if (!argc(1)) return E("#VALUE!");
      const v = s(0);
      if (isErr(v)) return v;
      if (v === null || v === "") return null;
      const p = typeof v === "string" ? dateParts(v) : null;
      if (!p) return E("#VALUE!");
      if (name === "YEAR") return p.y;
      if (name === "MONTH") return p.m;
      if (name === "DAY") return p.d;
      const wd = new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay();
      return wd === 0 ? 7 : wd;
    }
    case "DATEADD": {
      if (!argc(2, 3)) return E("#VALUE!");
      const v = s(0), k = num(1);
      if (isErr(v)) return v;
      if (isErr(k)) return k;
      if (v === null || v === "") return null;
      if (!isDate(v)) return E("#VALUE!");
      const unit = args.length > 2 ? toText(s(2)).toLowerCase().replace(/s$/, "") : "day";
      switch (unit) {
        case "day": case "天": case "日": return binary("+", v, k);
        case "week": case "周": return binary("+", v, k * 7);
        case "month": case "月": return addMonths(v, Math.trunc(k)) ?? E("#VALUE!");
        case "year": case "年": return addMonths(v, Math.trunc(k) * 12) ?? E("#VALUE!");
        default: return E("#VALUE!");
      }
    }
    case "DATEDIF": {
      if (!argc(2, 3)) return E("#VALUE!");
      const a = s(0), b = s(1);
      if (isErr(a)) return a;
      if (isErr(b)) return b;
      if (a === null || a === "" || b === null || b === "") return null;
      if (!isDate(a) || !isDate(b)) return E("#VALUE!");
      const unit = args.length > 2 ? toText(s(2)).toLowerCase().replace(/s$/, "") : "day";
      if (unit === "day" || unit === "天" || unit === "日" || unit === "d") return Math.floor(dayNumber(b)! - dayNumber(a)!);
      const pa = dateParts(a)!, pb = dateParts(b)!;
      let months = (pb.y - pa.y) * 12 + (pb.m - pa.m);
      if (pb.d < pa.d) months -= Math.sign(months) || 0;
      if (unit === "month" || unit === "月" || unit === "m") return months;
      if (unit === "year" || unit === "年" || unit === "y") return Math.trunc(months / 12);
      return E("#VALUE!");
    }
    case "DATEFORMAT": {
      if (!argc(2)) return E("#VALUE!");
      const v = s(0), fmt = text(1);
      if (isErr(v)) return v;
      if (isErr(fmt)) return fmt;
      if (v === null || v === "") return "";
      if (!isDate(v)) return E("#VALUE!");
      return formatDatePattern(v, fmt);
    }
    case "WORKDAY": {
      if (!argc(2)) return E("#VALUE!");
      const v = s(0), k = num(1);
      if (isErr(v)) return v;
      if (isErr(k)) return k;
      if (v === null || v === "") return null;
      if (!isDate(v)) return E("#VALUE!");
      return addWorkdays(v, k);
    }
    case "NETWORKDAYS": {
      if (!argc(2)) return E("#VALUE!");
      const a = s(0), b = s(1);
      if (isErr(a)) return a;
      if (isErr(b)) return b;
      if (a === null || a === "" || b === null || b === "") return null;
      if (!isDate(a) || !isDate(b)) return E("#VALUE!");
      return countWorkdays(a, b);
    }
  }
  return E("#NAME?");
}
