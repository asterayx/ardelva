---
name: xlsx
description: "Use this skill any time a spreadsheet file is the primary input or output. This means any task where the user wants to: open, read, edit, or fix an existing .xlsx, .xlsm, .xltx, .csv, or .tsv file (e.g., adding columns, computing formulas, formatting, charting, cleaning messy data); create a new spreadsheet from scratch or from other data sources (financial models, budgets, trackers, 报表, 台账); or convert between tabular file formats. Trigger especially when the user references a spreadsheet file by name or path — even casually (like \"the xlsx I uploaded\", 表格, Excel) — and wants something done to it or produced from it. Also trigger for cleaning or restructuring messy tabular data files (malformed rows, misplaced headers, junk data) into proper spreadsheets. The deliverable must be a spreadsheet file. Do NOT trigger when the primary deliverable is a Word document, HTML report, standalone Python script, database pipeline, or Google Sheets API integration, even if tabular data is involved."
license: Complete terms in LICENSE.txt (Apache-2.0). Modified from anthropics/skills, see NOTICE.txt.
---

# XLSX creation, editing and analysis (openpyxl)

Everything runs with `run_python` in the code sandbox: Python 3.12 with `openpyxl`, `pandas`, `xlrd` (reads legacy .xls), `matplotlib`, `lxml` and Playwright's headless Chromium. There is **no Excel, no LibreOffice and no markitdown**: formulas are checked and computed by this skill's own evaluator (`scripts/formula.py`), and sheets are previewed by `scripts/render.py`. This skill's files are under `skills/xlsx/` (scripts in `skills/xlsx/scripts/`). Put the files you hand over in `output/`.

| Task | Approach |
|---|---|
| **Create** or **edit** with formulas / formatting | `openpyxl` (+ `xlsx_helpers.py`) — see gotchas below |
| **Bulk data** in or out | `pandas` (`read_excel`, `to_excel`), then style with openpyxl |
| **Look** at a workbook | `sheet_text.py book.xlsx` — every sheet with cell coordinates, `=formula → value` |
| **Read** a model (formulas *and* values) | `sheet_text.py --formulas`, or two `load_workbook` passes — see gotchas |
| **Check** formulas | `check_formulas.py out.xlsx` (static lint + evaluation) |
| **Deliver** | `check_formulas.py out.xlsx --write` (cached values + recalc on open), then `render.py` and look |

Legacy `.xls` can be read with pandas (`pd.read_excel(path, sheet_name=None)`) but not edited or written: write a new `.xlsx`, or ask the user to re-save it as .xlsx in Excel / WPS when its formatting must be kept. `.numbers` / `.ods`: ask for an .xlsx export.

## Scripts

Run them as `python skills/xlsx/scripts/<script> ...` (paths relative to `/workspace`). For the helpers: `import sys; sys.path.insert(0, "skills/xlsx/scripts")`.

