"""A compact Excel formula engine for checking workbooks without Excel or LibreOffice.

    from formula import Model
    m = Model("output/model.xlsx")          # or Model(openpyxl_workbook)
    m.evaluate_all()                         # every formula cell, in dependency order
    m.values[("Sheet1", 10, 2)]              # computed value of B10 (row, col 1-based)
    m.status[("Sheet1", 10, 2)]              # "ok" | "error" | "unsupported: XLOOKUP" | "circular" | ...

Supports arithmetic (+ - * / ^ & %), comparisons, cell / range / whole-column references, other
sheets ('Sheet name'!A1), defined names that point at ranges, array constants, and these functions:
SUM SUMPRODUCT SUMIF SUMIFS PRODUCT AVERAGE AVERAGEIF AVERAGEIFS MIN MAX MINIFS MAXIFS COUNT COUNTA
COUNTBLANK COUNTIF COUNTIFS MEDIAN LARGE SMALL RANK ROUND ROUNDUP ROUNDDOWN INT TRUNC ABS MOD POWER
SQRT EXP LN LOG LOG10 SIGN CEILING FLOOR IF IFS IFERROR IFNA AND OR NOT XOR SWITCH CHOOSE ISBLANK
ISNUMBER ISTEXT ISERROR ISERR ISNA ISLOGICAL NA INDEX MATCH VLOOKUP HLOOKUP XLOOKUP ROW ROWS COLUMN
COLUMNS CONCATENATE CONCAT TEXTJOIN LEFT RIGHT MID LEN UPPER LOWER PROPER TRIM SUBSTITUTE REPT FIND
SEARCH TEXT VALUE N EXACT DATE YEAR MONTH DAY EDATE EOMONTH DAYS WEEKDAY TODAY NOW NPV IRR PMT PV FV
STDEV STDEV.S STDEV.P VAR VAR.S VAR.P.
Anything else (OFFSET, INDIRECT, structured table references, links to other workbooks, ...) makes
the cell "unsupported" — and every cell that depends on it — so it is reported as not verified,
never guessed.

Part of the Ardelva xlsx skill (Apache-2.0, see LICENSE.txt / NOTICE.txt).
"""

from __future__ import annotations

import datetime as dt
import math
import re
import statistics
import sys

sys.path.insert(0, __import__("os").path.dirname(__import__("os").path.abspath(__file__)))
from numfmt import format_value, from_serial, to_serial  # noqa: E402

MAX_ROW, MAX_COL = 1048576, 16384


# ------------------------------------------------------------------ values

class XLError(Exception):
    """An Excel error value (#DIV/0! ...). Raised to propagate, stored as the cell's value."""

    def __init__(self, code):
        super().__init__(code)
        self.code = code

    def __repr__(self):
        return self.code

    def __eq__(self, other):
        return isinstance(other, XLError) and other.code == self.code

    def __hash__(self):
        return hash(self.code)


class Unsupported(Exception):
    pass


class Circular(Exception):
    pass


ERRORS = ("#DIV/0!", "#N/A", "#NAME?", "#NULL!", "#NUM!", "#REF!", "#VALUE!", "#SPILL!", "#CALC!", "#GETTING_DATA")


def col_num(s):
    n = 0
    for c in s.upper():
        n = n * 26 + ord(c) - 64
    return n


def col_letter(n):
    s = ""
    while n:
        n, r = divmod(n - 1, 26)
        s = chr(65 + r) + s
    return s


def addr(r, c):
    return f"{col_letter(c)}{r}"


class Ref:
    """A rectangular reference on one sheet (1-based, inclusive)."""
    __slots__ = ("sheet", "r1", "c1", "r2", "c2", "whole")

    def __init__(self, sheet, r1, c1, r2, c2, whole=""):
        self.sheet, self.r1, self.c1, self.r2, self.c2, self.whole = sheet, r1, c1, r2, c2, whole

    @property
    def single(self):
        return self.r1 == self.r2 and self.c1 == self.c2

    def __repr__(self):
        a = addr(self.r1, self.c1) + ("" if self.single else ":" + addr(self.r2, self.c2))
        return f"{self.sheet}!{a}"


class Array:
    """A 2-D block of values (rows of cells), from a range or an array operation."""
    __slots__ = ("rows",)

    def __init__(self, rows):
        self.rows = rows

    def flat(self):
        return [v for row in self.rows for v in row]

    @property
    def shape(self):
        return len(self.rows), len(self.rows[0]) if self.rows else 0


# ------------------------------------------------------------------ tokenizer

SHEET = r"(?:'((?:[^']|'')+)'|([^\s!'\"(),;:=<>+\-*/^&%{}\[\]#]+))!"
CELL = r"\$?[A-Za-z]{1,3}\$?\d+"
TOKEN_RE = re.compile(
    r"""(?P<ws>\s+)
    |(?P<str>"(?:[^"]|"")*")
    |(?P<err>\#(?:DIV/0!|N/A|NAME\?|NULL!|NUM!|REF!|VALUE!|SPILL!|CALC!|GETTING_DATA))
    |(?P<ext>\[[^\]]*\][^!]*!)
    |(?P<ref>(?:""" + SHEET + r""")?(?:""" + CELL + r"(?::" + CELL + r""")?|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}|\$?\d+:\$?\d+|\#REF!))
    |(?P<num>(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)
    |(?P<func>[A-Za-z_\u0080-￿][\w.\u0080-￿]*\()
    |(?P<name>[A-Za-z_\\\u0080-￿][\w.\u0080-￿]*(?:\[[^\]]*\])?)
    |(?P<op><>|<=|>=|[-+*/^&=<>%])
    |(?P<punct>[(),;{}:])
    """, re.X)


def tokenize(f):
    if f.startswith("="):
        f = f[1:]
    out, i = [], 0
    while i < len(f):
        m = TOKEN_RE.match(f, i)
        if not m:
            raise SyntaxError(f"cannot read formula at {f[i:i + 15]!r}")
        kind = m.lastgroup
        text = m.group(0)
        if kind in ("ref",) and m.group(0)[-1:] == "(":
            kind = "func"
        if kind == "ref":
            # a bare "TRUE"/"FALSE"-like or function name would not match CELL; but names like "LOG10" followed by ( are funcs
            nxt = f[m.end():m.end() + 1]
            if nxt == "(":
                kind, text = "func", text + "("
                i = m.end() + 1
                out.append((kind, text))
                continue
        if kind != "ws":
            out.append((kind, text))
        i = m.end()
    return out


# ------------------------------------------------------------------ parser -> AST tuples

PREC = {"=": 1, "<>": 1, "<": 1, ">": 1, "<=": 1, ">=": 1, "&": 2, "+": 3, "-": 3, "*": 4, "/": 4, "^": 5}


