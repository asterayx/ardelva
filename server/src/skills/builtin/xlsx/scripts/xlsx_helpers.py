"""openpyxl helpers for building and editing workbooks.

    import sys; sys.path.insert(0, "skills/xlsx/scripts")
    from xlsx_helpers import *

    wb = open_workbook("input/template.xltx")       # .xlsx / .xlsm (macros kept) / .xltx -> workbook
    apply_theme(wb, THEME)                          # theme colors + fonts (same THEME dict as the pptx skill)
    set_default_font(wb, "Arial", 10)               # the workbook's base font (Normal style)
    style_header(ws, row=1, fill="1F4E79")          # bold light text on a fill, centred, wrap, frozen below
    ws["B5"].number_format = FMT["currency0"]
    mark_input(ws["B2"]) / mark_link(ws["C3"])      # financial-model colour conventions
    autofit_columns(ws)                             # widths from the displayed text (CJK counts double)
    add_table(ws, "A1:E20", "Sales")                # an Excel table (filter buttons, banded rows)
    fix_chart(chart)                                # the settings Excel needs to draw openpyxl charts properly
    full_calc_on_load(wb)                           # Excel / Numbers / WPS recalculate everything on open
    wb.save("output/x.xlsx")

Part of the Ardelva xlsx skill (Apache-2.0, see LICENSE.txt / NOTICE.txt).
"""

from __future__ import annotations

import copy
import os
import re
import sys

import openpyxl
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from numfmt import format_value  # noqa: E402

__all__ = ["open_workbook", "full_calc_on_load", "set_default_font", "apply_theme", "style_header", "autofit_columns",
           "add_table", "fix_chart", "mark_input", "mark_link", "mark_assumption", "FMT", "BLUE", "GREEN", "RED",
           "thin_border", "text_width", "Font", "PatternFill", "Alignment", "Border", "Side", "get_column_letter"]

BLUE, GREEN, RED, BLACK, YELLOW = "0000FF", "008000", "FF0000", "000000", "FFFF00"

FMT = {
    "int": "#,##0",
    "dec2": "#,##0.00",
    "currency0": '$#,##0;($#,##0);"-"',
    "currency2": '$#,##0.00;($#,##0.00);"-"',
    "cny0": '"¥"#,##0;("¥"#,##0);"-"',
    "cny2": '"¥"#,##0.00;("¥"#,##0.00);"-"',
    "cn_millions": '#,##0.0,,"百万"',
    "thousands": '#,##0,"K"',
    "millions": '#,##0.0,,"M"',
    "pct": '0.0%;(0.0%);"-"',
    "pct0": "0%",
    "multiple": '0.0"x"',
    "neg_paren": "#,##0;(#,##0);-",
    "date": "yyyy-mm-dd",
    "date_cn": 'yyyy"年"m"月"d"日"',
    "month": "yyyy-mm",
    "year_text": "@",
}


def open_workbook(path, **kw):
    """load_workbook that also accepts templates (.xltx/.xltm: saved as a normal workbook) and keeps macros in .xlsm."""
    ext = os.path.splitext(path)[1].lower()
    if ext in (".xlsm", ".xltm"):
        kw.setdefault("keep_vba", True)
    if ext in (".xls",):
        raise ValueError("legacy .xls can be read with pandas (xlrd) but not edited: ask the user to save it as .xlsx")
    wb = openpyxl.load_workbook(path, **kw)
    if ext in (".xltx", ".xltm"):
        wb.template = False
    return wb


def full_calc_on_load(wb):
    """Make Excel / Numbers / WPS recalculate every formula when the file is opened."""
    from openpyxl.workbook.properties import CalcProperties
    calc = wb.calculation or CalcProperties()
    calc.fullCalcOnLoad = True
    wb.calculation = calc
    return wb


def set_default_font(wb, name, size=None, color=None):
    """Change the workbook's base font (what every unformatted cell uses)."""
    from openpyxl.utils.indexed_list import IndexedList
    fonts = list(wb._fonts)
    f = copy.copy(fonts[0])
    f.name = name
    f.scheme = None  # use this font, not the theme's minor font
    if size:
        f.sz = size
    if color:
        f.color = color
    fonts[0] = f
    wb._fonts = IndexedList(fonts)
    try:
        wb._named_styles["Normal"].font = copy.copy(f)
    except Exception:
        pass
    return wb


def apply_theme(wb, theme):
    """Write theme colors and fonts into the workbook's theme (chart and table styles follow it).
    theme = {"name": ..., "headFontFace": ..., "bodyFontFace": ..., "headFontEa": ..., "bodyFontEa": ...,
             "colors": {"dk1": "...", "lt1": ..., "dk2", "lt2", "accent1".."accent6", "hlink", "folHlink"}}"""
    from openpyxl.writer.theme import theme_xml
    xml = wb.loaded_theme.decode("utf-8") if isinstance(wb.loaded_theme, bytes) else (wb.loaded_theme or theme_xml)
    for slot, hexv in (theme.get("colors") or {}).items():
        hexv = hexv.lstrip("#").upper()
        xml = re.sub(rf"(<a:{slot}>)(.*?)(</a:{slot}>)", rf'\1<a:srgbClr val="{hexv}"/>\3', xml, count=1, flags=re.S)

    def font(block, latin, ea):
        nonlocal xml
        m = re.search(rf"<a:{block}>.*?</a:{block}>", xml, re.S)
        if not m:
            return
        part = m.group(0)
        if latin:
            part = re.sub(r'<a:latin typeface="[^"]*"', f'<a:latin typeface="{latin}"', part, count=1)
        if ea:
            part = re.sub(r'<a:ea typeface="[^"]*"', f'<a:ea typeface="{ea}"', part, count=1)
            part = re.sub(r'<a:font script="Hans" typeface="[^"]*"/>', f'<a:font script="Hans" typeface="{ea}"/>', part)
        xml = xml[:m.start()] + part + xml[m.end():]
    font("majorFont", theme.get("headFontFace"), theme.get("headFontEa"))
    font("minorFont", theme.get("bodyFontFace"), theme.get("bodyFontEa"))
    if theme.get("name"):
        xml = re.sub(r'(<a:theme [^>]*name=")[^"]*"', rf'\g<1>{theme["name"]}"', xml, count=1)
    wb.loaded_theme = xml.encode("utf-8")
    if theme.get("bodyFontFace"):
        set_default_font(wb, theme["bodyFontFace"])
    return wb


