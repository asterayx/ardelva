"""Render worksheets to PNG (HTML + headless Chromium) for visual QA, without Excel or LibreOffice.

    python scripts/render.py book.xlsx                     # every sheet -> render-book/sheet-1-<name>.png
    python scripts/render.py book.xlsx --sheet 汇总         # one sheet (name or 1-based number)
    python scripts/render.py book.xlsx --range A1:H40      # a block (default: the used range, max 80 rows x 30 cols)
    python scripts/render.py book.xlsx --formulas          # show formulas instead of values
    python scripts/render.py book.xlsx --all               # the whole used range (up to 1000 rows)
    options: -o OUTDIR  --zoom 1.0

Draws what Excel shows: column widths and row heights, fonts (sizes, bold/italic/underline, colours),
fills, borders, alignment and wrapping, merged cells, number formats, text overflowing into empty
neighbours, gridlines and row/column headings, pictures, and charts as labelled boxes at their
position. Formula cells show their cached value, or the value computed by formula.py when the file
was written by openpyxl (no cache); a cell that could not be computed shows "?" in grey. Numbers too
wide for their column show "#####" exactly like Excel - and are listed.
Not drawn: conditional formatting, data bars / icon sets, sparklines, chart contents, shapes and text
boxes, comments (a red corner marks them), pattern fills other than solid, gradient fills.

Part of the Ardelva xlsx skill (Apache-2.0, see LICENSE.txt / NOTICE.txt).
"""

from __future__ import annotations

import argparse
import base64
import colorsys
import html
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from formula import Model, XLError, col_letter, col_num  # noqa: E402
from numfmt import format_value  # noqa: E402

esc = html.escape
FONT_STACK = "'Noto Sans CJK SC','DejaVu Sans',sans-serif"
SCHEME_ORDER = ["lt1", "dk1", "lt2", "dk2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"]
BORDER_CSS = {"thin": "1px solid", "hair": "1px dotted", "dotted": "1px dotted", "dashed": "1px dashed",
              "mediumDashed": "2px dashed", "dashDot": "1px dashed", "mediumDashDot": "2px dashed",
              "dashDotDot": "1px dashed", "mediumDashDotDot": "2px dashed", "slantDashDot": "2px dashed",
              "medium": "2px solid", "thick": "3px solid", "double": "3px double"}


if os.path.isdir("/opt/pw-browsers"):
    os.environ.setdefault("PLAYWRIGHT_BROWSERS_PATH", "/opt/pw-browsers")


def launch(p):
    # 容器里：不用 Chromium 自己的沙盒，/dev/shm 很小时用磁盘
    args = ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"]
    try:
        return p.chromium.launch(args=args)
    except Exception as first:
        # 浏览器装在别处（环境变量没传进来）：按文件名找。只装了 headless shell 时可执行文件叫 chrome-headless-shell
        for cand in ("/opt/pw-browsers", os.environ.get("PLAYWRIGHT_BROWSERS_PATH", ""), os.path.expanduser("~/.cache/ms-playwright")):
            if not cand or not os.path.isdir(cand):
                continue
            for root, _, files in os.walk(cand):
                for exe in ("chrome-headless-shell", "headless_shell", "chrome", "chromium"):
                    if exe in files:
                        try:
                            return p.chromium.launch(executable_path=os.path.join(root, exe), args=args)
                        except Exception:
                            pass
        raise first


def theme_colors(wb):
    cols = {}
    xml = wb.loaded_theme.decode("utf-8", "replace") if isinstance(wb.loaded_theme, bytes) else (wb.loaded_theme or "")
    if not xml:
        from openpyxl.writer.theme import theme_xml
        xml = theme_xml
    for slot in SCHEME_ORDER:
        m = re.search(rf"<a:{slot}>(.*?)</a:{slot}>", xml, re.S)
        if m:
            v = re.search(r'(?:srgbClr val|lastClr)="([0-9A-Fa-f]{6})"', m.group(1))
            if v:
                cols[slot] = v.group(1).upper()
    cols.setdefault("lt1", "FFFFFF")
    cols.setdefault("dk1", "000000")
    return [cols.get(s, "000000") for s in SCHEME_ORDER]


def tint(hexv, t):
    r, g, b = (int(hexv[i:i + 2], 16) / 255 for i in (0, 2, 4))
    h, l, s = colorsys.rgb_to_hls(r, g, b)
    l = l * (1 + t) if t < 0 else l * (1 - t) + t
    r, g, b = colorsys.hls_to_rgb(h, max(0, min(1, l)), s)
    return "%02X%02X%02X" % (round(r * 255), round(g * 255), round(b * 255))