class Parser:
    def __init__(self, tokens):
        self.t = tokens
        self.i = 0

    def peek(self):
        return self.t[self.i] if self.i < len(self.t) else (None, None)

    def take(self):
        tok = self.peek()
        self.i += 1
        return tok

    def expect(self, text):
        k, t = self.take()
        if t != text:
            raise SyntaxError(f"expected {text!r}, got {t!r}")

    def parse(self):
        if not self.t:
            raise SyntaxError("empty formula")
        node = self.expr(0)
        if self.i != len(self.t):
            raise SyntaxError(f"unexpected {self.peek()[1]!r}")
        return node

    def expr(self, min_prec):
        left = self.unary()
        while True:
            k, t = self.peek()
            if k == "op" and t == "%":
                self.take()
                left = ("pct", left)
                continue
            if k != "op" or t not in PREC or PREC[t] < min_prec:
                break
            self.take()
            left = ("op", t, left, self.expr(PREC[t] + 1))  # all binary operators are left-associative
        return left

    def unary(self):
        """Excel: negation binds tighter than ^ (-2^2 = 4), percent is postfix."""
        k, t = self.peek()
        if k == "op" and t in "+-":
            self.take()
            operand = self.unary()
            return ("neg", operand) if t == "-" else operand
        node = self.atom()
        while self.peek() == ("op", "%"):
            self.take()
            node = ("pct", node)
        return node

    def atom(self):
        k, t = self.take()
        if k is None:
            raise SyntaxError("formula ends too early")
        if k == "num":
            return ("num", float(t) if any(c in t for c in ".eE") else int(t))
        if k == "str":
            return ("str", t[1:-1].replace('""', '"'))
        if k == "err":
            return ("err", t)
        if k == "ref":
            return ("ref", t)
        if k == "ext":
            nk, nt = self.take()
            return ("unsupported", "link to another workbook")
        if k == "name":
            if t.upper() in ("TRUE", "FALSE"):
                return ("bool", t.upper() == "TRUE")
            if "[" in t:
                return ("unsupported", "structured table reference")
            return ("name", t)
        if k == "func":
            name = t[:-1].upper()
            for p in ("_XLFN._XLWS.", "_XLFN.", "_XLWS."):
                if name.startswith(p):
                    name = name[len(p):]
            args = []
            if self.peek()[1] == ")":
                self.take()
                return ("func", name, args)
            while True:
                if self.peek()[1] in (",", ")"):
                    args.append(("blank",))
                else:
                    args.append(self.expr(0))
                k2, t2 = self.take()
                if t2 == ")":
                    break
                if t2 != ",":
                    raise SyntaxError(f"expected , or ) in {name}(), got {t2!r}")
            return ("func", name, args)
        if t == "(":
            node = self.expr(0)
            self.expect(")")
            return node
        if t == "{":
            rows, row = [], []
            while True:
                if self.peek()[1] == "-":
                    self.take()
                    row.append(-self.atom()[1])
                else:
                    a = self.atom()
                    row.append(a[1] if a[0] in ("num", "str", "bool") else XLError(a[1]) if a[0] == "err" else None)
                k2, t2 = self.take()
                if t2 == ",":
                    continue
                rows.append(row)
                row = []
                if t2 == ";":
                    continue
                if t2 == "}":
                    break
                raise SyntaxError("bad array constant")
            return ("array", rows)
        raise SyntaxError(f"unexpected {t!r}")


def parse(formula):
    return Parser(tokenize(formula)).parse()


def parse_ref(text, cur_sheet):
    """'Sheet 1'!$A$1:B3 -> (sheet name or None if missing sheet text, r1, c1, r2, c2, kind)."""
    sheet = cur_sheet
    m = re.match(SHEET, text)
    if m:
        sheet = (m.group(1) or "").replace("''", "'") or m.group(2)
        text = text[m.end():]
    if text == "#REF!":
        return sheet, None
    t = text.replace("$", "")
    a, _, b = t.partition(":")
    b = b or a
    if a.isdigit():
        return sheet, (int(a), 1, int(b), MAX_COL, "rows")
    if a.isalpha():
        return sheet, (1, col_num(a), MAX_ROW, col_num(b), "cols")
    ma, mb = re.match(r"([A-Za-z]+)(\d+)", a), re.match(r"([A-Za-z]+)(\d+)", b)
    r1, c1, r2, c2 = int(ma.group(2)), col_num(ma.group(1)), int(mb.group(2)), col_num(mb.group(1))
    return sheet, (min(r1, r2), min(c1, c2), max(r1, r2), max(c1, c2), "")


# ------------------------------------------------------------------ coercion helpers

def is_num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def to_num(v):
    if isinstance(v, XLError):
        raise v
    if v is None:
        return 0
    if isinstance(v, bool):
        return int(v)
    if is_num(v):
        return v
    if isinstance(v, str):
        s = v.strip().replace(",", "")
        if s.endswith("%"):
            try:
                return float(s[:-1]) / 100
            except ValueError:
                pass
        try:
            return float(s) if any(c in s for c in ".eE") else int(s)
        except ValueError:
            for fmt in ("%Y-%m-%d", "%Y/%m/%d", "%m/%d/%Y"):
                try:
                    return to_serial(dt.datetime.strptime(s, fmt))
                except ValueError:
                    pass
            raise XLError("#VALUE!")
    if isinstance(v, (dt.date, dt.time, dt.timedelta)):
        return to_serial(v)
    raise XLError("#VALUE!")


def to_str(v):
    if isinstance(v, XLError):
        raise v
    if v is None:
        return ""
    if isinstance(v, bool):
        return "TRUE" if v else "FALSE"
    if is_num(v):
        return format_value(v, "General")[0]
    return str(v)


def to_bool(v):
    if isinstance(v, XLError):
        raise v
    if v is None:
        return False
    if isinstance(v, bool):
        return v
    if is_num(v):
        return v != 0
    if isinstance(v, str):
        if v.upper() in ("TRUE", "FALSE"):
            return v.upper() == "TRUE"
    raise XLError("#VALUE!")


def compare(a, b):
    """Excel ordering: numbers < text < logicals; text case-insensitive; blank = 0 or ""."""
    if a is None:
        a = "" if isinstance(b, str) else (False if isinstance(b, bool) else 0)
    if b is None:
        b = "" if isinstance(a, str) else (False if isinstance(a, bool) else 0)

    def rank(v):
        return 2 if isinstance(v, bool) else 1 if isinstance(v, str) else 0
    ra, rb = rank(a), rank(b)
    if ra != rb:
        return -1 if ra < rb else 1
    if isinstance(a, str):
        a, b = a.lower(), b.lower()
    return (a > b) - (a < b)


