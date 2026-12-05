// 表格公式：Markdown 表格里以「=」开头的单元格按公式计算，文件里只存公式，显示时算出结果。
// 单元格地址和 Excel 一样：列是 A B C…，行从表头开始数（表头是第 1 行，分隔行 |---| 不算）。
// 支持 A1、$A$1、A2:B5、整列 B:B（不含公式所在的格子）、+ - * / ^ % & 和比较运算、常用函数。
// 网页和服务器共用，iOS 的 TableFormula.swift 按同样的规则实现，用例见 test/fixtures/table-formula.json。

type Err = { err: string };
type Val = number | string | boolean | null | Err;
type Arg = Val | Val[];

export const FORMULA_ERRORS = ["#DIV/0!", "#REF!", "#NAME?", "#VALUE!", "#CYCLE!", "#ERROR!"];

const isErr = (v: unknown): v is Err => typeof v === "object" && v !== null && !Array.isArray(v) && "err" in v;
const E = (err: string): Err => ({ err });

export const isFormula = (cell: string) => /^\s*=/.test(cell) && cell.trim().length > 1;

/// 表格里有没有公式
export function hasFormula(rows: string[][]): boolean {
  return rows.some((r) => r.some(isFormula));
}

/// 列号（0 开始）→ 字母
export function colName(c: number): string {
  let s = "";
  for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

function colIndex(s: string): number {
  let n = 0;
  for (const ch of s.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

// MARK: 词法

type Tok =
  | { t: "num"; v: number }
  | { t: "str"; v: string }
  | { t: "ref"; c: number; r: number }
  | { t: "name"; v: string }
  | { t: "op"; v: string };

function tokenize(src: string): Tok[] | null {
  const out: Tok[] = [];
  const s = src.replace(/[（）＋－＊／，：＝＜＞]/g, (ch) => ({ "（": "(", "）": ")", "＋": "+", "－": "-", "＊": "*", "／": "/", "，": ",", "：": ":", "＝": "=", "＜": "<", "＞": ">" })[ch]!);
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '"' || ch === "“" || ch === "”") {
      let j = i + 1, v = "";
      for (;;) {
        if (j >= s.length) return null;
        if (s[j] === '"' || s[j] === "”" || s[j] === "“") {
          if (s[j + 1] === '"') { v += '"'; j += 2; continue; }
          break;
        }
        v += s[j++];
      }
      out.push({ t: "str", v });
      i = j + 1;
      continue;
    }
    const num = /^(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/.exec(s.slice(i));
    if (num) { out.push({ t: "num", v: Number(num[0]) }); i += num[0].length; continue; }
    const ref = /^\$?([A-Za-z]{1,3})\$?(\d+)(?![A-Za-z0-9_(])/.exec(s.slice(i));
    if (ref) { out.push({ t: "ref", c: colIndex(ref[1]), r: Number(ref[2]) - 1 }); i += ref[0].length; continue; }
    const name = /^\$?[A-Za-z_][A-Za-z0-9_.]*/.exec(s.slice(i));
    if (name) { out.push({ t: "name", v: name[0].replace(/^\$/, "").toUpperCase() }); i += name[0].length; continue; }
    const op = /^(<=|>=|<>|[-+*/^&=<>(),:%])/.exec(s.slice(i));
    if (op) { out.push({ t: "op", v: op[0] }); i += op[0].length; continue; }
    return null;
  }
  return out;
}

// MARK: 语法树

type Node =
  | { k: "lit"; v: Val }
  | { k: "ref"; c: number; r: number }
  | { k: "range"; c1: number; r1: number; c2: number; r2: number } // r = -1：整列
  | { k: "un"; op: string; a: Node }
  | { k: "bin"; op: string; a: Node; b: Node }
  | { k: "call"; name: string; args: Node[] };

class Parser {
  i = 0;
  constructor(private toks: Tok[]) {}
  peek(): Tok | undefined { return this.toks[this.i]; }
  isOp(v: string) { const t = this.peek(); return t?.t === "op" && t.v === v; }
  eat(v: string) { if (!this.isOp(v)) throw new Error("syntax"); this.i++; }
  parse(): Node { const n = this.cmp(); if (this.i < this.toks.length) throw new Error("syntax"); return n; }
  cmp(): Node {
    let a = this.cat();
    for (;;) {
      const t = this.peek();
      if (t?.t === "op" && ["=", "<>", "<", ">", "<=", ">="].includes(t.v)) { this.i++; a = { k: "bin", op: t.v, a, b: this.cat() }; }
      else return a;
    }
  }
  cat(): Node {
    let a = this.add();
    while (this.isOp("&")) { this.i++; a = { k: "bin", op: "&", a, b: this.add() }; }
    return a;
  }
  add(): Node {
    let a = this.mul();
    for (;;) {
      if (this.isOp("+") || this.isOp("-")) { const op = (this.toks[this.i++] as { v: string }).v; a = { k: "bin", op, a, b: this.mul() }; }
      else return a;
    }
  }
  mul(): Node {
    let a = this.pow();
    for (;;) {
      if (this.isOp("*") || this.isOp("/")) { const op = (this.toks[this.i++] as { v: string }).v; a = { k: "bin", op, a, b: this.pow() }; }
      else return a;
    }
  }
  pow(): Node {
    let a = this.unary();
    while (this.isOp("^")) { this.i++; a = { k: "bin", op: "^", a, b: this.unary() }; }
    return a;
  }
  unary(): Node {
    if (this.isOp("-")) { this.i++; return { k: "un", op: "-", a: this.unary() }; }
    if (this.isOp("+")) { this.i++; return this.unary(); }
    return this.postfix();
  }
  postfix(): Node {
    let a = this.primary();
    while (this.isOp("%")) { this.i++; a = { k: "un", op: "%", a }; }
    return a;
  }
  primary(): Node {
    const t = this.toks[this.i++];
    if (!t) throw new Error("syntax");
    if (t.t === "num") return { k: "lit", v: t.v };
    if (t.t === "str") return { k: "lit", v: t.v };
    if (t.t === "ref") {
      if (this.isOp(":")) {
        this.i++;
        const u = this.toks[this.i++];
        if (u?.t !== "ref") throw new Error("syntax");
        return { k: "range", c1: Math.min(t.c, u.c), r1: Math.min(t.r, u.r), c2: Math.max(t.c, u.c), r2: Math.max(t.r, u.r) };
      }
      return { k: "ref", c: t.c, r: t.r };
    }
    if (t.t === "name") {
      if (this.isOp("(")) {
        this.i++;
        const args: Node[] = [];
        if (!this.isOp(")")) {
          for (;;) {
            args.push(this.cmp());
            if (this.isOp(",")) { this.i++; continue; }
            break;
          }
        }
        this.eat(")");
        return { k: "call", name: t.v, args };
      }
      if (t.v === "TRUE" || t.v === "FALSE") return { k: "lit", v: t.v === "TRUE" };
      // 整列 B:B
      if (/^[A-Z]{1,3}$/.test(t.v) && this.isOp(":")) {
        this.i++;
        const u = this.toks[this.i++];
        if (u?.t !== "name" || !/^[A-Z]{1,3}$/.test(u.v)) throw new Error("syntax");
        const a = colIndex(t.v), b = colIndex(u.v);
        return { k: "range", c1: Math.min(a, b), r1: -1, c2: Math.max(a, b), r2: -1 };
      }
      return { k: "lit", v: E("#NAME?") };
    }
    if (t.t === "op" && t.v === "(") { const n = this.cmp(); this.eat(")"); return n; }
    throw new Error("syntax");
  }
}

// MARK: 求值

/// 普通单元格的值：数字（可带千分位、百分号、货币符号）、TRUE/FALSE、文字、空
export function literalValue(raw: string): Val {
  const s = raw.trim();
  if (!s) return null;
  const m = /^([-+]?)[¥$€£]?\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)(%?)$/.exec(s);
  if (m) {
    const n = Number(m[2].replace(/,/g, "")) * (m[1] === "-" ? -1 : 1);
    return m[3] ? n / 100 : n;
  }
  if (/^(true|false)$/i.test(s)) return s.toLowerCase() === "true";
  return s;
}

function toNum(v: Val): number | Err {
  if (isErr(v)) return v;
  if (v === null) return 0;
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  const l = literalValue(v);
  return typeof l === "number" ? l : E("#VALUE!");
}

function toText(v: Val): string {
  if (v === null) return "";
  if (typeof v === "number") return formatNumber(v);
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (isErr(v)) return v.err;
  return v;
}

function toBool(v: Val): boolean | Err {
  if (isErr(v)) return v;
  if (typeof v === "boolean") return v;
  if (v === null) return false;
  if (typeof v === "number") return v !== 0;
  if (/^true$/i.test(v)) return true;
  if (/^false$/i.test(v)) return false;
  return E("#VALUE!");
}

/// 数字显示：最多 10 位有效数字，去掉多余的 0
export function formatNumber(n: number): string {
  if (!Number.isFinite(n)) return "#VALUE!";
  if (Object.is(n, -0) || n === 0) return "0";
  if (Number.isInteger(n) && Math.abs(n) < 1e15) return String(n);
  const abs = Math.abs(n);
  if (abs >= 1e15 || abs < 1e-6) return n.toPrecision(10).replace(/\.?0+e/, "e");
  let s = n.toPrecision(10);
  if (s.includes(".")) s = s.replace(/0+$/, "").replace(/\.$/, "");
  return s;
}

function compare(a: Val, b: Val): number {
  // 数字 < 文字 < 布尔（和 Excel 一样），文字不区分大小写
  const rank = (v: Val) => (typeof v === "number" || v === null ? 0 : typeof v === "string" ? 1 : 2);
  const ra = rank(a), rb = rank(b);
  if (ra !== rb) {
    if (a === null && typeof b === "string") return "".localeCompare(b);
    if (b === null && typeof a === "string") return a.localeCompare("");
    return ra - rb;
  }
  if (ra === 0) return ((a as number) ?? 0) - ((b as number) ?? 0);
  if (ra === 1) { const x = (a as string).toLowerCase(), y = (b as string).toLowerCase(); return x < y ? -1 : x > y ? 1 : 0; }
  return Number(a) - Number(b);
}

/// SUMIF / COUNTIF 的条件：">5" "<=3" "<>完成" "=a" "苹果*"（* ? 通配）
function criterion(c: Val): (v: Val) => boolean {
  if (typeof c === "number" || typeof c === "boolean") return (v) => v !== null && !isErr(v) && compare(v, c) === 0;
  const s = typeof c === "string" ? c : "";
  const m = /^(<=|>=|<>|<|>|=)?(.*)$/s.exec(s)!;
  const op = m[1] ?? "=";
  const target = literalValue(m[2]);
  if (typeof target === "number") {
    return (v) => {
      const n = typeof v === "number" ? v : typeof v === "string" ? literalValue(v) : null;
      if (typeof n !== "number") return op === "<>";
      switch (op) { case "<": return n < target; case ">": return n > target; case "<=": return n <= target; case ">=": return n >= target; case "<>": return n !== target; default: return n === target; }
    };
  }
  const text = m[2];
  if (op === "=" || op === "<>") {
    const re = new RegExp("^" + text.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$", "is");
    return (v) => {
      const hit = text === "" ? v === null || v === "" : v !== null && !isErr(v) && re.test(toText(v));
      return op === "=" ? hit : !hit;
    };
  }
  return (v) => {
    if (typeof v !== "string") return false;
    const d = compare(v, text);
    switch (op) { case "<": return d < 0; case ">": return d > 0; case "<=": return d <= 0; default: return d >= 0; }
  };
}

const flat = (args: Arg[]): Val[] => args.flatMap((a) => (Array.isArray(a) ? a : [a]));

/// 函数参数里，单元格引用来的文字不算数字；直接写的参数会转成数字
function numbers(args: Arg[]): number[] | Err {
  const out: number[] = [];
  for (const a of args) {
    if (Array.isArray(a)) {
      for (const v of a) { if (isErr(v)) return v; if (typeof v === "number") out.push(v); }
    } else {
      if (a === null) continue;
      const n = toNum(a);
      if (isErr(n)) return n;
      out.push(n);
    }
  }
  return out;
}

function round(n: number, d: number): number {
  const k = Math.pow(10, d);
  const x = Math.abs(n) * k;
  const r = Math.round(x + 1e-9 * Math.max(1, x)) / k;
  return n < 0 ? -r : r;
}

export interface FormulaOptions { today?: string }

class Sheet {
  private cache = new Map<string, Val>();
  private visiting = new Set<string>();
  constructor(private cells: string[][], private opt: FormulaOptions) {}

  get rowCount() { return this.cells.length; }
  get colCount() { return this.cells.reduce((m, r) => Math.max(m, r.length), 0); }

  value(r: number, c: number): Val {
    if (r < 0 || c < 0 || r >= this.rowCount || c >= this.colCount) return E("#REF!");
    const raw = this.cells[r][c] ?? "";
    if (!isFormula(raw)) return literalValue(raw);
    const key = `${r},${c}`;
    const hit = this.cache.get(key);
    if (hit !== undefined) return hit;
    if (this.visiting.has(key)) return E("#CYCLE!");
    this.visiting.add(key);
    let v: Val;
    const toks = tokenize(raw.trim().slice(1));
    if (!toks) v = E("#ERROR!");
    else {
      let node: Node | null = null;
      try { node = new Parser(toks).parse(); } catch { v = E("#ERROR!"); }
      if (node) {
        const out = this.eval(node, r, c);
        v = Array.isArray(out) ? (out.length === 1 ? out[0] : E("#VALUE!")) : out;
      }
    }
    this.visiting.delete(key);
    // 循环引用上的格子都标成 #CYCLE!
    this.cache.set(key, v!);
    return v!;
  }

  private range(n: Extract<Node, { k: "range" }>, r0: number, c0: number): Val[] | Err {
    const whole = n.r1 < 0;
    const r1 = whole ? 0 : n.r1, r2 = whole ? this.rowCount - 1 : n.r2;
    if (!whole && (r2 >= this.rowCount || n.c2 >= this.colCount)) return E("#REF!");
    if (n.c2 >= this.colCount) return E("#REF!");
    const out: Val[] = [];
    for (let r = r1; r <= r2; r++) {
      for (let c = n.c1; c <= n.c2; c++) {
        if (whole && r === r0 && c === c0) continue;
        out.push(this.value(r, c));
      }
    }
    return out;
  }

  private eval(n: Node, r0: number, c0: number): Arg {
    switch (n.k) {
      case "lit": return n.v;
      case "ref": return this.value(n.r, n.c);
      case "range": return this.range(n, r0, c0) as Arg;
      case "un": {
        const a = this.scalar(n.a, r0, c0);
        const x = toNum(a);
        if (isErr(x)) return x;
        return n.op === "-" ? -x : x / 100;
      }
      case "bin": {
        const a = this.scalar(n.a, r0, c0);
        const b = this.scalar(n.b, r0, c0);
        if (isErr(a)) return a;
        if (isErr(b)) return b;
        if (n.op === "&") return toText(a) + toText(b);
        if (["=", "<>", "<", ">", "<=", ">="].includes(n.op)) {
          const d = compare(a, b);
          switch (n.op) { case "=": return d === 0; case "<>": return d !== 0; case "<": return d < 0; case ">": return d > 0; case "<=": return d <= 0; default: return d >= 0; }
        }
        const x = toNum(a), y = toNum(b);
        if (isErr(x)) return x;
        if (isErr(y)) return y;
        switch (n.op) {
          case "+": return x + y;
          case "-": return x - y;
          case "*": return x * y;
          case "/": return y === 0 ? E("#DIV/0!") : x / y;
          case "^": { const p = Math.pow(x, y); return Number.isFinite(p) ? p : E("#VALUE!"); }
        }
        return E("#ERROR!");
      }
      case "call": return this.call(n.name, n.args, r0, c0);
    }
  }

  private scalar(n: Node, r0: number, c0: number): Val {
    const v = this.eval(n, r0, c0);
    if (Array.isArray(v)) return v.length === 1 ? v[0] : E("#VALUE!");
    return v;
  }

  private call(name: string, nodes: Node[], r0: number, c0: number): Arg {
    const argc = (min: number, max = min) => nodes.length >= min && nodes.length <= max;
    const all = () => nodes.map((x) => this.eval(x, r0, c0));
    const s = (i: number) => this.scalar(nodes[i], r0, c0);
    const num = (i: number) => toNum(s(i));
    const firstErr = (args: Arg[]) => flat(args).find(isErr);
    switch (name) {
      case "SUM": { const ns = numbers(all()); return isErr(ns) ? ns : ns.reduce((a, b) => a + b, 0); }
      case "AVERAGE": case "AVG": { const ns = numbers(all()); if (isErr(ns)) return ns; return ns.length ? ns.reduce((a, b) => a + b, 0) / ns.length : E("#DIV/0!"); }
      case "MIN": { const ns = numbers(all()); return isErr(ns) ? ns : ns.length ? Math.min(...ns) : 0; }
      case "MAX": { const ns = numbers(all()); return isErr(ns) ? ns : ns.length ? Math.max(...ns) : 0; }
      case "COUNT": return flat(all()).filter((v) => typeof v === "number").length;
      case "COUNTA": return flat(all()).filter((v) => v !== null && v !== "").length;
      case "ROUND": {
        if (!argc(1, 2)) return E("#VALUE!");
        const x = num(0), d = nodes.length > 1 ? num(1) : 0;
        if (isErr(x)) return x;
        if (isErr(d)) return d;
        return round(x, Math.trunc(d));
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
        const x = num(0), y = num(1);
        if (isErr(x)) return x;
        if (isErr(y)) return y;
        const p = Math.pow(x, y);
        return Number.isFinite(p) ? p : E("#VALUE!");
      }
      case "SQRT": { if (!argc(1)) return E("#VALUE!"); const x = num(0); return isErr(x) ? x : x < 0 ? E("#VALUE!") : Math.sqrt(x); }
      case "IF": {
        if (!argc(2, 3)) return E("#VALUE!");
        const c = toBool(s(0));
        if (isErr(c)) return c;
        return c ? s(1) : nodes.length > 2 ? s(2) : false;
      }
      case "AND": case "OR": {
        // 区域里的空格和文字不算
        const vs = flat(all()).filter((v) => v !== null && !(typeof v === "string" && isErr(toBool(v))));
        const e = vs.find(isErr);
        if (e) return e;
        const bs = vs.map(toBool);
        const be = bs.find(isErr);
        if (be) return be;
        if (!bs.length) return E("#VALUE!");
        return name === "AND" ? bs.every(Boolean) : bs.some(Boolean);
      }
      case "NOT": { if (!argc(1)) return E("#VALUE!"); const b = toBool(s(0)); return isErr(b) ? b : !b; }
      case "IFERROR": { if (!argc(2)) return E("#VALUE!"); const v = s(0); return isErr(v) ? s(1) : v; }
      case "SUMIF": case "AVERAGEIF": {
        if (!argc(2, 3)) return E("#VALUE!");
        const range = this.eval(nodes[0], r0, c0);
        const crit = s(1);
        const vals = Array.isArray(range) ? range : [range];
        const sumRange = nodes.length > 2 ? this.eval(nodes[2], r0, c0) : vals;
        const sums = Array.isArray(sumRange) ? sumRange : [sumRange];
        if (isErr(range)) return range;
        if (isErr(crit)) return crit;
        const test = criterion(crit);
        let total = 0, count = 0;
        vals.forEach((v, i) => {
          if (!test(v)) return;
          const x = sums[i];
          if (typeof x === "number") { total += x; count++; }
        });
        if (name === "SUMIF") return total;
        return count ? total / count : E("#DIV/0!");
      }
      case "COUNTIF": {
        if (!argc(2)) return E("#VALUE!");
        const range = this.eval(nodes[0], r0, c0);
        if (isErr(range)) return range;
        const crit = s(1);
        if (isErr(crit)) return crit;
        const test = criterion(crit);
        return (Array.isArray(range) ? range : [range]).filter(test).length;
      }
      case "CONCAT": case "CONCATENATE": { const a = all(); const e = firstErr(a); return e ?? flat(a).map(toText).join(""); }
      case "LEN": { if (!argc(1)) return E("#VALUE!"); const v = s(0); return isErr(v) ? v : [...toText(v)].length; }
      case "UPPER": { if (!argc(1)) return E("#VALUE!"); const v = s(0); return isErr(v) ? v : toText(v).toUpperCase(); }
      case "LOWER": { if (!argc(1)) return E("#VALUE!"); const v = s(0); return isErr(v) ? v : toText(v).toLowerCase(); }
      case "TODAY": return this.opt.today ?? new Date().toISOString().slice(0, 10);
    }
    return E("#NAME?");
  }
}

/// 计算整张表：rows 是表头 + 数据行（不含分隔行）的单元格原文。返回每格显示的文字（普通单元格原样）
export function evaluateTable(rows: string[][], opt: FormulaOptions = {}): string[][] {
  const sheet = new Sheet(rows, opt);
  return rows.map((row, r) => row.map((cell, c) => (isFormula(cell) ? toText(sheet.value(r, c)) : cell)));
}

/// Markdown 表格的一行拆成单元格（\| 是单元格里的竖线）
export function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const out: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && s[i + 1] === "|") { cur += "|"; i++; continue; }
    if (s[i] === "|") { out.push(cur.trim()); cur = ""; continue; }
    cur += s[i];
  }
  out.push(cur.trim());
  return out;
}