class Sheet:
    def __init__(self, wb, ws, model, theme, formulas=False, zoom=1.0):
        self.wb, self.ws, self.m, self.theme, self.formulas, self.z = wb, ws, model, theme, formulas, zoom
        self.hashes = []
        self.unknown = 0

    def color(self, c, default=None):
        if c is None:
            return default
        try:
            if c.type == "rgb" and isinstance(c.rgb, str):
                return "#" + c.rgb[-6:]
            if c.type == "theme" and c.theme is not None:
                base = self.theme[c.theme] if c.theme < len(self.theme) else "000000"
                return "#" + (tint(base, c.tint) if c.tint else base)
            if c.type == "indexed" and c.indexed is not None:
                from openpyxl.styles.colors import COLOR_INDEX
                if c.indexed == 64:
                    return default
                if c.indexed < len(COLOR_INDEX):
                    return "#" + COLOR_INDEX[c.indexed][-6:]
        except Exception:
            pass
        return default

    def col_px(self, c):
        dim = self.ws.column_dimensions.get(col_letter(c))
        if dim is not None and dim.hidden:
            return 0
        w = dim.width if dim is not None and dim.width else (self.ws.sheet_format.defaultColWidth or 8.43)
        if dim is not None and dim.customWidth is False and not dim.width:
            w = self.ws.sheet_format.defaultColWidth or 8.43
        return round((w * 7 + 5) * self.z)

    def row_px(self, r):
        dim = self.ws.row_dimensions.get(r)
        if dim is not None and dim.hidden:
            return 0
        h = dim.height if dim is not None and dim.height else (self.ws.sheet_format.defaultRowHeight or 15)
        return round(h * 4 / 3 * self.z)

    def value(self, cell):
        """(display text, is_number, color override, unknown)"""
        v = cell.value
        if cell.data_type == "f":
            if self.formulas:
                return str(v if isinstance(v, str) else getattr(v, "text", v)), False, None, False
            key = (self.ws.title, cell.row, cell.column)
            cached = self.m.cached[self.ws.title].cell(cell.row, cell.column).value if self.m.cached is not None else None
            if cached is not None:
                v = cached
            else:
                if key not in self.m.values:
                    try:
                        self.m.eval_cell(key)
                    except Exception:
                        pass
                st = self.m.status.get(key, "")
                if st not in ("ok", "error"):
                    self.unknown += 1
                    return "?", False, None, True
                v = self.m.values.get(key)
        if isinstance(v, XLError):
            return v.code, False, None, False
        if cell.data_type == "e":
            return str(v), False, None, False
        if v is None:
            return "", False, None, False
        if isinstance(v, bool):
            return ("TRUE" if v else "FALSE"), False, None, False
        txt, col = format_value(v, cell.number_format)
        isnum = isinstance(v, (int, float)) or hasattr(v, "year")
        return txt, isnum, col, False

    def html(self, r1, c1, r2, c2):
        ws = self.ws
        merged, covered = {}, set()
        for rng in ws.merged_cells.ranges:
            if rng.max_row < r1 or rng.min_row > r2 or rng.max_col < c1 or rng.min_col > c2:
                continue
            merged[(rng.min_row, rng.min_col)] = (min(rng.max_row, r2) - rng.min_row + 1, min(rng.max_col, c2) - rng.min_col + 1)
            for r in range(rng.min_row, rng.max_row + 1):
                for c in range(rng.min_col, rng.max_col + 1):
                    if (r, c) != (rng.min_row, rng.min_col):
                        covered.add((r, c))
        grid = ws.sheet_view.showGridLines is not False
        widths = [self.col_px(c) for c in range(c1, c2 + 1)]
        head_w = round(40 * self.z)
        out = [f'<table class="sheet{"" if grid else " nogrid"}" style="width:{sum(widths) + head_w}px"><colgroup><col style="width:{head_w}px">']
        out += [f'<col style="width:{w}px">' for w in widths]
        out.append('</colgroup><tr class="hd" style="height:%dpx"><th></th>' % round(20 * self.z))
        for i, c in enumerate(range(c1, c2 + 1)):
            out.append(f'<th style="{"display:none" if not widths[i] else ""}">{col_letter(c)}</th>')
        out.append("</tr>")
        cells = ws._cells
        for r in range(r1, r2 + 1):
            h = self.row_px(r)
            if not h:
                continue
            out.append(f'<tr style="height:{h}px"><th class="rh">{r}</th>')
            for i, c in enumerate(range(c1, c2 + 1)):
                if (r, c) in covered:
                    continue
                if not widths[i]:
                    out.append('<td style="display:none"></td>')
                    continue
                cell = cells.get((r, c))
                span = merged.get((r, c))
                attrs = f' rowspan="{span[0]}" colspan="{span[1]}"' if span else ""
                if cell is None:
                    out.append(f"<td{attrs}></td>")
                    continue
                out.append(self.td(cell, attrs, widths, i, span, grid))
            out.append("</tr>")
        out.append("</table>")
        return "".join(out)

    def td(self, cell, attrs, widths, i, span, grid):
        txt, isnum, numcol, unknown = self.value(cell)
        st = []
        f = cell.font
        if f is not None:
            if f.name:
                st.append(f"font-family:'{f.name}',{FONT_STACK}")
            if f.sz:
                st.append(f"font-size:{float(f.sz) * 4 / 3 * self.z:.1f}px")
            if f.b:
                st.append("font-weight:700")
            if f.i:
                st.append("font-style:italic")
            deco = []
            if f.u:
                deco.append("underline")
            if f.strike:
                deco.append("line-through")
            if deco:
                st.append("text-decoration:" + " ".join(deco))
            col = self.color(f.color)
            if col:
                st.append(f"color:{col}")
        if numcol:
            st.append(f"color:{numcol}")
        fill = cell.fill
        if fill is not None and fill.fill_type == "solid":
            bg = self.color(fill.fgColor) or self.color(fill.start_color)
            if bg:
                st.append(f"background:{bg}")
        elif fill is not None and fill.fill_type not in (None, "none") and getattr(fill, "fgColor", None) is not None:
            bg = self.color(fill.fgColor)
            if bg:
                st.append(f"background:{bg}")
        b = cell.border
        if b is not None:
            for side in ("left", "right", "top", "bottom"):
                s = getattr(b, side)
                if s is not None and s.style:
                    st.append(f"border-{side}:{BORDER_CSS.get(s.style, '1px solid')} {self.color(s.color, '#000')}")
        al = cell.alignment
        hz = al.horizontal if al is not None else None
        if hz in (None, "general"):
            hz = "right" if isnum else ("center" if txt in ("TRUE", "FALSE") or txt.startswith("#") else "left")
        if hz in ("centerContinuous", "distributed", "justify", "fill"):
            hz = {"centerContinuous": "center", "distributed": "justify", "fill": "left"}.get(hz, hz)
        st.append(f"text-align:{hz}")
        vt = (al.vertical if al is not None else None) or "bottom"
        st.append("vertical-align:" + {"center": "middle", "top": "top", "bottom": "bottom", "justify": "middle", "distributed": "middle"}.get(vt, "bottom"))
        wrap = bool(al is not None and al.wrap_text)
        if al is not None and al.indent:
            st.append(f"padding-{'right' if hz == 'right' else 'left'}:{2 + al.indent * 9 * self.z:.0f}px")
        if al is not None and al.textRotation:
            st.append("writing-mode:vertical-rl" if al.textRotation == 255 else "")
        if wrap:
            st.append("white-space:pre-wrap;word-break:break-all")
        cls = []
        avail = sum(widths[i:i + (span[1] if span else 1)]) - 6
        if isnum and not wrap and txt and self.too_wide(txt, f, avail):
            self.hashes.append(cell.coordinate)
            txt = "#" * max(1, int(avail / (7 * self.z)))
        if unknown:
            cls.append("unk")
        if cell.comment is not None:
            cls.append("cmt")
        inner = esc(txt)
        if not wrap and not isnum and txt and hz == "left":
            inner = f'<span class="ov">{inner}</span>'  # text runs on into empty cells, like Excel
            cls.append("ovc")
        c = f' class="{" ".join(cls)}"' if cls else ""
        return f'<td{attrs}{c} style="{";".join(x for x in st if x)}">{inner}</td>'

    def too_wide(self, txt, font, avail):
        size = (float(font.sz) if font is not None and font.sz else 11) * 4 / 3 * self.z
        w = sum(1.0 if ord(ch) > 0x2E80 else 0.28 if ch in ".,:;()'!| " else 0.5 for ch in txt) * size
        if font is not None and font.b:
            w *= 1.07
        return w > avail

    def drawings(self, r1, c1):
        """Pictures and chart boxes, absolutely positioned over the table -> (html, right, bottom)."""
        out = []
        self.extent = (0, 0)
        x0 = round(40 * self.z)
        y0 = round(20 * self.z)
        col_x = {}
        acc = x0
        for c in range(c1, c1 + 200):
            col_x[c] = acc
            acc += self.col_px(c)
        row_y = {}
        acc = y0
        for r in range(r1, r1 + 2000):
            row_y[r] = acc
            acc += self.row_px(r)
        emu = 9525 / self.z

        def pos(anchor):
            try:
                fr = anchor._from
                x = col_x.get(fr.col + 1, None)
                y = row_y.get(fr.row + 1, None)
                if x is None or y is None:
                    return None
                x += fr.colOff / emu
                y += fr.rowOff / emu
                if hasattr(anchor, "to") and anchor.to is not None:
                    to = anchor.to
                    x2 = col_x.get(to.col + 1, x) + to.colOff / emu
                    y2 = row_y.get(to.row + 1, y) + to.rowOff / emu
                    return x, y, max(10, x2 - x), max(10, y2 - y)
                ext = getattr(anchor, "ext", None)
                if ext is not None:
                    return x, y, ext.width / emu if hasattr(ext, "width") else ext.cx / emu, ext.height / emu if hasattr(ext, "height") else ext.cy / emu
            except Exception:
                return None
            return None
        for img in getattr(self.ws, "_images", []):
            p = pos(img.anchor) if not isinstance(img.anchor, str) else None
            if isinstance(img.anchor, str):
                m = re.match(r"([A-Z]+)(\d+)", img.anchor)
                p = (col_x.get(col_num(m.group(1)), x0), row_y.get(int(m.group(2)), y0), img.width * self.z, img.height * self.z) if m else None
            if not p:
                continue
            try:
                data = img._data()
                fmt = (img.format or "png").lower()
                out.append(f'<img style="position:absolute;left:{p[0]:.0f}px;top:{p[1]:.0f}px;width:{p[2]:.0f}px;height:{p[3]:.0f}px" '
                           f'src="data:image/{fmt};base64,{base64.b64encode(data).decode()}">')
                self.extent = (max(self.extent[0], p[0] + p[2]), max(self.extent[1], p[1] + p[3]))
            except Exception:
                pass
        for ch in getattr(self.ws, "_charts", []):
            anchor = ch.anchor
            if isinstance(anchor, str):
                m = re.match(r"([A-Z]+)(\d+)", anchor)
                p = (col_x.get(col_num(m.group(1)), x0), row_y.get(int(m.group(2)), y0), (ch.width or 15) * 37.8 * self.z, (ch.height or 7.5) * 37.8 * self.z) if m else None
            else:
                p = pos(anchor)
            if not p:
                continue
            title = ""
            try:
                if ch.title and ch.title.tx and ch.title.tx.rich:
                    title = "".join(r.t for para in ch.title.tx.rich.p for r in (para.r or []))
            except Exception:
                pass
            kind = type(ch).__name__.replace("Chart", "").lower() or "chart"
            nser = len(getattr(ch, "series", []) or [])
            self.extent = (max(self.extent[0], p[0] + p[2]), max(self.extent[1], p[1] + p[3]))
            out.append(f'<div class="chart" style="left:{p[0]:.0f}px;top:{p[1]:.0f}px;width:{p[2]:.0f}px;height:{p[3]:.0f}px">'
                       f'<b>{esc(title) or "(untitled chart)"}</b><br>{kind} chart · {nser} series<br><small>contents not drawn</small></div>')
        return "".join(out)