def numbers(args, model):
    """Numbers from function arguments the way SUM sees them: direct args coerced, ranges skip text/logicals."""
    out = []
    for a in args:
        if isinstance(a, Array):
            for v in a.flat():
                if isinstance(v, XLError):
                    raise v
                if is_num(v):
                    out.append(v)
        else:
            if isinstance(a, XLError):
                raise a
            if a is None:
                continue
            out.append(to_num(a))
    return out


def criterion(crit):
    """SUMIF-style criteria -> predicate."""
    if isinstance(crit, XLError):
        raise crit
    if not isinstance(crit, str):
        return lambda v: v is not None and not isinstance(v, str) and compare(v, crit) == 0 if not isinstance(crit, bool) else v is crit
    m = re.match(r"(<>|<=|>=|=|<|>)?(.*)$", crit, re.S)
    op, rhs = m.group(1) or "=", m.group(2)
    try:
        num = to_num(rhs) if rhs.strip() != "" else None
    except XLError:
        num = None
    if num is not None and not isinstance(num, str):
        def pred(v, op=op, num=num):
            if not is_num(v):
                if op == "<>":
                    return True
                return False
            c = compare(v, num)
            return {"=": c == 0, "<>": c != 0, "<": c < 0, ">": c > 0, "<=": c <= 0, ">=": c >= 0}[op]
        return pred
    if op in ("=", "<>"):
        if rhs == "":
            return (lambda v: v is None or v == "") if op == "=" else (lambda v: not (v is None or v == ""))
        rx = re.compile("^" + re.escape(rhs).replace(r"\*", ".*").replace(r"\?", ".").replace("~.*", r"\*").replace("~.", r"\?") + "$", re.I | re.S)
        if op == "=":
            return lambda v: isinstance(v, str) and bool(rx.match(v))
        return lambda v: not (isinstance(v, str) and rx.match(v))
    return lambda v: isinstance(v, str) and {"<": v.lower() < rhs.lower(), ">": v.lower() > rhs.lower(),
                                             "<=": v.lower() <= rhs.lower(), ">=": v.lower() >= rhs.lower()}[op]


def round_half_up(x, n):
    q = 10 ** n
    return math.floor(abs(x) * q + 0.5 + 1e-9) / q * (1 if x >= 0 else -1)


def date_serial(y, m, d):
    y, m, d = int(y), int(m), int(d)
    if y < 1900:
        y += 1900
    y += (m - 1) // 12
    m = (m - 1) % 12 + 1
    base = dt.date(y, m, 1)
    return float((base - dt.date(1899, 12, 30)).days + d - 1)


def add_months(serial, months, end=False):
    d = from_serial(serial)
    y, m = d.year + (d.month - 1 + int(months)) // 12, (d.month - 1 + int(months)) % 12 + 1
    import calendar
    last = calendar.monthrange(y, m)[1]
    day = last if end else min(d.day, last)
    return float((dt.date(y, m, day) - dt.date(1899, 12, 30)).days)


# ------------------------------------------------------------------ the model

