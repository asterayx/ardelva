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
  | { t: "str"; v: string }
  | { t: "ref"; v: string }
  | { t: "id"; v: string }
  | { t: "op"; v: string }
  | { t: "("} | { t: ")" } | { t: "," };

export class FormulaError extends Error {}
export class MissingReference extends FormulaError {}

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
      const close = ch === "“" ? "”" : ch;
      let s = "";
      let j = i + 1;
      for (; j < src.length; j++) {
        if (src[j] === "\\" && j + 1 < src.length) { s += src[++j]; continue; }
        if (src[j] === close || (close === "”" && src[j] === '"')) break;
        s += src[j];
      }
      if (j >= src.length) throw new FormulaError("文字少了结尾的引号");
      out.push({ t: "str", v: s });
      i = j + 1;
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
  | { k: "lit"; v: Val }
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
  "XLOOKUP", "IF", "IFS", "SWITCH", "AND", "OR", "NOT", "IFERROR", "ISBLANK",
  "SUM", "AVERAGE", "AVG", "MIN", "MAX", "COUNT", "COUNTA", "ROUND", "ROUNDUP", "ROUNDDOWN", "ABS", "INT", "MOD", "POWER", "SQRT",
  "CONCAT", "CONCATENATE", "JOIN", "LEN", "UPPER", "LOWER", "TRIM", "LEFT", "RIGHT", "MID", "FIND", "SUBSTITUTE", "CONTAINS", "TEXT", "VALUE",
  "TODAY", "NOW", "DATE", "YEAR", "MONTH", "DAY", "WEEKDAY", "DATEADD", "DATEDIF",
]);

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
      case "str": return { k: "lit", v: t.v };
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
      const close = ch === "“" ? "”" : ch;
      let end=i+1;
      while (end<src.length) {
        const c=src[end++];
        if (c==="\\") { end++; continue; }
        if (c===close || (close==="”" && c==='"')) break;
      }
      out += src.slice(i, end);
      i = end;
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
export const isDate = (v: unknown): v is string => typeof v === "string" && DATE_RE.test(v);

function dateParts(s: string): { y: number; m: number; d: number; h: number; min: number; time: boolean } | null {
  const m = DATE_RE.exec(s);
  if (!m) return null;
  return { y: +m[1], m: +m[2], d: +m[3], h: m[4] ? +m[4] : 0, min: m[5] ? +m[5] : 0, time: !!m[4] };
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
  }
  const args = argNodes.map((a) => evaluate(a, env));
  const s = (i: number) => scalar(args[i]);
  const num = (i: number) => toNum(args[i]);
  const text = (i: number): string | Err => { const v = s(i); return isErr(v) ? v : toText(v); };
  const firstErr = () => args.flatMap(flat).find(isErr);
  switch (name) {
    case "XLOOKUP": {
      if(args.some(isErr))return args.find(isErr)!;
      // Exact match only. The key and result lists must have identical row order.
      if (!argc(3) || !Array.isArray(args[1]) || !Array.isArray(args[2]) || args[1].length !== args[2].length) return E("#VALUE!");
      const needle = s(0);
      if (isErr(needle)) return needle;
      for (const [i, value] of args[1].entries()) {
        if (isErr(value)) return value;
        if (typeof needle === "string" && typeof value === "string"
          ? needle.toLowerCase() === value.toLowerCase() : needle === value) return args[2][i];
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
  }
  return E("#NAME?");
}