CSS = """
body{margin:0;background:#fff;font-family:%s}
.wrap{position:relative;display:inline-block;padding:0}
table.sheet{border-collapse:collapse;table-layout:fixed;font-size:14.7px;color:#000}
table.sheet td{padding:0 3px;overflow:hidden;white-space:nowrap;line-height:1.15;%s}
table.sheet td.ovc{overflow:visible}
table.nogrid td{border-color:transparent}
table.sheet td .ov{position:relative;z-index:1}
table.sheet th{background:#f3f3f3;color:#555;font:12px %s;font-weight:400;border:1px solid #d4d4d4;text-align:center;padding:0}
table.sheet th.rh{text-align:center}
td.unk{color:#999 !important;font-style:italic}
td.cmt{position:relative}
td.cmt::after{content:"";position:absolute;right:0;top:0;border-left:7px solid transparent;border-top:7px solid #e03131}
.chart{position:absolute;border:1.5px dashed #7a8794;background:rgba(240,244,248,.92);font:13px %s;color:#334;
  display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;z-index:2}
.title{font:600 14px %s;color:#333;margin:0 0 6px 2px}
"""


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("xlsx")
    ap.add_argument("-o", "--out")
    ap.add_argument("--sheet", action="append", help="sheet name or number (repeatable)")
    ap.add_argument("--range", help="e.g. A1:H40")
    ap.add_argument("--formulas", action="store_true")
    ap.add_argument("--all", action="store_true", help="whole used range (up to 1000 rows x 60 cols)")
    ap.add_argument("--zoom", type=float, default=1.0)
    a = ap.parse_args()
    if a.xlsx.lower().endswith(".xls"):
        sys.exit("legacy .xls: ask the user to save it as .xlsx")

    m = Model(a.xlsx)
    wb = m.wb
    theme = theme_colors(wb)
    sheets = wb.worksheets
    if a.sheet:
        pick = []
        for s in a.sheet:
            pick.append(sheets[int(s) - 1] if s.isdigit() and int(s) <= len(sheets) else wb[s])
        sheets = pick
    stem = os.path.splitext(os.path.basename(a.xlsx))[0]
    out = a.out or f"render-{stem}"
    os.makedirs(out, exist_ok=True)
    pages, notes = [], []
    for ws in sheets:
        idx = wb.worksheets.index(ws) + 1
        if a.range:
            mm = re.match(r"([A-Za-z]+)(\d+):([A-Za-z]+)(\d+)", a.range)
            r1, c1, r2, c2 = int(mm.group(2)), col_num(mm.group(1)), int(mm.group(4)), col_num(mm.group(3))
        else:
            r1, c1 = 1, 1
            r2, c2 = m.bounds(ws.title)
            for img in list(getattr(ws, "_images", [])) + list(getattr(ws, "_charts", [])):
                try:
                    to = getattr(img.anchor, "to", None) or img.anchor._from
                    r2, c2 = max(r2, to.row + 2), max(c2, to.col + 2)
                except Exception:
                    pass
            lim_r, lim_c = (1000, 60) if a.all else (80, 30)
            if r2 > lim_r or c2 > lim_c:
                notes.append(f"{ws.title}: used range is {col_letter(c2)}{r2}; drawn A1:{col_letter(min(c2, lim_c))}{min(r2, lim_r)} (use --range or --all)")
            r2, c2 = min(r2, lim_r), min(c2, lim_c)
        sh = Sheet(wb, ws, m, theme, a.formulas, a.zoom)
        draw = sh.drawings(r1, c1) if (r1, c1) == (1, 1) and not a.range else ""
        if draw:  # grow the drawn range so pictures and charts sit on the grid
            need_w, need_h = sh.extent
            while c2 < 60 and 40 * a.zoom + sum(sh.col_px(c) for c in range(c1, c2 + 1)) < need_w:
                c2 += 1
            while r2 < 1000 and 20 * a.zoom + sum(sh.row_px(r) for r in range(r1, r2 + 1)) < need_h:
                r2 += 1
        body = sh.html(r1, c1, r2, c2)
        state = "" if ws.sheet_state == "visible" else f" ({ws.sheet_state})"
        pages.append((idx, ws.title, f'<div class="page" id="p{idx}"><div class="title">{esc(ws.title)}{state}</div>'
                                     f'<div class="wrap">{body}{draw}</div></div>'))
        if sh.hashes:
            notes.append(f"{ws.title}: number too wide for its column, shows ##### in Excel: {', '.join(sh.hashes[:12])}"
                         + (" ..." if len(sh.hashes) > 12 else ""))
        if sh.unknown:
            notes.append(f"{ws.title}: {sh.unknown} formula cells could not be computed here (shown as ?); run check_formulas.py")
    grid_css = "border:1px solid #e1e1e1"
    css = CSS % (FONT_STACK, grid_css, FONT_STACK, FONT_STACK, FONT_STACK)
    doc = f"<!doctype html><html><head><meta charset='utf-8'><style>{css}</style></head><body>" + \
          "".join(f'<div style="padding:10px;display:inline-block">{h}</div><br>' for _, _, h in pages) + "</body></html>"
    page_path = os.path.abspath(os.path.join(out, "_render.html"))
    with open(page_path, "w", encoding="utf-8") as fh:
        fh.write(doc)
    from playwright.sync_api import sync_playwright
    paths = []
    with sync_playwright() as p:
        b = launch(p)
        pg = b.new_page(viewport={"width": 1400, "height": 900}, device_scale_factor=1)
        pg.goto("file://" + page_path)
        pg.evaluate("document.fonts.ready")
        for idx, title, _ in pages:
            safe = re.sub(r"[^\w一-鿿-]+", "_", title)[:40]
            path = os.path.abspath(os.path.join(out, f"sheet-{idx}-{safe}.png"))
            pg.locator(f"#p{idx}").screenshot(path=path)
            paths.append(path)
        b.close()
    os.remove(page_path)
    print("\n".join(paths))
    for n in notes:
        print("note:", n)


if __name__ == "__main__":
    main()