def thin_border(color="BFBFBF"):
    s = Side(style="thin", color=color)
    return Border(left=s, right=s, top=s, bottom=s)


def style_header(ws, row=1, fill="1F4E79", color="FFFFFF", bold=True, first_col=1, last_col=None,
                 height=None, freeze=True, wrap=True, border=None):
    """Header row: fill, light bold text, centred and wrapped; freezes the panes below it."""
    last_col = last_col or ws.max_column
    for c in range(first_col, last_col + 1):
        cell = ws.cell(row=row, column=c)
        cell.fill = PatternFill("solid", fgColor=fill)
        base = copy.copy(cell.font)
        base.color = color
        base.b = bold
        cell.font = base
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=wrap)
        if border:
            cell.border = border
    if height:
        ws.row_dimensions[row].height = height
    if freeze:
        ws.freeze_panes = ws.cell(row=row + 1, column=first_col)
    return ws


def _cjk(ch):
    o = ord(ch)
    return 0x2E80 <= o <= 0x9FFF or 0xF900 <= o <= 0xFAFF or 0xFF00 <= o <= 0xFFEF or 0x3000 <= o <= 0x303F


def text_width(text):
    """Width in Excel's character units (CJK and full-width characters count 2)."""
    return sum(2 if _cjk(ch) else 1 for ch in str(text))


def autofit_columns(ws, min_width=6, max_width=60, padding=2, values=None):
    """Set column widths from the longest displayed value (number formats applied). Formula results are
    computed with formula.py (pass `values` {(row, col): value} to supply them yourself)."""
    if values is None:
        try:
            from formula import Model
            m = Model(ws.parent)
            values = {}
            for (s, r, c) in m.formulas:
                if s == ws.title:
                    v = m.eval_cell((s, r, c))
                    values[(r, c)] = v if m.status.get((s, r, c)) in ("ok",) else None
        except Exception:
            values = {}
    widths = {}
    merged = set()
    for rng in ws.merged_cells.ranges:
        for r in range(rng.min_row, rng.max_row + 1):
            for c in range(rng.min_col, rng.max_col + 1):
                merged.add((r, c))
    for row in ws.iter_rows():
        for cell in row:
            v = cell.value
            if v is None or (cell.row, cell.column) in merged:
                continue
            if cell.data_type == "f":
                v = (values or {}).get((cell.row, cell.column))
                if v is None:
                    continue
            txt, _ = format_value(v, cell.number_format)
            lines = str(txt).split("\n")
            w = max(text_width(l) for l in lines)
            if cell.alignment is not None and cell.alignment.wrap_text and w > max_width:
                w = max_width
            size = (cell.font.sz or 11) if cell.font else 11
            w = w * size / 11 * (1.1 if cell.font is not None and cell.font.b else 1)
            widths[cell.column] = max(widths.get(cell.column, 0), w)
    for c, w in widths.items():
        ws.column_dimensions[get_column_letter(c)].width = max(min_width, min(max_width, w + padding))
    return ws


def add_table(ws, ref, name, style="TableStyleMedium2", striped=True):
    """Format a range (header row included) as an Excel table. Headers must be unique, non-empty text."""
    from openpyxl.worksheet.table import Table, TableStyleInfo
    t = Table(displayName=re.sub(r"\W", "_", name), ref=ref)
    t.tableStyleInfo = TableStyleInfo(name=style, showRowStripes=striped, showColumnStripes=False)
    ws.add_table(t)
    return t


def fix_chart(chart, legend=True):
    """Settings Excel needs for openpyxl charts: square corners, titles/legend not over the plot, axes drawn."""
    chart.roundedCorners = False
    if chart.legend is not None:
        if legend:
            chart.legend.overlay = False
            chart.legend.position = chart.legend.position or "b"
        else:
            chart.legend = None
    if getattr(chart, "title", None) is not None and hasattr(chart.title, "overlay"):
        chart.title.overlay = False
    for ax_name in ("x_axis", "y_axis"):
        ax = getattr(chart, ax_name, None)
        if ax is not None:
            ax.delete = False
            if getattr(ax, "title", None) is not None and hasattr(ax.title, "overlay"):
                ax.title.overlay = False
    return chart


def _font_color(cell, color):
    f = copy.copy(cell.font)
    f.color = color
    cell.font = f
    return cell


def mark_input(cell):
    """Blue font: a hard-coded input or scenario lever."""
    return _font_color(cell, BLUE)


def mark_link(cell, external=False):
    """Green font: link to another sheet (red: to another file)."""
    return _font_color(cell, RED if external else GREEN)


def mark_assumption(cell):
    """Yellow fill + blue font: a key assumption the user should review or fill in."""
    cell.fill = PatternFill("solid", fgColor=YELLOW)
    return mark_input(cell)