const DELIM = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/// 把 Markdown 里所有带公式的表格换成计算结果（给助理读、进知识库用）。代码块里的不动
export function computeTablesInMarkdown(md: string, opt: FormulaOptions = {}): string {
  if (!md.includes("=")) return md;
  const lines = md.split("\n");
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    const f = /^(```|~~~)/.exec(t)?.[1];
    if (fence) { if (f === fence) fence = null; continue; }
    if (f) { fence = f; continue; }
    if (!lines[i].includes("|") || i + 1 >= lines.length || !DELIM.test(lines[i + 1])) continue;
    let end = i + 1;
    while (end + 1 < lines.length && lines[end + 1].includes("|") && lines[end + 1].trim()) end++;
    const idx = [i, ...Array.from({ length: end - i - 1 }, (_, k) => i + 2 + k)];
    const rows = idx.map((k) => splitRow(lines[k]));
    if (hasFormula(rows)) {
      const vals = evaluateTable(rows, opt);
      idx.forEach((k, n) => {
        if (!rows[n].some(isFormula)) return;
        lines[k] = "| " + vals[n].map((v) => v.replace(/\|/g, "\\|")).join(" | ") + " |";
      });
    }
    i = end;
  }
  return lines.join("\n");
}

/// 带公式的表格算出来的样子（只列这些表格，给助理参考）；没有公式返回空字符串
export function formulaTableResults(md: string, opt: FormulaOptions = {}): string {
  if (!md.includes("=")) return "";
  const a = md.split("\n"), b = computeTablesInMarkdown(md, opt).split("\n");
  const out: string[] = [];
  let fence: string | null = null;
  for (let i = 0; i < a.length; i++) {
    const t = a[i].trim();
    const f = /^(```|~~~)/.exec(t)?.[1];
    if (fence) { if (f === fence) fence = null; continue; }
    if (f) { fence = f; continue; }
    if (!a[i].includes("|") || i + 1 >= a.length || !DELIM.test(a[i + 1])) continue;
    let end = i + 1;
    while (end + 1 < a.length && a[end + 1].includes("|") && a[end + 1].trim()) end++;
    let changed = false;
    for (let k = i; k <= end; k++) if (a[k] !== b[k]) changed = true;
    if (changed) out.push(b.slice(i, end + 1).join("\n"));
    i = end;
  }
  return out.join("\n\n");
}