| Script | What it does |
|---|---|
| `sheet_text.py book.xlsx [--sheet S] [--range A1:K80] [--formulas]` | Sheets, used ranges, merged cells, frozen panes, tables, charts, validations, then a grid with coordinates; formula cells as `=FORMULA → value`. Reads .csv/.tsv/.xls via pandas |
| `check_formulas.py book.xlsx [--write [-o out.xlsx]] [--json]` | Lint + evaluation: bad references, missing sheets, `#REF!`, missing `_xlfn.` prefixes, unknown names, circular references, error results (#DIV/0!, #N/A, #VALUE! … with the cell that causes them), formulas stored as text, numbers stored as text, edited copies in a row of formulas, hard-coded numbers among formulas, references to empty cells, cells it could not verify. Exit code 1 on errors. `--write` stores the computed values and sets recalc-on-open |
| `render.py book.xlsx [--sheet S] [--range A1:H40] [--formulas] [--all]` | Each sheet → PNG (`render-<book>/sheet-N-<name>.png`) as Excel would show it: widths, fonts, fills, borders, number formats, merged cells, `#####` for numbers too wide for the column, pictures, chart boxes |
| `xlsx_helpers.py` | `open_workbook()` (.xltx/.xlsm), `apply_theme()`, `set_default_font()`, `style_header()`, `autofit_columns()`, `add_table()`, `fix_chart()`, `mark_input()` / `mark_link()` / `mark_assumption()`, `full_calc_on_load()`, `FMT` number formats |
| `formula.py` | The evaluator used by the scripts (`Model(path).evaluate_all()`); `numfmt.py` turns values + number formats into display text |

## Requirements for every output

- **Professional font** (Arial, Times New Roman; for Chinese text the body font from Settings → Brand — by default Calibri + Noto Sans CJK SC) throughout, unless the user says otherwise.
- **Zero formula errors.** Never ship while `check_formulas.py` reports `E` findings. If you think an error predates you, prove it: load the *original* with `data_only=True` and look at that cell. An error you introduced looks exactly like one you inherited.
- **Use formulas, never hardcoded results.** Write `sheet['B10'] = '=SUM(B2:B9)'`, not the Python-computed total. The sheet must recalculate when its inputs change.
- **Follow the user's spec literally.** Exact tab names, exact column headers, and the formula they spelled out. A redesign that computes something else fails, however elegant.
- **Document every assumption and hardcoded number** where the reader will see it — a cell comment, or an adjacent cell at a table's end. Cite a real source when one exists (`Source: Company 10-K, FY2024, Page 45, Revenue Note, [SEC EDGAR URL]`); when the number came from the user, say so plainly.
- **A workbook *you create* for someone to fill in** needs a short legend naming which cells to edit, and one example row of realistic values showing the expected format. Never add such a row to a file you were asked to edit.
- **Editing an existing file: match its conventions exactly.** They override every guideline here. Find its designated input cells first — a distinct font color, fill, or shading marks them — write only there, and leave every existing formula untouched.

## Check, then deliver (mandatory whenever the file contains formulas)

openpyxl writes formulas as strings with **no cached values**. Until something calculates them, every formula cell reads back as empty to anything reading cached values — `pandas`, `load_workbook(data_only=True)`, phone and Quick Look previews. There is no spreadsheet application here, so:

```bash
python skills/xlsx/scripts/check_formulas.py output/model.xlsx            # read the findings, fix, repeat
python skills/xlsx/scripts/check_formulas.py output/model.xlsx --write    # last step, after the final wb.save()
python skills/xlsx/scripts/render.py output/model.xlsx                    # look at every sheet image
```

- `--write` puts the computed values into the file as cached values and sets **full calculation on load**, so Excel, WPS and Numbers recompute everything when the user opens it — the user always sees Excel's own numbers. Saving with openpyxl afterwards drops the cached values again: `--write` is the last step. (`full_calc_on_load(wb)` sets just the recalc flag from Python.)
- **`E` findings must be fixed.** `#DIV/0!` and friends are listed by the cell that *causes* them (with "B9 is empty / is 0" hints), separately from the cells that only inherit them.
- **`W` findings must be looked at.** A formula that differs from its neighbours in a row of copies, a hard-coded number in a row of formulas and a formula pointing at an empty cell are the commonest silent errors in models. Fix them or be able to say why they are right.
- **"not verified"** lists formulas the evaluator does not implement (`OFFSET`, `INDIRECT`, `XIRR`, structured table references `Table1[Col]`, links to other workbooks, …) and every cell depending on them. They are not wrong, just unchecked: Excel computes them on open. Prefer the supported functions (list in `formula.py`) when you have a choice; otherwise tell the user which cells you could not verify.
- **A clean check proves your formulas *evaluate*, not that they are *right*.** An off-by-one range or a reference to the wrong row yields an error-free file with wrong numbers. Write 2–3 formulas first and check they pull the values you expect (`sheet_text.py --formulas`), before building out a grid.
- The evaluator follows Excel's rules (operator precedence `-2^2 = 4`, blanks as 0, text comparison case-insensitive, SUM ignoring text in ranges, approximate VLOOKUP/MATCH on sorted data). If a value looks wrong only in the cached copy, trust Excel's recalculation and say so.

## Choosing formulas that survive verification

- **Prefer Excel-2007-era functions** — `SUMIFS`, `INDEX`, `MATCH`, `IFERROR`, `SUMPRODUCT` — which need no prefix and which every Excel, WPS and Numbers version computes.
- **Post-2007 functions need an `_xlfn.` prefix**, because openpyxl writes your formula into the XML verbatim and Excel stores post-2007 names prefixed (its UI hides the prefix): `_xlfn.TEXTJOIN`, `_xlfn.CONCAT`, `_xlfn.IFS`, `_xlfn.SWITCH`, `_xlfn.MAXIFS`, `_xlfn.MINIFS`, `_xlfn.IFNA`, `_xlfn.XLOOKUP`, `_xlfn.STDEV.S`. Written bare, each yields `#NAME?` — `check_formulas.py` flags it.
- **Never use `XLOOKUP` for spilled results, `XMATCH`, `SORT`, `FILTER`, `UNIQUE`, or `SEQUENCE`.** An openpyxl-written file has no spill metadata, so a dynamic-array formula fills only its top-left cell, and older Excel / WPS versions lack them. Use `INDEX`/`MATCH` for lookups, and sort, filter, and de-duplicate in Python before writing the cells.
- Avoid volatile `OFFSET` / `INDIRECT` (recalculate constantly, can't be verified here); use `INDEX` ranges.
- A missing `)` or a stray character is reported as a parse error; too few arguments (`=ROUND(A1)`) may evaluate here but Excel may offer to repair the file — write complete argument lists.

## openpyxl gotchas

- **Reading a model takes two loads.** `data_only=True` yields cached values with the formulas gone; the default yields formula strings with no values. One pass cannot give you both (`sheet_text.py` shows both).
- **`data_only=True` is destructive if you save.** That workbook has no formulas left, so saving replaces every one with a literal — permanently.
- **`data_only=True` on a file openpyxl just wrote returns `None` everywhere** — run `check_formulas.py --write` first. (A formula whose result is `""` also reads back as `None`.)
- **Merged cells: write the top-left anchor only.** Every other cell in the range is a `MergedCell` whose `.value` is read-only.
- **`.xlsm` loses its macros unless you pass `keep_vba=True`** to `load_workbook` (`open_workbook()` does it). Templates (`.xltx`): `open_workbook()` loads them as a normal workbook to save as `.xlsx`.
- **A sheet name containing a space, punctuation or Chinese characters should be quoted** in a cross-sheet reference: `='Assumptions Inputs'!$B$5`, `='利润表'!B3`. Unquoted spaces evaluate to `#VALUE!`.
- **Saving an upload drops its text boxes, shapes, slicers and some chart formatting.** First search `xl/drawings/` for `<xdr:sp ` (with the space) and look for an `xl/slicers/` part; if found, tell the user or edit the sheet XML directly. Charts openpyxl reads back are simplified.
- **Nothing mends a malformed workbook**: an unclosed quote in a number format (`'0.00 "USD'`), a defined name starting with `=`, or duplicate or empty table headers are saved as written, and Excel may offer to repair the file.
- **Partly bold or italic cell text is flattened** unless `load_workbook(rich_text=True)`; such a `.value` is then a `CellRichText`, not a `str`.
- **Every new formula needs its own `number_format`** (date, %, currency): nothing infers it, so a date shows as `45337` and 30% as `0.3`.
- **Numbers as numbers:** write `1200`, not `"1,200"` or `"1200"` (text numbers don't sum and sort wrong — flagged as `W`). Years as headers are fine as text (`"2025"`).
- **On every new chart run `fix_chart(chart)`** — it sets `roundedCorners = False`, `.overlay = False` on the legend and titles, and `delete = False` on both axes; otherwise Excel may draw the title or legend over the plot, round the frame, or draw no axes. Chart sizes: `chart.width = 16; chart.height = 8` (cm). One series → `fix_chart(chart, legend=False)`.
- **With a `DateAxis`, set `chart.y_axis.crossAx = 500`**, or Excel may offer to repair the file.
- **Column widths are not automatic.** Call `autofit_columns(ws)` after writing (CJK characters count double), or set `ws.column_dimensions["A"].width`. Numbers wider than their column show `#####` — `render.py` lists them.
- **Freeze headers** (`ws.freeze_panes = "B2"`), and for long tables use `add_table(ws, "A1:F200", "Sales")` (filter buttons, banded rows; headers must be unique text).
- Chinese text: set the font on the cells or via `set_default_font(wb, "Noto Sans CJK SC", 10)` / `apply_theme(...)` with `bodyFontEa`; Excel otherwise picks its own CJK font.

## Formatting a workbook you create

```python
import sys; sys.path.insert(0, "skills/xlsx/scripts")
from xlsx_helpers import *
import openpyxl

wb = openpyxl.Workbook()
set_default_font(wb, "Arial", 10)
ws = wb.active; ws.title = "Revenue"
ws.append(["Region", "2024", "2025", "Growth"])
for row in data:                                # numbers as numbers
    ws.append(row)
n = ws.max_row
for r in range(2, n + 1):
    ws[f"D{r}"] = f"=IFERROR(C{r}/B{r}-1,0)"; ws[f"D{r}"].number_format = FMT["pct"]
    ws[f"B{r}"].number_format = ws[f"C{r}"].number_format = FMT["int"]
ws[f"A{n + 1}"] = "Total"
for c in "BC":
    ws[f"{c}{n + 1}"] = f"=SUM({c}2:{c}{n})"; ws[f"{c}{n + 1}"].number_format = FMT["int"]
for c in "ABCD":
    ws[f"{c}{n + 1}"].font = Font(name="Arial", size=10, bold=True)
    ws[f"{c}{n + 1}"].border = Border(top=Side(style="thin"))
style_header(ws, row=1, fill="1F4E79")          # also freezes panes below the header
autofit_columns(ws)                             # formula results are computed for the widths
wb.save("output/revenue.xlsx")
```

- One table per sheet starting at A1 (or a title in A1 and the header in row 3), no empty spacer columns; totals below or right of the data with a top border.
- Right-align numbers (default), left-align text; consistent decimals per column; units in the header (`Revenue ($mm)`, `收入（万元）`).
- Use color sparingly: one header fill, light banding or none, highlight only what needs attention.

## Financial models

Unless the user says otherwise, or the existing file already does something else.

**Color:** blue text (`0,0,255`) for hardcoded inputs and scenario levers · black for formulas ·
green (`0,128,0`) for links to another sheet · red (`255,0,0`) for links to another file ·
yellow fill (`255,255,0`) for key assumptions and cells the user should fill in. (`mark_input`, `mark_link`, `mark_assumption`.)

**Numbers:** currency `$#,##0` (`¥#,##0` for RMB), with the unit named in the header (`Revenue ($mm)`, `收入（万元）`) · zeros
render as `-`, including in percentages (`$#,##0;($#,##0);-`) · negatives in parentheses ·
percentages `0.0%`, **stored as fractions** (`0.15` renders `15.0%`; storing `15` renders
`1500.0%`) · valuation multiples `0.0x` · years as text (`"2024"`, never `2,024`).

**Structure:** every assumption in its own labeled cell, referenced by the formulas that use it
(`=B5*(1+$B$6)`, never `=B5*1.05`) · formulas consistent across every projection period, since a
lone edited cell mid-row is the commonest silent error (`check_formulas.py` flags it) · guard denominators that can be zero (`IFERROR(x/y,0)` or `IF(y=0,0,x/y)`) · inputs on their own sheet (`Assumptions` / `假设`), calculations and outputs on others.

## Brand

If the `brand` / `品牌` skill is available or the user wants company style, load it and use its brand page: `apply_theme(wb, THEME)` with the brand colors and fonts (same THEME dict as the pptx skill: table styles and charts then follow the brand accents), header rows filled with accent1 and lt1 text (`style_header(ws, fill=ACCENT1, color=LT1)`), body font from the guide (`set_default_font`), chart series in accent1→accent6 order. Put a logo only when asked (`ws.add_image(openpyxl.drawing.image.Image(path), "H1")`), never over data. If the brand page has an Excel template (.xltx/.xlsx), start from it with `open_workbook()`. Don't invent colors when the brand page is empty.

## QA (required)

1. `check_formulas.py` — no `E`; every `W` fixed or explained; tell the user about "not verified" cells.
2. `check_formulas.py --write` — after the final save.
3. `render.py output/x.xlsx` and look at **every** sheet image: `#####` columns (widen them), truncated text in labels, wrong number formats (dates as numbers, 0.15 instead of 15%), missing borders on totals, header contrast, charts overlapping data, leftover sample rows, hidden sheets.
4. `sheet_text.py` — headers, tab names and values match what the user asked for.

The renderer is an approximation (HTML + Chromium, not Excel): conditional formatting, data bars, sparklines, chart contents, shapes and text boxes are not drawn (charts appear as labelled boxes at their real position). Don't "fix" what is only a renderer limit.

## Dependencies

`openpyxl`, `pandas`, `xlrd`, `lxml`, `playwright` (Chromium) — preinstalled in the sandbox. Install nothing; LibreOffice and markitdown are not available.
