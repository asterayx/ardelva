"""Check an .xlsx without Excel or LibreOffice: static formula lint + evaluation with formula.py.

    python scripts/check_formulas.py output/model.xlsx            # report; exit code 1 when there are errors
    python scripts/check_formulas.py output/model.xlsx --write    # also store computed values in the file
    python scripts/check_formulas.py in.xlsx --write -o out.xlsx  # ... into a copy
    python scripts/check_formulas.py output/model.xlsx --json     # machine-readable report
    options: --max 12 (locations listed per finding)  --sheet NAME (only report this sheet)

Errors (E):   formula syntax errors; references to sheets that don't exist; #REF! inside formulas;
              post-2007 functions written without their _xlfn. prefix (#NAME? in Excel); unknown defined
              names; circular references; cells whose computed value is an error (#DIV/0!, #N/A,
              #VALUE!, ...: the cell that causes it is listed separately from the cells that inherit it);
              error literals typed into cells; formulas stored as text.
Warnings (W): dynamic-array functions (FILTER, SORT, UNIQUE, ...: openpyxl files can't spill); a formula
              that differs from its neighbours in a row/column of copies; hard-coded numbers in the
              middle of a row/column of formulas; formulas pointing at empty cells; numbers stored as
              text; links to other workbooks; cached values that differ from the computed ones.
Info:         volatile functions (TODAY, NOW, RAND); cells that could not be verified (functions the
              evaluator doesn't implement, and every cell depending on them) — these are "not verified",
              not "correct".

--write stores the computed results as cached values (so pandas, Quick Look, phone previews and
`load_workbook(data_only=True)` see numbers instead of empty cells) and always sets the workbook to
recalculate fully when Excel / Numbers / WPS opens it (fullCalcOnLoad). Run it after the LAST
openpyxl save: saving with openpyxl drops cached values again. Cells that were not verified keep
no value (Excel fills them on open).

Part of the Ardelva xlsx skill (Apache-2.0, see LICENSE.txt / NOTICE.txt).
"""

from __future__ import annotations

import argparse
import bisect
import json
import os
import re
import shutil
import sys
import tempfile
import zipfile
from collections import defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from formula import (  # noqa: E402
    DYNAMIC_ARRAY, MAX_COL, NEEDS_PREFIX, Model, XLError, addr, col_letter, is_num,
    iter_nodes, parse_ref, tokenize,
)

VOLATILE = {"TODAY", "NOW", "RAND", "RANDBETWEEN", "OFFSET", "INDIRECT"}


def loc(key):
    s, r, c = key
    return f"{s}!{addr(r, c)}"


def quote_sheet(s):
    return s if re.fullmatch(r"[A-Za-z_][\w.]*", s) else "'" + s.replace("'", "''") + "'"


# ------------------------------------------------------------------ relative (R1C1) form

def relative_form(formula, r, c):
    """Formula with every relative reference written as an offset, so copies along a row/column compare equal."""
    try:
        toks = tokenize(formula)
    except SyntaxError:
        return formula

    def cell(m):
        cabs, col, rabs, row = m.group(1), m.group(2), m.group(3), m.group(4)
        from formula import col_num
        cc = f"C{col_num(col)}" if cabs else f"C[{col_num(col) - c}]"
        rr = f"R{row}" if rabs else f"R[{int(row) - r}]"
        return rr + cc
    out = []
    for kind, text in toks:
        if kind == "ref":
            out.append(re.sub(r"(\$?)([A-Za-z]{1,3})(\$?)(\d+)", cell, text))
        else:
            out.append(text.upper() if kind == "func" else text)
    return " ".join(out)


# ------------------------------------------------------------------ the check