class Model:
    def __init__(self, src, values_wb=None):
        import openpyxl
        if isinstance(src, str):
            self.path = src
            self.wb = openpyxl.load_workbook(src)
            try:
                values_wb = openpyxl.load_workbook(src, data_only=True)
            except Exception:
                values_wb = None
        else:
            self.path = None
            self.wb = src
        self.cached = values_wb
        self.sheets = {ws.title.lower(): ws for ws in self.wb.worksheets}
        self.dims = {ws.title.lower(): (ws.max_row, ws.max_column) for ws in self.wb.worksheets}  # O(cells) in openpyxl: cache
        self.titles = {ws.title.lower(): ws.title for ws in self.wb.worksheets}
        self.values = {}      # (sheet, r, c) -> computed value
        self.status = {}      # (sheet, r, c) -> "ok" | "error" | "unsupported: X" | "circular"
        self.formulas = {}    # (sheet, r, c) -> formula text
        self.asts = {}
        self.stack = []
        self.on_stack = set()
        self.volatile = set()
        self.names = {}
        try:
            for name, dn in self.wb.defined_names.items():
                self.names[name.upper()] = dn.attr_text
        except Exception:
            try:
                for dn in self.wb.defined_names.definedName:
                    self.names[dn.name.upper()] = dn.attr_text
            except Exception:
                pass
        for ws in self.wb.worksheets:
            for row in ws.iter_rows():
                for c in row:
                    f = self.formula_text(c)
                    if f is not None:
                        self.formulas[(ws.title, c.row, c.column)] = f

    @staticmethod
    def formula_text(cell):
        v = cell.value
        if cell.data_type == "f":
            if isinstance(v, str):
                return v
            text = getattr(v, "text", None)  # ArrayFormula / DataTableFormula
            return text if isinstance(text, str) else None
        return None

    def sheet_name(self, name):
        t = self.titles.get(name.lower())
        if t is None:
            raise XLError("#REF!")
        return t

    def bounds(self, sheet):
        return self.dims[sheet.lower()]

    def ast(self, key):
        if key not in self.asts:
            self.asts[key] = parse(self.formulas[key])
        return self.asts[key]

    # -------------------------------------------------- cell values

    def cell_value(self, sheet, r, c):
        key = (sheet, r, c)
        if key in self.formulas:
            if key not in self.values:
                self.eval_cell(key)
            st = self.status[key]
            if st.startswith("unsupported") or st.startswith("depends"):
                raise Unsupported(f"depends on {sheet}!{addr(r, c)} ({st})")
            if st == "circular":
                raise Circular(f"{sheet}!{addr(r, c)}")
            return self.values[key]
        ws = self.sheets[sheet.lower()]
        cell = ws._cells.get((r, c))
        if cell is None:
            return None
        v = cell.value
        if cell.data_type == "e":
            return XLError(v if v in ERRORS else "#VALUE!")
        if isinstance(v, (dt.datetime, dt.date, dt.time, dt.timedelta)):
            return to_serial(v)
        if isinstance(v, str) and cell.data_type == "s" and v.startswith("="):
            return v  # formula stored as text: a string to Excel too
        if hasattr(v, "__str__") and not isinstance(v, (str, int, float, bool)) and v is not None:
            return str(v)  # rich text
        return v

    def eval_cell(self, key):
        if key in self.on_stack:
            raise Circular(f"{key[0]}!{addr(key[1], key[2])}")
        self.on_stack.add(key)
        self.stack.append(key)
        try:
            node = self.ast(key)
            v = self.eval(node, key[0], key)
            if isinstance(v, Ref):
                v = self.ref_value(v, key)
            if isinstance(v, Array):
                v = v.rows[0][0] if v.rows and v.rows[0] else None
            if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
                v = XLError("#NUM!")
            self.values[key] = v
            self.status[key] = "error" if isinstance(v, XLError) else "ok"
        except XLError as e:
            self.values[key] = e
            self.status[key] = "error"
        except Unsupported as e:
            self.values[key] = None
            msg = str(e)
            self.status[key] = msg if msg.startswith("depends") else f"unsupported: {msg}"
        except Circular:
            self.values[key] = 0
            self.status[key] = "circular"
        except SyntaxError as e:
            self.values[key] = XLError("#NAME?")
            self.status[key] = f"syntax: {e}"
        except RecursionError:
            self.values[key] = None
            self.status[key] = "unsupported: dependency chain too deep"
        except (ZeroDivisionError,):
            self.values[key] = XLError("#DIV/0!")
            self.status[key] = "error"
        except (OverflowError, ValueError, TypeError) as e:
            self.values[key] = XLError("#NUM!" if isinstance(e, OverflowError) else "#VALUE!")
            self.status[key] = "error"
        finally:
            self.on_stack.discard(key)
            self.stack.pop()
        return self.values[key]

    def evaluate_all(self, order=None):
        sys.setrecursionlimit(max(sys.getrecursionlimit(), 20000))
        for key in order or self.formulas:
            if key not in self.values:
                self.eval_cell(key)
        return self.values

    # -------------------------------------------------- references

    def resolve(self, text, sheet):
        sh, rect = parse_ref(text, sheet)
        if rect is None:
            raise XLError("#REF!")
        sh = self.sheet_name(sh)
        r1, c1, r2, c2, kind = rect
        if r2 > MAX_ROW or c2 > MAX_COL:
            raise XLError("#REF!")
        return Ref(sh, r1, c1, r2, c2, kind)

    def ref_value(self, ref, at=None):
        if ref.single:
            return self.cell_value(ref.sheet, ref.r1, ref.c1)
        # implicit intersection for a range used where one value is expected
        if at and at[0] == ref.sheet:
            if ref.c1 == ref.c2 and ref.r1 <= at[1] <= ref.r2:
                return self.cell_value(ref.sheet, at[1], ref.c1)
            if ref.r1 == ref.r2 and ref.c1 <= at[2] <= ref.c2:
                return self.cell_value(ref.sheet, ref.r1, at[2])
        return self.ref_array(ref)

    def ref_array(self, ref):
        mr, mc = self.bounds(ref.sheet)
        r2, c2 = min(ref.r2, max(mr, ref.r1)), min(ref.c2, max(mc, ref.c1))
        if ref.whole:
            r2 = min(ref.r2, mr)
            c2 = min(ref.c2, mc)
        rows = []
        for r in range(ref.r1, r2 + 1):
            rows.append([self.cell_value(ref.sheet, r, c) for c in range(ref.c1, c2 + 1)])
        if not rows:
            rows = [[None]]
        return Array(rows)

    # -------------------------------------------------- evaluation

    def eval(self, node, sheet, at):
        kind = node[0]
        if kind in ("num", "str", "bool"):
            return node[1]
        if kind == "blank":
            return None
        if kind == "err":
            raise XLError(node[1])
        if kind == "array":
            return Array(node[1])
        if kind == "ref":
            return self.resolve(node[1], sheet)
        if kind == "unsupported":
            raise Unsupported(node[1])
        if kind == "name":
            target = self.names.get(node[1].upper())
            if target is None:
                raise XLError("#NAME?")
            t = target.lstrip("=")
            try:
                return self.resolve(t, sheet)
            except XLError:
                try:
                    return self.value(self.eval(parse(t), sheet, at), at)
                except SyntaxError:
                    raise Unsupported(f"defined name {node[1]}")
        if kind == "neg":
            return self.unop(lambda x: -to_num(x), self.eval(node[1], sheet, at), at)
        if kind == "pct":
            return self.unop(lambda x: to_num(x) / 100, self.eval(node[1], sheet, at), at)
        if kind == "op":
            return self.binop(node[1], self.eval(node[2], sheet, at), self.eval(node[3], sheet, at), at)
        if kind == "func":
            return self.call(node[1], node[2], sheet, at)
        raise Unsupported(kind)

    def value(self, v, at):
        """Ref -> scalar (or Array for multi-cell)."""
        if isinstance(v, Ref):
            return self.ref_value(v, at)
        return v

    def arr(self, v):
        if isinstance(v, Ref):
            return self.ref_array(v)
        if isinstance(v, Array):
            return v
        return Array([[v]])

    def unop(self, fn, v, at):
        v = self.value(v, at)
        if isinstance(v, Array):
            return Array([[self.safe(fn, x) for x in row] for row in v.rows])
        return fn(v)

    @staticmethod
    def safe(fn, *a):
        try:
            return fn(*a)
        except XLError as e:
            return e
        except ZeroDivisionError:
            return XLError("#DIV/0!")

    def binop(self, op, a, b, at):
        a, b = self.value(a, at), self.value(b, at)
        if isinstance(a, Array) or isinstance(b, Array):
            A, B = self.arr(a), self.arr(b)
            (ra, ca), (rb, cb) = A.shape, B.shape
            R, C = max(ra, rb), max(ca, cb)

            def pick(X, r, c):
                rr, cc = X.shape
                return X.rows[r if rr > 1 else 0][c if cc > 1 else 0] if (r < rr or rr == 1) and (c < cc or cc == 1) else XLError("#N/A")
            return Array([[self.safe(self.scalar_op, op, pick(A, r, c), pick(B, r, c)) for c in range(C)] for r in range(R)])
        return self.scalar_op(op, a, b)

    @staticmethod
    def scalar_op(op, a, b):
        if isinstance(a, XLError):
            raise a
        if isinstance(b, XLError):
            raise b
        if op == "&":
            return to_str(a) + to_str(b)
        if op in ("=", "<>", "<", ">", "<=", ">="):
            c = compare(a, b)
            return {"=": c == 0, "<>": c != 0, "<": c < 0, ">": c > 0, "<=": c <= 0, ">=": c >= 0}[op]
        x, y = to_num(a), to_num(b)
        if op == "+":
            return x + y
        if op == "-":
            return x - y
        if op == "*":
            return x * y
        if op == "/":
            if y == 0:
                raise XLError("#DIV/0!")
            return x / y
        if op == "^":
            if x == 0 and y < 0:
                raise XLError("#DIV/0!")
            r = x ** y
            if isinstance(r, complex):
                raise XLError("#NUM!")
            return r
        raise Unsupported(op)

    # -------------------------------------------------- functions

    def call(self, name, args, sheet, at):
        lazy = LAZY.get(name)
        if lazy:
            return lazy(self, args, sheet, at)
        fn = FUNCS.get(name)
        if fn is None:
            raise Unsupported(name)
        if name in ("TODAY", "NOW", "RAND", "RANDBETWEEN"):
            self.volatile.add(at)
        vals = [self.eval(a, sheet, at) for a in args]
        return fn(self, vals, at)


