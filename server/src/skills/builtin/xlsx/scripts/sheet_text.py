"""Print a workbook as text with cell coordinates: what is where, formulas and their values.

    python scripts/sheet_text.py book.xlsx                  # every sheet, up to 60 rows x 26 columns each
    python scripts/sheet_text.py book.xlsx --sheet 汇总 --range A1:K200
    python scripts/sheet_text.py book.xlsx --formulas       # list every formula with its value (cached or computed)
    python scripts/sheet_text.py data.csv                   # .csv / .tsv / .xls are read with pandas instead

For each sheet: size, merged ranges, frozen panes, tables, charts/pictures, data validations, then a
grid with column letters and row numbers (formula cells as `=FORMULA → value`). Use it to plan edits by
coordinate; use pandas for bulk analysis.

Part of the Ardelva xlsx skill (Apache-2.0, see LICENSE.txt / NOTICE.txt).
"""

from __future__ import annotations

import argparse
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from formula import Model, XLError, col_letter, col_num  # noqa: E402
from numfmt import format_value  # noqa: E402


def shown(m, ws, cell):
    v = cell.value
    if cell.data_type == "f":
        f = v if isinstance(v, str) else getattr(v, "text", str(v))
        key = (ws.title, cell.row, cell.column)
        cached = m.cached[ws.title].cell(cell.row, cell.column).value if m.cached is not None else None
        if cached is None:
            if key not in m.values:
                m.eval_cell(key)
            st = m.status.get(key, "")
            val = "?" if st not in ("ok", "error") else m.values.get(key)
        else:
            val = cached
        if isinstance(val, XLError):
            val = val.code
        elif val not in (None, "?"):
            val = format_value(val, cell.number_format)[0]
        return f"{f} → {val}", f, val
    if v is None:
        return "", None, None
    txt = format_value(v, cell.number_format)[0] if not isinstance(v, str) else v
    return txt, None, txt


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("path")
    ap.add_argument("--sheet", action="append")
    ap.add_argument("--range")
    ap.add_argument("--max-rows", type=int, default=60)
    ap.add_argument("--max-cols", type=int, default=26)
    ap.add_argument("--formulas", action="store_true", help="only list formulas with values")
    ap.add_argument("--width", type=int, default=40, help="truncate cell text to this many characters")
    a = ap.parse_args()

    ext = os.path.splitext(a.path)[1].lower()
    if ext in (".csv", ".tsv", ".xls"):
        import pandas as pd
        if ext == ".xls":
            sheets = pd.read_excel(a.path, sheet_name=None, header=None)
        else:
            sep = "\t" if ext == ".tsv" else None
            for enc in ("utf-8-sig", "gb18030"):
                try:
                    sheets = {"data": pd.read_csv(a.path, sep=sep, engine="python", header=None, encoding=enc)}
                    break
                except UnicodeDecodeError:
                    continue
        for name, df in sheets.items():
            print(f"## {name}  ({df.shape[0]} rows x {df.shape[1]} cols)")
            df.columns = [col_letter(i + 1) for i in range(df.shape[1])]
            df.index = range(1, len(df) + 1)
            print(df.head(a.max_rows).to_string())
        if ext == ".xls":
            print("\n(.xls is read-only here: ask the user to save as .xlsx to edit it)")
        return

    m = Model(a.path)
    wb = m.wb
    sheets = wb.worksheets
    if a.sheet:
        sheets = [wb.worksheets[int(s) - 1] if s.isdigit() else wb[s] for s in a.sheet]
    print(f"# {os.path.basename(a.path)}: sheets " + ", ".join(
        f"{ws.title}{'' if ws.sheet_state == 'visible' else ' (' + ws.sheet_state + ')'}" for ws in wb.worksheets))
    if m.names:
        print("defined names: " + "; ".join(f"{k}={v}" for k, v in list(m.names.items())[:20]))
    for ws in sheets:
        mr, mc = m.bounds(ws.title)
        print(f"\n## {ws.title}  (used range A1:{col_letter(mc)}{mr})")
        extra = []
        if ws.merged_cells.ranges:
            extra.append("merged: " + ", ".join(str(r) for r in list(ws.merged_cells.ranges)[:15]))
        if ws.freeze_panes:
            extra.append(f"frozen at {ws.freeze_panes}")
        if ws.tables:
            extra.append("tables: " + ", ".join(f"{n} {t.ref}" for n, t in ws.tables.items()))
        if getattr(ws, "_charts", None):
            extra.append(f"{len(ws._charts)} chart(s)")
        if getattr(ws, "_images", None):
            extra.append(f"{len(ws._images)} picture(s)")
        if ws.data_validations and ws.data_validations.dataValidation:
            extra.append("validation: " + "; ".join(f"{dv.sqref} {dv.type} {dv.formula1 or ''}" for dv in ws.data_validations.dataValidation[:6]))
        if ws.conditional_formatting:
            extra.append(f"conditional formats on: {', '.join(str(cf.sqref) for cf in list(ws.conditional_formatting)[:6])}")
        for e in extra:
            print("- " + e)
        if a.formulas:
            for (s, r, c) in sorted(k for k in m.formulas if k[0] == ws.title):
                full, _, _ = shown(m, ws, ws.cell(r, c))
                print(f"{col_letter(c)}{r}\t{full}")
            continue
        if a.range:
            mm = re.match(r"([A-Za-z]+)(\d+):([A-Za-z]+)(\d+)", a.range)
            r1, c1, r2, c2 = int(mm.group(2)), col_num(mm.group(1)), int(mm.group(4)), col_num(mm.group(3))
        else:
            r1, c1, r2, c2 = 1, 1, min(mr, a.max_rows), min(mc, a.max_cols)
        rows = []
        for r in range(r1, r2 + 1):
            vals = []
            for c in range(c1, c2 + 1):
                cell = ws._cells.get((r, c))
                t = shown(m, ws, cell)[0] if cell is not None else ""
                t = t.replace("\n", "⏎").replace("|", "\\|")
                vals.append(t if len(t) <= a.width else t[:a.width - 1] + "…")
            if any(vals):
                rows.append((r, vals))
        print("| | " + " | ".join(col_letter(c) for c in range(c1, c2 + 1)) + " |")
        print("|---" * (c2 - c1 + 2) + "|")
        for r, vals in rows:
            print(f"| {r} | " + " | ".join(vals) + " |")
        if not a.range and (mr > r2 or mc > c2):
            print(f"(showing A1:{col_letter(c2)}{r2} of A1:{col_letter(mc)}{mr}; use --range)")


if __name__ == "__main__":
    main()