class Checker:
    def __init__(self, path, max_locs=12, only_sheet=None):
        self.path = path
        self.max = max_locs
        self.only = only_sheet
        self.m = Model(path)
        self.findings = []  # (level, title, [keys], detail)
        self.refs = {}      # key -> [(sheet, r1, c1, r2, c2, single)]
        self.deps = {}      # key -> set of formula keys

    def add(self, level, title, keys=(), detail=""):
        keys = [k for k in keys if not self.only or k[0] == self.only]
        if keys or not self.only:
            if keys or detail or level:
                self.findings.append((level, title, keys, detail))

    # -------------------------------------------------- static pass

    def static(self):
        m = self.m
        bad_sheet, ref_lit, bare, dyn, unknown_names, syntax, ext, vol = (defaultdict(list) for _ in range(8))
        for key, f in m.formulas.items():
            sheet = key[0]
            if "#REF!" in f.upper():
                ref_lit["#REF!"].append(key)
            raw_funcs = {x.upper() for x in re.findall(r"(?<![\w.])((?:_xlfn\.|_xlws\.)*[A-Za-z][\w.]*)\(", f)}
            for fn in raw_funcs:
                plain = fn.split(".", 1)[1] if fn.startswith("_XLFN.") else fn
                plain = plain.replace("_XLWS.", "")
                if not fn.startswith("_XLFN.") and plain in NEEDS_PREFIX:
                    bare[plain].append(key)
                if plain in DYNAMIC_ARRAY:
                    dyn[plain].append(key)
                if plain in VOLATILE:
                    vol[plain].append(key)
            if re.search(r"\[[^\]]*\][^!]*!", f):
                ext["external"].append(key)
            try:
                ast = m.ast(key)
            except SyntaxError as e:
                syntax[str(e)].append(key)
                self.refs[key] = []
                continue
            refs = []
            for node in iter_nodes(ast):
                if node[0] == "ref":
                    sh, rect = parse_ref(node[1], sheet)
                    if rect is None:
                        continue
                    if sh.lower() not in m.titles:
                        bad_sheet[sh].append(key)
                        continue
                    r1, c1, r2, c2, kind = rect
                    refs.append((m.titles[sh.lower()], r1, c1, r2, c2, r1 == r2 and c1 == c2))
                elif node[0] == "name":
                    target = m.names.get(node[1].upper())
                    if target is None:
                        unknown_names[node[1]].append(key)
                        continue
                    for part in re.split(r",", target.lstrip("=")):
                        try:
                            sh, rect = parse_ref(part.strip(), sheet)
                        except Exception:
                            continue
                        if rect and sh.lower() in m.titles:
                            r1, c1, r2, c2, kind = rect
                            refs.append((m.titles[sh.lower()], r1, c1, r2, c2, False))
            self.refs[key] = refs
        for msg, keys in syntax.items():
            self.add("E", f"formula can't be parsed ({msg})", keys, "Excel will reject or repair the file")
        for sh, keys in bad_sheet.items():
            self.add("E", f"reference to a sheet that doesn't exist: {sh!r}", keys,
                     "sheets: " + ", ".join(m.titles.values()) + " (names with spaces or CJK need quotes: 'My Sheet'!A1)")
        for _, keys in ref_lit.items():
            self.add("E", "#REF! inside the formula (a deleted row/column/sheet)", keys)
        for fn, keys in bare.items():
            self.add("E", f"{fn} without the _xlfn. prefix: Excel shows #NAME?", keys, f"write =_xlfn.{fn}(...) instead")
        for n, keys in unknown_names.items():
            self.add("E", f"unknown name {n!r} (#NAME?)", keys, "a typo, a missing defined name, or text without quotes")
        for fn, keys in dyn.items():
            self.add("W", f"dynamic-array function {fn}: an openpyxl file has no spill metadata, only the first cell fills",
                     keys, "compute it in Python and write the cells, or use INDEX/MATCH")
        for _, keys in ext.items():
            self.add("W", "link to another workbook (not verified; Excel asks to update links)", keys)
        for fn, keys in vol.items():
            self.add("I", f"volatile function {fn}: the value changes every time the file recalculates", keys)

        # error literals and formulas stored as text, numbers stored as text
        err_cells, text_formulas, num_text = defaultdict(list), [], []
        for ws in m.wb.worksheets:
            for row in ws.iter_rows():
                for c in row:
                    key = (ws.title, c.row, c.column)
                    if c.data_type == "e":
                        err_cells[str(c.value)].append(key)
                    elif c.data_type == "s" and isinstance(c.value, str):
                        v = c.value.strip()
                        if v.startswith("=") and len(v) > 1:
                            text_formulas.append(key)
                        elif re.fullmatch(r"[-+]?[\d,]*\.?\d+(?:[eE][-+]?\d+)?%?", v) and not re.fullmatch(r"0\d+|(19|20)\d\d", v) and not c.number_format == "@":
                            num_text.append(key)
        for code, keys in err_cells.items():
            self.add("E", f"error value typed into the cell: {code}", keys)
        if text_formulas:
            self.add("E", "formula stored as text (shows the formula, never calculates)", text_formulas,
                     "the cell has a quote prefix or text format; write the formula without them")
        if num_text:
            self.add("W", "numbers stored as text (SUM ignores them, they sort as text)", num_text,
                     "write numbers as int/float, not str (IDs with leading zeros are fine as text)")

    # -------------------------------------------------- dependency graph

    def graph(self):
        m = self.m
        index = defaultdict(lambda: defaultdict(list))
        for (s, r, c) in m.formulas:
            index[s][c].append(r)
        for s in index:
            for c in index[s]:
                index[s][c].sort()
        for key, refs in self.refs.items():
            deps = set()
            for (s, r1, c1, r2, c2, _) in refs:
                cols = index.get(s)
                if not cols:
                    continue
                cand = cols.keys() if (c2 - c1) > len(cols) else range(c1, min(c2, MAX_COL) + 1)
                for c in cand:
                    if c < c1 or c > c2 or c not in cols:
                        continue
                    rows = cols[c]
                    i = bisect.bisect_left(rows, r1)
                    while i < len(rows) and rows[i] <= r2:
                        deps.add((s, rows[i], c))
                        i += 1
            self.deps[key] = deps

    def sccs(self):
        """Tarjan, iterative. Yields SCCs dependencies-first (= evaluation order)."""
        index, low, on, stack, out = {}, {}, set(), [], []
        counter = 0
        for root in self.deps:
            if root in index:
                continue
            work = [(root, iter(self.deps.get(root, ())))]
            index[root] = low[root] = counter
            counter += 1
            stack.append(root)
            on.add(root)
            while work:
                v, it = work[-1]
                pushed = False
                for w in it:
                    if w not in self.deps:
                        continue
                    if w not in index:
                        index[w] = low[w] = counter
                        counter += 1
                        stack.append(w)
                        on.add(w)
                        work.append((w, iter(self.deps.get(w, ()))))
                        pushed = True
                        break
                    if w in on:
                        low[v] = min(low[v], index[w])
                if pushed:
                    continue
                work.pop()
                if work:
                    low[work[-1][0]] = min(low[work[-1][0]], low[v])
                if low[v] == index[v]:
                    comp = []
                    while True:
                        w = stack.pop()
                        on.discard(w)
                        comp.append(w)
                        if w == v:
                            break
                    out.append(comp)
        return out

    # -------------------------------------------------- evaluation and findings

    def evaluate(self):
        comps = self.sccs()
        cycles = [c for c in comps if len(c) > 1 or c[0] in self.deps.get(c[0], ())]
        if cycles:
            keys = sorted(k for c in cycles for k in c)
            det = []
            for comp in cycles[:5]:
                chain = " -> ".join(loc(k) for k in sorted(comp)[:6]) + (" ..." if len(comp) > 6 else "")
                det.append(("refers to itself: " if len(comp) == 1 else f"loop of {len(comp)}: ") + chain)
            if len(cycles) > 5:
                det.append(f"+ {len(cycles) - 5} more loops")
            det.append("Excel warns and shows 0; break the loop (if iteration is intended, tell the user)")
            self.add("E", f"circular references ({len(cycles)})", keys, "\n".join(det))
        order = [k for comp in comps for k in comp]
        self.m.evaluate_all(order)

        m = self.m
        errs = defaultdict(lambda: ([], []))  # code -> (origin, inherited)
        unsup = defaultdict(list)
        for key, st in m.status.items():
            if st == "error":
                v = m.values[key]
                code = v.code if isinstance(v, XLError) else "#VALUE!"
                inherited = any(isinstance(m.values.get(d), XLError) and m.values[d].code == code for d in self.deps.get(key, ()))
                if not inherited:  # an input cell (not a formula) holding the error?
                    for (s, r1, c1, r2, c2, single) in self.refs.get(key, ()):
                        if single and (s, r1, c1) not in m.formulas:
                            cell = m.sheets[s.lower()]._cells.get((r1, c1))
                            if cell is not None and cell.data_type == "e":
                                inherited = True
                errs[code][1 if inherited else 0].append(key)
            elif st.startswith("unsupported"):
                unsup[st.split(":", 1)[1].strip()].append(key)
        for code, (origin, inherited) in errs.items():
            detail = []
            for k in origin[:3]:
                detail.append(f"{loc(k)}: ={m.formulas[k].lstrip('=')}" + self.inputs_hint(k))
            if inherited:
                detail.append(f"+ {len(inherited)} cells that only inherit it: " + ", ".join(loc(k) for k in inherited[:6]) + (" ..." if len(inherited) > 6 else ""))
            self.add("E", f"{code} in {len(origin) + len(inherited)} cells", origin or inherited, "\n".join(detail))
        for reason, keys in unsup.items():
            deps = [k for k, st in m.status.items() if st.startswith("depends") and self.root_reason(k) == reason]
            self.add("I", f"not verified: {reason}", keys,
                     f"+ {len(deps)} dependent cells not verified" if deps else "")

        # cached values that disagree (only when the file has cached values)
        if m.cached is not None:
            diff = []
            for key, v in m.values.items():
                if m.status.get(key) != "ok":
                    continue
                cv = m.cached[key[0]].cell(key[1], key[2]).value
                if cv is None:
                    continue
                from numfmt import to_serial
                cv = to_serial(cv)
                if is_num(v) and is_num(cv):
                    if abs(v - cv) > 1e-6 * max(1, abs(cv)):
                        diff.append((key, cv, v))
                elif str(v) != str(cv) and not (isinstance(v, bool) or isinstance(cv, bool)):
                    diff.append((key, cv, v))
            if diff:
                keys = [d[0] for d in diff]
                det = "; ".join(f"{loc(k)} cached {cv!r} computed {v!r}" for k, cv, v in diff[:4])
                self.add("W", "cached value differs from the computed one (stale cache, or a function the evaluator gets wrong: check by hand)",
                         keys, det)

    def root_reason(self, key, depth=0):
        st = self.m.status.get(key, "")
        if st.startswith("unsupported"):
            return st.split(":", 1)[1].strip()
        if depth > 50:
            return None
        for d in self.deps.get(key, ()):
            s2 = self.m.status.get(d, "")
            if s2.startswith("unsupported") or s2.startswith("depends"):
                return self.root_reason(d, depth + 1)
        return None

    def inputs_hint(self, key):
        """For a #DIV/0!: which referenced single cells are empty or zero."""
        hints = []
        for (s, r1, c1, r2, c2, single) in self.refs.get(key, ()):
            if not single:
                continue
            k = (s, r1, c1)
            v = self.m.values.get(k) if k in self.m.formulas else self.m.cell_value(s, r1, c1)
            if v is None:
                hints.append(f"{loc(k)} is empty")
            elif is_num(v) and v == 0:
                hints.append(f"{loc(k)} is 0")
        return f"  ({'; '.join(hints[:3])})" if hints else ""

    # -------------------------------------------------- pattern checks

    def patterns(self):
        m = self.m
        inconsistent, hard, empty_refs = [], [], []
        details_inc, details_hard = [], []
        for ws in m.wb.worksheets:
            s = ws.title
            cells = ws._cells
            fkeys = {(r, c) for (sh, r, c) in m.formulas if sh == s}
            if not fkeys:
                continue
            rel = {(r, c): relative_form(m.formulas[(s, r, c)], r, c) for (r, c) in fkeys}
            for axis in ("row", "col"):
                lines = defaultdict(list)
                for (r, c) in fkeys:
                    lines[r if axis == "row" else c].append(c if axis == "row" else r)
                for line, pos in lines.items():
                    pos.sort()
                    if len(pos) < 3:
                        continue
                    k = (lambda p: (line, p)) if axis == "row" else (lambda p: (p, line))
                    # runs of adjacent formula cells
                    run = [pos[0]]
                    runs = []
                    for p in pos[1:]:
                        if p == run[-1] + 1:
                            run.append(p)
                        else:
                            runs.append(run)
                            run = [p]
                    runs.append(run)
                    # rows (periods across) compare with one neighbour on each side; columns hold different
                    # line items as often as copies, so there two equal neighbours on each side are required
                    reach = 1 if axis == "row" else 2
                    for run in runs:
                        for i in range(reach, len(run) - reach):
                            b = rel[k(run[i])]
                            around = {rel[k(run[j])] for j in range(i - reach, i + reach + 1) if j != i}
                            a = next(iter(around))
                            if len(around) == 1 and b != a:
                                key = (s,) + k(run[i])
                                if key not in inconsistent:
                                    inconsistent.append(key)
                                    if len(details_inc) < 3:
                                        nb = (s,) + k(run[i - 1])
                                        details_inc.append(f"{loc(key)}: {m.formulas[key]}   but {loc(nb)}: {m.formulas[nb]}")
                    # hard-coded numbers between formulas
                    posset = set(pos)
                    for p in pos:
                        if p + 1 in posset or p + 2 not in posset:
                            continue
                        p += 1  # a gap of exactly one cell between two formulas
                        rc = k(p)
                        cell = cells.get(rc)
                        if cell is None or not is_num(cell.value) or cell.data_type != "n":
                            continue
                        before, after = p - 1, p + 1
                        if rel[k(before)] == rel[k(after)]:
                            key = (s,) + rc
                            if key not in hard:
                                hard.append(key)
                                if len(details_hard) < 3:
                                    details_hard.append(f"{loc(key)} = {cell.value}, neighbours: {m.formulas[(s,) + k(before)]}")
            # single-cell references to empty cells
            for (r, c) in fkeys:
                for (sh, r1, c1, r2, c2, single) in self.refs.get((s, r, c), ()):
                    if not single or (sh, r1, c1) in m.formulas:
                        continue
                    cell = m.sheets[sh.lower()]._cells.get((r1, c1))
                    if cell is None or cell.value is None:
                        empty_refs.append(((s, r, c), (sh, r1, c1)))
        if inconsistent:
            self.add("W", "formula differs from the formulas on both sides of it (an edited copy?)", inconsistent, "\n".join(details_inc))
        if hard:
            self.add("W", "hard-coded number in the middle of a row/column of formulas", hard,
                     "\n".join(details_hard) + "\nif it is an override, label it (comment, blue input font) — otherwise use the formula")
        if empty_refs:
            seen, keys, det = set(), [], []
            for k, t in empty_refs:
                if k not in seen:
                    seen.add(k)
                    keys.append(k)
                    if len(det) < 4:
                        det.append(f"{loc(k)} -> {loc(t)}")
            self.add("W", "formula refers to an empty cell (off by one row/column? input not filled yet?)", keys, "; ".join(det))

    # -------------------------------------------------- report

    def run(self):
        self.static()
        self.graph()
        self.evaluate()
        self.patterns()
        return self

    def summary(self):
        m = self.m
        n = len(m.formulas)
        ok = sum(1 for st in m.status.values() if st in ("ok",))
        err = sum(1 for st in m.status.values() if st in ("error", "circular") or st.startswith("syntax"))
        nv = n - ok - err
        return {"file": os.path.basename(self.path), "sheets": [ws.title for ws in m.wb.worksheets], "formulas": n,
                "verified": ok, "errors": err, "not_verified": nv,
                "status": "errors_found" if any(f[0] == "E" for f in self.findings) else "success"}

    def report(self):
        sm = self.summary()
        lines = [f"{sm['file']}: {len(sm['sheets'])} sheets, {sm['formulas']} formulas — {sm['verified']} verified, "
                 f"{sm['errors']} with errors, {sm['not_verified']} not verified"]
        order = {"E": 0, "W": 1, "I": 2}
        for level, title, keys, detail in sorted(self.findings, key=lambda f: order[f[0]]):
            locs = ", ".join(loc(k) for k in keys[:self.max]) + (f" ... (+{len(keys) - self.max})" if len(keys) > self.max else "")
            lines.append(f"{level}  {title}" + (f" [{len(keys)}]: {locs}" if keys else ""))
            for d in detail.splitlines() if detail else []:
                lines.append(f"     {d}")
        if not self.findings:
            lines.append("no findings")
        lines.append(f"status: {sm['status']}")
        return "\n".join(lines)

    def as_json(self):
        sm = self.summary()
        sm["findings"] = [{"level": l, "title": t, "count": len(k), "cells": [loc(x) for x in k[:100]], "detail": d}
                          for l, t, k, d in self.findings]
        return sm