# ------------------------------------------------------------------ function library

def _scalar(m, v, at):
    v = m.value(v, at)
    if isinstance(v, Array):
        v = v.rows[0][0]
    if isinstance(v, XLError):
        raise v
    return v


def _num(m, v, at):
    return to_num(_scalar(m, v, at))


def _flat(m, v):
    return m.arr(v).flat()


def f_if(m, args, sheet, at):
    if not args or len(args) > 3:
        raise XLError("#VALUE!")
    cond = m.eval(args[0], sheet, at)
    cv = m.value(cond, at)
    if isinstance(cv, Array):
        rest = [m.value(m.eval(a, sheet, at), at) for a in args[1:]]

        def one(c, i, j):
            if isinstance(c, XLError):
                return c
            pick = rest[0] if to_bool(c) else (rest[1] if len(rest) > 1 else False)
            if isinstance(pick, Array):
                return pick.rows[min(i, len(pick.rows) - 1)][min(j, len(pick.rows[0]) - 1)]
            return pick
        return Array([[m.safe(one, c, i, j) for j, c in enumerate(row)] for i, row in enumerate(cv.rows)])
    if to_bool(_scalar(m, cond, at)):
        return m.eval(args[1], sheet, at) if len(args) > 1 else True
    return m.eval(args[2], sheet, at) if len(args) > 2 else False


def f_iferror(m, args, sheet, at, na_only=False):
    try:
        v = m.value(m.eval(args[0], sheet, at), at)
        if isinstance(v, XLError) and (not na_only or v.code == "#N/A"):
            return m.eval(args[1], sheet, at)
        if isinstance(v, Array):
            alt = None
            rows = []
            for row in v.rows:
                out = []
                for x in row:
                    if isinstance(x, XLError) and (not na_only or x.code == "#N/A"):
                        if alt is None:
                            alt = _scalar(m, m.eval(args[1], sheet, at), at)
                        out.append(alt)
                    else:
                        out.append(x)
                rows.append(out)
            return Array(rows)
        return v
    except XLError as e:
        if na_only and e.code != "#N/A":
            raise
        return m.eval(args[1], sheet, at)
    except ZeroDivisionError:
        return m.eval(args[1], sheet, at)


def f_ifs(m, args, sheet, at):
    for i in range(0, len(args) - 1, 2):
        if to_bool(_scalar(m, m.eval(args[i], sheet, at), at)):
            return m.eval(args[i + 1], sheet, at)
    raise XLError("#N/A")


def f_switch(m, args, sheet, at):
    v = _scalar(m, m.eval(args[0], sheet, at), at)
    rest = args[1:]
    for i in range(0, len(rest) - 1, 2):
        if compare(v, _scalar(m, m.eval(rest[i], sheet, at), at)) == 0:
            return m.eval(rest[i + 1], sheet, at)
    if len(rest) % 2:
        return m.eval(rest[-1], sheet, at)
    raise XLError("#N/A")


def f_choose(m, args, sheet, at):
    i = int(_num(m, m.eval(args[0], sheet, at), at))
    if not 1 <= i < len(args):
        raise XLError("#VALUE!")
    return m.eval(args[i], sheet, at)


def f_and_or(op):
    def f(m, vals, at):
        bools = []
        for v in vals:
            v = m.value(v, at)
            if isinstance(v, Array):
                for x in v.flat():
                    if isinstance(x, XLError):
                        raise x
                    if isinstance(x, bool) or is_num(x):
                        bools.append(to_bool(x))
            else:
                if v is not None:
                    bools.append(to_bool(v))
        if not bools:
            raise XLError("#VALUE!")
        return {"AND": all(bools), "OR": any(bools), "XOR": sum(bools) % 2 == 1}[op]
    return f


def agg(fn, empty_error=None):
    def f(m, vals, at):
        xs = numbers([m.arr(v) if isinstance(v, Ref) else v for v in vals], m)
        if not xs and empty_error:
            raise XLError(empty_error)
        return fn(xs)
    return f


def f_count(m, vals, at):
    n = 0
    for v in vals:
        if isinstance(v, (Ref, Array)):
            n += sum(1 for x in m.arr(v).flat() if is_num(x))
        else:
            v = m.value(v, at)
            try:
                if v is not None and not isinstance(v, XLError):
                    to_num(v)
                    n += 1
            except XLError:
                pass
    return n


def f_counta(m, vals, at):
    n = 0
    for v in vals:
        if isinstance(v, (Ref, Array)):
            n += sum(1 for x in m.arr(v).flat() if x is not None)
        elif v is not None:
            n += 1
    return n


def f_countblank(m, vals, at):
    return sum(1 for x in m.arr(vals[0]).flat() if x is None or x == "")


def pairs(m, vals, at, start):
    crit = []
    for i in range(start, len(vals) - 1, 2):
        crit.append((m.arr(vals[i]).flat(), criterion(_scalar(m, vals[i + 1], at))))
    return crit


def matches(crit, i):
    return all(pred(rng[i]) if i < len(rng) else False for rng, pred in crit)


def f_sumif(m, vals, at, mode="sum"):
    rng = m.arr(vals[0]).flat()
    pred = criterion(_scalar(m, vals[1], at))
    tgt = m.arr(vals[2]).flat() if len(vals) > 2 else rng
    xs = [tgt[i] for i, v in enumerate(rng) if pred(v) and i < len(tgt) and is_num(tgt[i])]
    return _finish(xs, mode)


def _finish(xs, mode):
    if mode == "sum":
        return sum(xs)
    if mode == "avg":
        if not xs:
            raise XLError("#DIV/0!")
        return sum(xs) / len(xs)
    if mode == "max":
        return max(xs) if xs else 0
    if mode == "min":
        return min(xs) if xs else 0
    return len(xs)


def f_ifs_family(mode):
    def f(m, vals, at):
        if mode == "count":
            crit = pairs(m, vals, at, 0)
            n = len(crit[0][0]) if crit else 0
            return sum(1 for i in range(n) if matches(crit, i))
        tgt = m.arr(vals[0]).flat()
        crit = pairs(m, vals, at, 1)
        xs = [tgt[i] for i in range(len(tgt)) if matches(crit, i) and is_num(tgt[i])]
        return _finish(xs, mode)
    return f


def f_countif(m, vals, at):
    pred = criterion(_scalar(m, vals[1], at))
    return sum(1 for v in m.arr(vals[0]).flat() if pred(v))


def f_sumproduct(m, vals, at):
    arrs = [m.arr(m.value(v, at) if not isinstance(v, Ref) else v) for v in vals]
    shape = arrs[0].shape
    if any(a.shape != shape for a in arrs):
        raise XLError("#VALUE!")
    total = 0
    flats = [a.flat() for a in arrs]
    for i in range(len(flats[0])):
        p = 1
        for fl in flats:
            x = fl[i]
            if isinstance(x, XLError):
                raise x
            p *= x if is_num(x) else 0   # text, blanks and TRUE/FALSE count as 0 (use -- or *1 to convert)
        total += p
    return total


def f_round(kind):
    def f(m, vals, at):
        x = _num(m, vals[0], at)
        n = int(_num(m, vals[1], at)) if len(vals) > 1 else 0
        q = 10 ** n
        if kind == "round":
            return round_half_up(x, n)
        if kind == "up":
            return math.ceil(abs(x) * q - 1e-9) / q * (1 if x >= 0 else -1)
        return math.floor(abs(x) * q + 1e-9) / q * (1 if x >= 0 else -1)
    return f


def lookup_pos(val, seq, mode):
    """MATCH semantics: mode 0 exact (wildcards for text), 1 largest <= val (sorted asc), -1 smallest >= val."""
    if mode == 0:
        if isinstance(val, str) and any(c in val for c in "*?"):
            pred = criterion("=" + val)
            for i, v in enumerate(seq):
                if pred(v):
                    return i
        else:
            for i, v in enumerate(seq):
                if v is not None and type(v) is not bool and type(val) is not bool and (is_num(v) == is_num(val)) and compare(v, val) == 0:
                    return i
                if isinstance(v, bool) and isinstance(val, bool) and v == val:
                    return i
        raise XLError("#N/A")
    best = None
    for i, v in enumerate(seq):
        if v is None or (is_num(v) != is_num(val)):
            continue
        c = compare(v, val)
        if mode == 1:
            if c <= 0:
                best = i
            else:
                break
        else:
            if c >= 0:
                best = i
            else:
                break
    if best is None:
        raise XLError("#N/A")
    return best


def f_match(m, vals, at):
    val = _scalar(m, vals[0], at)
    seq = m.arr(vals[1]).flat()
    mode = int(_num(m, vals[2], at)) if len(vals) > 2 and vals[2] is not None else 1
    return lookup_pos(val, seq, 0 if mode == 0 else (1 if mode > 0 else -1)) + 1


def f_index(m, vals, at):
    a = m.arr(vals[0])
    rows, cols = a.shape
    r = int(_num(m, vals[1], at)) if len(vals) > 1 and vals[1] is not None else 0
    c = int(_num(m, vals[2], at)) if len(vals) > 2 and vals[2] is not None else 0
    if rows == 1 and len(vals) == 2:
        r, c = 1, r
    if r < 0 or c < 0 or r > rows or c > cols:
        raise XLError("#REF!")
    if r == 0 and c == 0:
        return a
    if r == 0:
        return Array([[row[c - 1]] for row in a.rows])
    if c == 0:
        if cols == 1:
            return a.rows[r - 1][0]
        return Array([a.rows[r - 1]])
    v = a.rows[r - 1][c - 1]
    if isinstance(vals[0], Ref):
        return Ref(vals[0].sheet, vals[0].r1 + r - 1, vals[0].c1 + c - 1, vals[0].r1 + r - 1, vals[0].c1 + c - 1)
    return v


def f_vlookup(horizontal=False):
    def f(m, vals, at):
        val = _scalar(m, vals[0], at)
        a = m.arr(vals[1])
        idx = int(_num(m, vals[2], at))
        approx = to_bool(_scalar(m, vals[3], at)) if len(vals) > 3 and vals[3] is not None else True
        rows = a.rows if not horizontal else [list(x) for x in zip(*a.rows)]
        if idx < 1 or idx > len(rows[0]):
            raise XLError("#REF!")
        pos = lookup_pos(val, [r[0] for r in rows], 1 if approx else 0)
        return rows[pos][idx - 1]
    return f


def f_xlookup(m, vals, at):
    val = _scalar(m, vals[0], at)
    seq = m.arr(vals[1]).flat()
    ret = m.arr(vals[2])
    mode = int(_num(m, vals[4], at)) if len(vals) > 4 and vals[4] is not None else 0
    if mode not in (0, -1, 1):
        raise Unsupported("XLOOKUP match mode")
    try:
        if mode == 0:
            pos = lookup_pos(val, seq, 0)
        else:  # next smaller / larger without sort requirement
            cands = [(i, v) for i, v in enumerate(seq) if v is not None and is_num(v) == is_num(val)]
            exact = [i for i, v in cands if compare(v, val) == 0]
            if exact:
                pos = exact[0]
            else:
                side = [(v, i) for i, v in cands if (compare(v, val) < 0) == (mode == -1)]
                if not side:
                    raise XLError("#N/A")
                pos = (max(side) if mode == -1 else min(side))[1]
    except XLError:
        if len(vals) > 3 and vals[3] is not None:
            return m.value(vals[3], at)
        raise
    rows, cols = ret.shape
    if rows == len(seq) and cols >= 1:
        return ret.rows[pos][0] if cols == 1 else Array([ret.rows[pos]])
    if cols == len(seq):
        return ret.rows[0][pos] if rows == 1 else Array([[r[pos]] for r in ret.rows])
    raise XLError("#VALUE!")


def f_text(m, vals, at):
    v = _scalar(m, vals[0], at)
    fmt = to_str(_scalar(m, vals[1], at))
    if isinstance(v, str):
        try:
            v = to_num(v)
        except XLError:
            return v
    return format_value(v, fmt)[0]


def f_textjoin(m, vals, at):
    delim = to_str(_scalar(m, vals[0], at))
    skip = to_bool(_scalar(m, vals[1], at))
    parts = []
    for v in vals[2:]:
        for x in (m.arr(v).flat() if isinstance(v, (Ref, Array)) else [v]):
            if isinstance(x, XLError):
                raise x
            if skip and (x is None or x == ""):
                continue
            parts.append(to_str(x))
    return delim.join(parts)


def f_concat(m, vals, at):
    out = []
    for v in vals:
        for x in (m.arr(v).flat() if isinstance(v, (Ref, Array)) else [v]):
            out.append(to_str(x))
    return "".join(out)


def f_npv(m, vals, at):
    rate = _num(m, vals[0], at)
    xs = numbers([m.arr(v) if isinstance(v, (Ref, Array)) else m.value(v, at) for v in vals[1:]], m)
    return sum(x / (1 + rate) ** (i + 1) for i, x in enumerate(xs))