# ------------------------------------------------------------------ writing cached values

NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
RNS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
CALC_AFTER = {"oleSize", "customWorkbookViews", "pivotCaches", "smartTagPr", "smartTagTypes", "webPublishing",
              "fileRecoveryPr", "webPublishObjects", "extLst"}


def write_values(src, dst, values, status):
    from lxml import etree
    import posixpath
    zin = zipfile.ZipFile(src)
    wbxml = etree.fromstring(zin.read("xl/workbook.xml"))
    rels = etree.fromstring(zin.read("xl/_rels/workbook.xml.rels"))
    target = {r.get("Id"): r.get("Target") for r in rels}
    parts = {}
    for sh in wbxml.iter(f"{{{NS}}}sheet"):
        t = target.get(sh.get(f"{{{RNS}}}id"), "")
        p = t.lstrip("/") if t.startswith("/") else posixpath.normpath(posixpath.join("xl", t))
        parts[p] = sh.get("name")
    by_sheet = defaultdict(dict)
    for (s, r, c), v in values.items():
        if status.get((s, r, c)) in ("ok", "error"):
            by_sheet[s][f"{col_letter(c)}{r}"] = v
    # calcPr fullCalcOnLoad
    calc = wbxml.find(f"{{{NS}}}calcPr")
    if calc is None:
        calc = etree.Element(f"{{{NS}}}calcPr")
        idx = next((i for i, ch in enumerate(wbxml) if etree.QName(ch).localname in CALC_AFTER), len(wbxml))
        wbxml.insert(idx, calc)
    calc.set("fullCalcOnLoad", "1")
    if not calc.get("calcId"):
        calc.set("calcId", "191029")
    out_parts = {"xl/workbook.xml": etree.tostring(wbxml, xml_declaration=True, encoding="UTF-8", standalone=True)}
    written = 0
    for part, name in parts.items():
        vals = by_sheet.get(name)
        if not vals or part not in zin.namelist():
            continue
        root = etree.fromstring(zin.read(part))
        for c in root.iter(f"{{{NS}}}c"):
            f = c.find(f"{{{NS}}}f")
            if f is None or c.get("r") not in vals:
                continue
            v = vals[c.get("r")]
            ve = c.find(f"{{{NS}}}v")
            if ve is None:
                ve = etree.SubElement(c, f"{{{NS}}}v")
            isel = c.find(f"{{{NS}}}is")
            if isel is not None:
                c.remove(isel)
            if isinstance(v, XLError):
                c.set("t", "e"); ve.text = v.code
            elif isinstance(v, bool):
                c.set("t", "b"); ve.text = "1" if v else "0"
            elif is_num(v):
                if "t" in c.attrib:
                    del c.attrib["t"]
                ve.text = repr(float(v)) if isinstance(v, float) else str(v)
                if ve.text.endswith(".0"):
                    ve.text = ve.text[:-2]
            elif v is None:
                c.remove(ve)
                continue
            else:
                c.set("t", "str"); ve.text = str(v)
            written += 1
        out_parts[part] = etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)
    fd, tmp = tempfile.mkstemp(suffix=".xlsx", dir=os.path.dirname(os.path.abspath(dst)) or ".")
    os.close(fd)
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            data = out_parts.get(item.filename)
            zout.writestr(item, data if data is not None else zin.read(item.filename))
    zin.close()
    shutil.move(tmp, dst)
    return written


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("xlsx")
    ap.add_argument("--write", action="store_true", help="store computed values + set full recalculation on open")
    ap.add_argument("-o", "--out", help="with --write: write to this file instead of in place")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--max", type=int, default=12)
    ap.add_argument("--sheet")
    a = ap.parse_args()
    if a.xlsx.lower().endswith((".xls", ".ods", ".numbers")):
        sys.exit("only .xlsx / .xlsm / .xltx can be checked; ask the user to save the file as .xlsx")
    ck = Checker(a.xlsx, a.max, a.sheet).run()
    if a.json:
        print(json.dumps(ck.as_json(), ensure_ascii=False, indent=1))
    else:
        print(ck.report())
    if a.write:
        dst = a.out or a.xlsx
        n = write_values(a.xlsx, dst, ck.m.values, ck.m.status)
        print(f"wrote {n} cached values, fullCalcOnLoad on -> {os.path.abspath(dst)}", file=sys.stderr)
    sys.exit(1 if any(f[0] == "E" for f in ck.findings) else 0)


if __name__ == "__main__":
    main()