def f_irr(m, vals, at):
    xs = numbers([m.arr(vals[0])], m)
    r = _num(m, vals[1], at) if len(vals) > 1 and vals[1] is not None else 0.1
    for _ in range(100):
        npv = sum(x / (1 + r) ** i for i, x in enumerate(xs))
        d = sum(-i * x / (1 + r) ** (i + 1) for i, x in enumerate(xs))
        if d == 0:
            break
        nr = r - npv / d
        if abs(nr - r) < 1e-10:
            return nr
        r = nr
    raise XLError("#NUM!")


def _annuity(m, vals, at, what):
    g = lambda i, d=0: _num(m, vals[i], at) if len(vals) > i and vals[i] is not None else d  # noqa: E731
    rate = g(0)
    if what == "pmt":
        n, pv, fv, typ = g(1), g(2), g(3), g(4)
        if rate == 0:
            return -(pv + fv) / n
        return -(rate * (fv + pv * (1 + rate) ** n)) / ((1 + rate * typ) * ((1 + rate) ** n - 1))
    if what == "pv":
        n, pmt, fv, typ = g(1), g(2), g(3), g(4)
        if rate == 0:
            return -(fv + pmt * n)
        return -(fv + pmt * (1 + rate * typ) * ((1 + rate) ** n - 1) / rate) / (1 + rate) ** n
    n, pmt, pv, typ = g(1), g(2), g(3), g(4)
    if rate == 0:
        return -(pv + pmt * n)
    return -(pv * (1 + rate) ** n + pmt * (1 + rate * typ) * ((1 + rate) ** n - 1) / rate)


def s(fn):
    """Wrap a scalar function of numbers."""
    def f(m, vals, at):
        return fn(*[_num(m, v, at) for v in vals])
    return f


def t(fn):
    def f(m, vals, at):
        return fn(*[_scalar(m, v, at) for v in vals])
    return f


def _find(case):
    def f(m, vals, at):
        needle = to_str(_scalar(m, vals[0], at))
        hay = to_str(_scalar(m, vals[1], at))
        start = int(_num(m, vals[2], at)) if len(vals) > 2 else 1
        if case:
            i = hay.find(needle, start - 1)
        else:
            rx = re.compile(re.escape(needle).replace(r"\*", ".*").replace(r"\?", "."), re.I)
            mm = rx.search(hay, start - 1)
            i = mm.start() if mm else -1
        if i < 0:
            raise XLError("#VALUE!")
        return i + 1
    return f


def _rank(m, vals, at):
    x = _num(m, vals[0], at)
    xs = numbers([m.arr(vals[1])], m)
    desc = not (len(vals) > 2 and _num(m, vals[2], at))
    if x not in xs:
        raise XLError("#N/A")
    return 1 + sum(1 for y in xs if (y > x if desc else y < x))


def _nth(largest):
    def f(m, vals, at):
        xs = sorted(numbers([m.arr(vals[0])], m), reverse=largest)
        k = int(_num(m, vals[1], at))
        if not 1 <= k <= len(xs):
            raise XLError("#NUM!")
        return xs[k - 1]
    return f


def _stat(fn, n_min=2):
    def f(m, vals, at):
        xs = numbers([m.arr(v) if isinstance(v, (Ref, Array)) else m.value(v, at) for v in vals], m)
        if len(xs) < n_min:
            raise XLError("#DIV/0!")
        return fn(xs)
    return f


def _sqrt(x):
    if x < 0:
        raise XLError("#NUM!")
    return math.sqrt(x)


def _log(x, b=10):
    if x <= 0 or b <= 0 or b == 1:
        raise XLError("#NUM!")
    return math.log(x, b)


def _mod(a, b):
    if b == 0:
        raise XLError("#DIV/0!")
    return a - b * math.floor(a / b)


def _ceiling(x, sig=1):
    return 0 if sig == 0 else math.ceil(x / sig - 1e-12) * sig


def _floor(x, sig=1):
    if sig == 0:
        raise XLError("#DIV/0!")
    return math.floor(x / sig + 1e-12) * sig


def _weekday(serial, typ=1):
    d = from_serial(serial).weekday()  # Monday 0
    typ = int(typ)
    if typ == 1:
        return (d + 1) % 7 + 1
    if typ == 2:
        return d + 1
    if typ == 3:
        return d
    raise Unsupported("WEEKDAY type")


def _today(now=False):
    def f(m, vals, at):
        x = to_serial(dt.datetime.now())
        return x if now else float(int(x))
    return f


def _rows_cols(rows):
    def f(m, vals, at):
        v = vals[0]
        if isinstance(v, Ref):
            return (v.r2 - v.r1 + 1) if rows else (v.c2 - v.c1 + 1)
        a = m.arr(v)
        return a.shape[0] if rows else a.shape[1]
    return f


def _row_col(rows):
    def f(m, vals, at):
        if not vals:
            return at[1] if rows else at[2]
        v = vals[0]
        if isinstance(v, Ref):
            return v.r1 if rows else v.c1
        raise XLError("#VALUE!")
    return f


def _value(x):
    if is_num(x):
        return x
    return to_num(x)


FUNCS = {
    "SUM": agg(sum),
    "PRODUCT": agg(lambda xs: math.prod(xs) if xs else 0),
    "AVERAGE": agg(lambda xs: sum(xs) / len(xs), "#DIV/0!"),
    "MIN": agg(lambda xs: min(xs) if xs else 0),
    "MAX": agg(lambda xs: max(xs) if xs else 0),
    "MEDIAN": agg(lambda xs: statistics.median(xs), "#NUM!"),
    "COUNT": f_count, "COUNTA": f_counta, "COUNTBLANK": f_countblank,
    "SUMIF": f_sumif, "AVERAGEIF": lambda m, v, at: f_sumif(m, v, at, "avg"), "COUNTIF": f_countif,
    "SUMIFS": f_ifs_family("sum"), "AVERAGEIFS": f_ifs_family("avg"), "COUNTIFS": f_ifs_family("count"),
    "MAXIFS": f_ifs_family("max"), "MINIFS": f_ifs_family("min"),
    "SUMPRODUCT": f_sumproduct,
    "LARGE": _nth(True), "SMALL": _nth(False), "RANK": _rank, "RANK.EQ": _rank,
    "STDEV": _stat(statistics.stdev), "STDEV.S": _stat(statistics.stdev), "STDEV.P": _stat(statistics.pstdev, 1),
    "VAR": _stat(statistics.variance), "VAR.S": _stat(statistics.variance), "VAR.P": _stat(statistics.pvariance, 1),
    "ROUND": f_round("round"), "ROUNDUP": f_round("up"), "ROUNDDOWN": f_round("down"),
    "INT": s(lambda x: math.floor(x)), "TRUNC": s(lambda x, n=0: math.trunc(x * 10 ** n) / 10 ** n),
    "ABS": s(abs), "MOD": s(_mod), "POWER": s(lambda a, b: a ** b), "SQRT": s(_sqrt), "EXP": s(math.exp),
    "LN": s(lambda x: _log(x, math.e)), "LOG": s(_log), "LOG10": s(_log),
    "SIGN": s(lambda x: (x > 0) - (x < 0)), "CEILING": s(_ceiling), "CEILING.MATH": s(_ceiling), "FLOOR": s(_floor),
    "FLOOR.MATH": s(_floor), "PI": s(lambda: math.pi),
    "AND": f_and_or("AND"), "OR": f_and_or("OR"), "XOR": f_and_or("XOR"),
    "NOT": lambda m, v, at: not to_bool(_scalar(m, v[0], at)),
    "TRUE": lambda m, v, at: True, "FALSE": lambda m, v, at: False,
    "ISBLANK": lambda m, v, at: m.value(v[0], at) is None,
    "ISNUMBER": lambda m, v, at: is_num(m.value(v[0], at)),
    "ISTEXT": lambda m, v, at: isinstance(m.value(v[0], at), str),
    "ISLOGICAL": lambda m, v, at: isinstance(m.value(v[0], at), bool),
    "NA": lambda m, v, at: XLError("#N/A"),
    "MATCH": f_match, "INDEX": f_index, "VLOOKUP": f_vlookup(), "HLOOKUP": f_vlookup(True), "XLOOKUP": f_xlookup,
    "ROWS": _rows_cols(True), "COLUMNS": _rows_cols(False), "ROW": _row_col(True), "COLUMN": _row_col(False),
    "CONCATENATE": f_concat, "CONCAT": f_concat, "TEXTJOIN": f_textjoin,
    "LEFT": t(lambda x, n=1: to_str(x)[:int(to_num(n))]),
    "RIGHT": t(lambda x, n=1: to_str(x)[-int(to_num(n)):] if int(to_num(n)) else ""),
    "MID": t(lambda x, a, n: to_str(x)[int(to_num(a)) - 1:int(to_num(a)) - 1 + int(to_num(n))]),
    "LEN": t(lambda x: len(to_str(x))), "UPPER": t(lambda x: to_str(x).upper()), "LOWER": t(lambda x: to_str(x).lower()),
    "PROPER": t(lambda x: to_str(x).title()), "TRIM": t(lambda x: " ".join(to_str(x).split())),
    "SUBSTITUTE": t(lambda x, a, b, n=None: to_str(x).replace(to_str(a), to_str(b)) if n is None else
                    _sub_nth(to_str(x), to_str(a), to_str(b), int(to_num(n)))),
    "REPT": t(lambda x, n: to_str(x) * int(to_num(n))),
    "FIND": _find(True), "SEARCH": _find(False),
    "TEXT": f_text, "VALUE": t(_value), "N": t(lambda x: x if is_num(x) else (int(x) if isinstance(x, bool) else 0)),
    "EXACT": t(lambda a, b: to_str(a) == to_str(b)),
    "DATE": s(date_serial), "YEAR": s(lambda x: from_serial(x).year), "MONTH": s(lambda x: from_serial(x).month),
    "DAY": s(lambda x: from_serial(x).day), "EDATE": s(lambda d, n: add_months(d, n)),
    "EOMONTH": s(lambda d, n: add_months(d, n, True)), "DAYS": s(lambda a, b: math.floor(a) - math.floor(b)),
    "WEEKDAY": s(_weekday), "TODAY": _today(), "NOW": _today(True),
    "NPV": f_npv, "IRR": f_irr,
    "PMT": lambda m, v, at: _annuity(m, v, at, "pmt"), "PV": lambda m, v, at: _annuity(m, v, at, "pv"),
    "FV": lambda m, v, at: _annuity(m, v, at, "fv"),
}


def _sub_nth(x, a, b, n):
    idx = -1
    for _ in range(n):
        idx = x.find(a, idx + 1)
        if idx < 0:
            return x
    return x[:idx] + b + x[idx + len(a):]


def _is_err(kind):
    def f(m, args, sheet, at):
        try:
            v = m.value(m.eval(args[0], sheet, at), at)
            if isinstance(v, Array):
                v = v.rows[0][0]
        except XLError as e:
            v = e
        if kind == "ISNA":
            return isinstance(v, XLError) and v.code == "#N/A"
        if kind == "ISERR":
            return isinstance(v, XLError) and v.code != "#N/A"
        return isinstance(v, XLError)
    return f


LAZY = {
    "IF": f_if, "IFERROR": f_iferror, "IFNA": lambda m, a, s_, at: f_iferror(m, a, s_, at, True),
    "IFS": f_ifs, "SWITCH": f_switch, "CHOOSE": f_choose,
    "ISERROR": _is_err("ISERROR"), "ISERR": _is_err("ISERR"), "ISNA": _is_err("ISNA"),
}

SUPPORTED = set(FUNCS) | set(LAZY)

# post-2007 functions Excel stores with a prefix; written bare by openpyxl they show #NAME? in Excel
NEEDS_PREFIX = {"CONCAT", "TEXTJOIN", "IFS", "SWITCH", "MAXIFS", "MINIFS", "XLOOKUP", "XMATCH", "IFNA", "XOR",
                "STDEV.S", "STDEV.P", "VAR.S", "VAR.P", "RANK.EQ", "CEILING.MATH", "FLOOR.MATH", "DAYS", "FILTER",
                "SORT", "SORTBY", "UNIQUE", "SEQUENCE", "LET", "LAMBDA", "RANDARRAY", "TEXTBEFORE", "TEXTAFTER",
                "TEXTSPLIT", "VSTACK", "HSTACK", "TOCOL", "TOROW", "CHOOSECOLS", "CHOOSEROWS", "TAKE", "DROP",
                "IMAGE", "NUMBERVALUE", "PERCENTILE.INC", "QUARTILE.INC", "MODE.SNGL", "AGGREGATE", "FORECAST.LINEAR"}
DYNAMIC_ARRAY = {"FILTER", "SORT", "SORTBY", "UNIQUE", "SEQUENCE", "RANDARRAY", "TEXTSPLIT", "VSTACK", "HSTACK",
                 "TOCOL", "TOROW", "CHOOSECOLS", "CHOOSEROWS", "TAKE", "DROP"}


def iter_nodes(node):
    yield node
    if node[0] == "func":
        for a in node[2]:
            yield from iter_nodes(a)
    elif node[0] == "op":
        yield from iter_nodes(node[2])
        yield from iter_nodes(node[3])
    elif node[0] in ("neg", "pct"):
        yield from iter_nodes(node[1])
