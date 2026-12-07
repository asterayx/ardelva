"""Render a .pptx / .potx to PNG images without PowerPoint or LibreOffice, for visual QA.

    python scripts/render.py deck.pptx                    # every slide -> render-deck/slide-01.png ...
    python scripts/render.py deck.pptx --slides 2,5-7     # only these slides (after fixing them)
    python scripts/render.py deck.pptx --grid             # also a labeled contact sheet (grid-1.png, 12 per sheet)
    python scripts/render.py template.potx --layouts      # every layout, placeholders outlined and labeled
    python scripts/render.py deck.pptx --slides 3 --boxes # outline every shape box (shows text spilling out)
    options: -o OUTDIR  --width 1600  --cols N

Each slide becomes HTML (absolutely positioned shapes, theme colors resolved through the master's
color map, inherited placeholder positions and text styles, backgrounds, pictures with cropping,
tables with an approximation of the built-in table styles, simple bar / column / line / pie charts
drawn from the chart's cached values) and is screenshotted by Playwright's headless Chromium.
Prints the absolute PNG paths; look at every one.

Approximate by design. Not drawn: SmartArt, OLE objects, video (grey boxes with a label), effects
(shadows, glow, 3D, reflections), most preset geometries beyond rectangles, rounded rectangles,
ellipses, triangles, arrows, chevrons and similar polygons (others draw as their bounding box),
custom geometry (bounding box), pattern fills (solid), chart types other than bar / column / line /
pie / doughnut (a box with the chart title), EMF/WMF pictures (grey box). Fonts that are not
installed are replaced by an installed one scaled to the same average width, so line breaks are
close but not exact; check_deck.py flags the text that is tight.

Part of the Ardelva pptx skill (Apache-2.0, see LICENSE.txt / NOTICE.txt).
"""

from __future__ import annotations

import argparse
import base64
import html
import io
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from deckmodel import (  # noqa: E402
    A, EMU_PER_PT, NS, R, Color, Deck, Fill, font_index, parse_fill, parse_line,
)
from lxml import etree  # noqa: E402

esc = html.escape


def parse_ranges(spec, n):
    if not spec:
        return list(range(1, n + 1))
    out = []
    for part in spec.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            a, b = part.split("-", 1)
            out += list(range(int(a), int(b) + 1))
        else:
            out.append(int(part))
    return [i for i in out if 1 <= i <= n]


class Renderer:
    def __init__(self, deck: Deck, width_px: int):
        self.deck = deck
        self.W = width_px
        self.k = width_px / deck.width  # px per EMU
        self.font_faces = {}
        self.fi = font_index()

    def px(self, emu):
        return emu * self.k

    def pt(self, pt):
        return pt * EMU_PER_PT * self.k

    # ------------------------------------------------ fonts

    def family_stack(self, latin, ea):
        names = []
        for fam in (latin, ea):
            if not fam:
                continue
            real, scale, exact = self.fi.resolve(fam)
            if exact:
                names += [fam, real]
            else:
                names.append(fam)
                if abs(scale - 1) > 0.01:
                    names.append(self.scaled_face(fam, real, scale))
                else:
                    names.append(real)
        names += ["Noto Sans CJK SC", "Source Han Sans SC", "WenQuanYi Zen Hei", "DejaVu Sans", "sans-serif"]
        seen, out = set(), []
        for n in names:
            if n and n.lower() not in seen:
                seen.add(n.lower())
                out.append(n if n in ("sans-serif", "serif") else "'%s'" % n.replace("'", "").replace('"', ""))
        return ",".join(out)

    def scaled_face(self, fam, real, scale):
        """@font-face for a missing font: an installed one at the same average Latin width (size-adjust)."""
        key = f"{fam}__w"
        if key not in self.font_faces:
            rules = []
            for bold in (False, True):
                entry = self.fi.find(real, bold, False) or self.fi.find(real)
                if not entry:
                    continue
                rules.append('@font-face{font-family:"%s";src:url("file://%s");font-weight:%s;size-adjust:%.1f%%;'
                             'unicode-range:U+0000-024F,U+2000-206F,U+20A0-20CF,U+2100-214F;}'
                             % (key, entry[0], "700" if bold else "400", scale * 100))
            self.font_faces[key] = "".join(rules)
        return key

    # ------------------------------------------------ fills

    def fill_css(self, f: Fill | None):
        if f is None or f.kind in ("none", "group"):
            return ""
        if f.kind == "solid" and f.color:
            return f"background:{f.color.css()};"
        if f.kind == "gradient" and f.stops:
            stops = ",".join(f"{c.css()} {pos * 100:.1f}%" for pos, c in f.stops)
            if f.radial:
                return f"background:radial-gradient(circle,{stops});"
            return f"background:linear-gradient({(f.angle + 90) % 360:.1f}deg,{stops});"
        if f.kind == "image" and f.image:
            uri = self.data_uri(*f.image)
            if uri:
                return f"background:url('{uri}') center/100% 100% no-repeat;"
        return ""

    def data_uri(self, blob, ctype):
        ctype = (ctype or "").lower()
        if ctype in ("image/png", "image/jpeg", "image/gif", "image/svg+xml", "image/webp", "image/bmp"):
            return f"data:{ctype};base64,{base64.b64encode(blob).decode()}"
        if ctype in ("image/tiff",):
            try:
                from PIL import Image
                buf = io.BytesIO()
                Image.open(io.BytesIO(blob)).save(buf, "PNG")
                return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()
            except Exception:
                return None
        return None  # emf / wmf / unknown

    # ------------------------------------------------ geometry

    POLYS = {
        "triangle": "50% 0,100% 100%,0 100%", "rtTriangle": "0 0,100% 100%,0 100%", "diamond": "50% 0,100% 50%,50% 100%,0 50%",
        "parallelogram": "25% 0,100% 0,75% 100%,0 100%", "trapezoid": "25% 0,75% 0,100% 100%,0 100%",
        "pentagon": "50% 0,100% 38%,82% 100%,18% 100%,0 38%", "hexagon": "25% 0,75% 0,100% 50%,75% 100%,25% 100%,0 50%",
        "octagon": "29% 0,71% 0,100% 29%,100% 71%,71% 100%,29% 100%,0 71%,0 29%",
        "homePlate": "0 0,80% 0,100% 50%,80% 100%,0 100%", "chevron": "0 0,80% 0,100% 50%,80% 100%,0 100%,20% 50%",
        "rightArrow": "0 25%,70% 25%,70% 0,100% 50%,70% 100%,70% 75%,0 75%", "leftArrow": "30% 0,30% 25%,100% 25%,100% 75%,30% 75%,30% 100%,0 50%",
        "upArrow": "50% 0,100% 30%,75% 30%,75% 100%,25% 100%,25% 30%,0 30%", "downArrow": "25% 0,75% 0,75% 70%,100% 70%,50% 100%,0 70%,25% 70%",
        "plus": "33% 0,67% 0,67% 33%,100% 33%,100% 67%,67% 67%,67% 100%,33% 100%,33% 67%,0 67%,0 33%,33% 33%",
        "star5": "50% 0,61% 35%,98% 35%,68% 57%,79% 91%,50% 70%,21% 91%,32% 57%,2% 35%,39% 35%",
    }

    def geom_css(self, it):
        g = it.geom
        if g == "ellipse" or g == "flowChartConnector":
            return "border-radius:50%;"
        if g in ("roundRect", "flowChartAlternateProcess"):
            r = it.adj.get("adj", 16667) / 100000 * min(self.px(it.w), self.px(it.h))
            return f"border-radius:{r:.1f}px;"
        if g in ("round2SameRect",):
            r = it.adj.get("adj1", 16667) / 100000 * min(self.px(it.w), self.px(it.h))
            return f"border-radius:{r:.1f}px {r:.1f}px 0 0;"
        if g in self.POLYS:
            return f"clip-path:polygon({self.POLYS[g]});"
        return ""

    def box_style(self, it, extra=""):
        x, y, w, h = self.px(it.x), self.px(it.y), self.px(it.w), self.px(it.h)
        tr = []
        if it.rot:
            tr.append(f"rotate({it.rot:.2f}deg)")
        if it.kind in ("pic", "shape", "line") and (it.flip_h or it.flip_v):
            tr.append(f"scale({-1 if it.flip_h else 1},{-1 if it.flip_v else 1})")
        t = f"transform:{' '.join(tr)};" if tr else ""
        return f"left:{x:.2f}px;top:{y:.2f}px;width:{w:.2f}px;height:{h:.2f}px;{t}{extra}"

    def line_css(self, ln):
        if ln is None or ln.color is None:
            return ""
        w = max(self.px(ln.width_emu), 0.75)
        style = "solid" if ln.dash in ("solid", "unset") else ("dotted" if "Dot" in ln.dash or ln.dash == "dot" else "dashed")
        return f"outline:{w:.2f}px {style} {ln.color.css()};outline-offset:-{w / 2:.2f}px;"

    # ------------------------------------------------ text

    def text_html(self, tb, scale=1.0, override=None):
        """Paragraphs of a TextBody. override: dict(color=Color, bold=bool) for table-style text."""
        out = []
        fs = tb.font_scale * scale
        for i, p in enumerate(tb.paras):
            maxsz = max([r.size for r in p.runs if r.text] or [p.end_size]) * fs
            kind, val = p.line_spacing
            lh = f"{1.2 * val * (1 - tb.line_reduction):.3f}" if kind == "pct" else f"{self.pt(val):.2f}px"
            bef = (p.space_before[1] * maxsz if p.space_before[0] == "pct" else p.space_before[1]) if i else 0
            aft = p.space_after[1] * maxsz if p.space_after[0] == "pct" else p.space_after[1]
            align = {"l": "left", "ctr": "center", "r": "right", "just": "justify", "dist": "justify"}.get(p.align, "left")
            style = (f"margin:{self.pt(bef):.2f}px 0 {self.pt(aft):.2f}px 0;padding-left:{self.px(p.marL):.2f}px;"
                     f"text-indent:{self.px(p.indent):.2f}px;text-align:{align};line-height:{lh};")
            inner = []
            if p.bullet and p.text.strip():
                r0 = next((r for r in p.runs if r.text.strip()), p.runs[0])
                col = (p.bullet_color or (override or {}).get("color") or r0.color or Color("000000")).css()
                bsz = r0.size * fs * p.bullet_size
                bw = max(-self.px(p.indent), 0)
                fam = self.family_stack(p.bullet_font if p.bullet_font and not p.bullet_font.startswith("+") else r0.font, r0.font_ea)
                inner.append(f'<span style="display:inline-block;text-indent:0;min-width:{bw:.2f}px;font-size:{self.pt(bsz):.2f}px;'
                             f'color:{col};font-family:{fam}">{esc(p.bullet)}</span>')
            if not any(r.text for r in p.runs if not r.is_break):
                fam = self.family_stack(p.runs[0].font if p.runs else "", "")
                inner.append(f'<span style="font-size:{self.pt(p.end_size * fs):.2f}px;font-family:{fam}">&#8203;</span>')
            for r in p.runs:
                if r.is_break:
                    inner.append("<br>")
                    continue
                if not r.text:
                    continue
                color = r.color
                bold = r.bold
                if override:
                    if not r.explicit_color and override.get("color"):
                        color = override["color"]
                    bold = bold or override.get("bold", False)
                deco = []
                if r.underline:
                    deco.append("underline")
                if r.strike:
                    deco.append("line-through")
                size = r.size * fs
                va = ""
                if r.baseline:
                    va = f"vertical-align:{'super' if r.baseline > 0 else 'sub'};"
                    size *= 0.7
                inner.append(
                    f'<span style="font-size:{self.pt(size):.2f}px;font-family:{self.family_stack(r.font, r.font_ea)};'
                    f'font-weight:{700 if bold else 400};font-style:{"italic" if r.italic else "normal"};'
                    f'color:{(color or Color("000000")).css()};{"text-decoration:" + " ".join(deco) + ";" if deco else ""}{va}">'
                    f"{esc(r.text)}</span>")
            out.append(f'<p style="{style}">{"".join(inner)}</p>')
        return "".join(out)

    def text_box(self, tb, extra_style="", override=None, grow=False):
        l, t, r, b = (self.px(v) for v in tb.insets)
        just = {"t": "flex-start", "ctr": "center", "b": "flex-end", "just": "center", "dist": "center"}.get(tb.anchor, "flex-start")
        ws = "white-space:pre-wrap;overflow-wrap:break-word;" if tb.wrap else "white-space:pre;"
        vert = "writing-mode:vertical-rl;" if tb.vertical else ""
        return (f'<div class="tx" style="padding:{t:.2f}px {r:.2f}px {b:.2f}px {l:.2f}px;justify-content:{just};{ws}{vert}{extra_style}">'
                f"{self.text_html(tb, override=override)}</div>")

    # ------------------------------------------------ items

    def item_html(self, view, it, layout_mode=False):
        if it.kind == "line":
            return self.line_html(it)
        if it.kind == "pic":
            return self.pic_html(it)
        if it.kind == "table":
            return self.table_html(view, it)
        if it.kind == "chart":
            return self.chart_html(view, it)
        if it.kind == "graphic":
            label = {"smartart": "SmartArt (not rendered)", "ole": "Embedded object (not rendered)"}.get(it.geom, "Graphic (not rendered)")
            return self.missing_box(it, label)
        # shape / text
        fill = self.fill_css(it.fill)
        border = self.line_css(it.line)
        geom = self.geom_css(it)
        has_text = it.text is not None and it.text.has_text()
        is_ph = it.ph_type is not None
        if layout_mode and is_ph:
            label = f"{it.ph_type} idx={it.ph_idx} · {it.name}"
            body = self.text_box(it.text, "opacity:.55;") if it.text is not None else ""
            return (f'<div class="sh" style="{self.box_style(it, fill + geom)}outline:1.5px dashed #E8467C;outline-offset:-1px;">{body}'
                    f'<span class="phl">{esc(label)}</span></div>')
        if not has_text and not fill and not border:
            return ""
        txt = ""
        style_extra = fill + geom + border
        if has_text:
            grow = it.text.autofit == "shape"
            txt = self.text_box(it.text)
            if grow:
                bs = self.box_style(it, style_extra).replace(f"height:{self.px(it.h):.2f}px;", f"min-height:{self.px(it.h):.2f}px;")
                return f'<div class="sh" data-name="{esc(it.name)}" style="{bs}">{txt}</div>'
        return f'<div class="sh" data-name="{esc(it.name)}" style="{self.box_style(it, style_extra)}">{txt}</div>'

    def missing_box(self, it, label):
        return (f'<div class="sh" style="{self.box_style(it)}background:repeating-linear-gradient(45deg,#eee,#eee 10px,#f7f7f7 10px,#f7f7f7 20px);'
                f'outline:1px solid #bbb;display:flex;align-items:center;justify-content:center;font:14px sans-serif;color:#666">{esc(label)}</div>')

    def line_html(self, it):
        ln = it.line
        if ln is None or ln.color is None:
            return ""
        w, h = self.px(it.w), self.px(it.h)
        sw = max(self.px(ln.width_emu), 0.75)
        x1, y1, x2, y2 = (w, 0, 0, h) if it.flip_h != it.flip_v else (0, 0, w, h)
        dash = "" if ln.dash in ("solid", "unset") else f' stroke-dasharray="{sw * 3:.1f},{sw * 2:.1f}"'
        pad = sw + 2
        tr = f"transform:rotate({it.rot:.2f}deg);" if it.rot else ""
        return (f'<svg class="sh" style="left:{self.px(it.x) - pad:.2f}px;top:{self.px(it.y) - pad:.2f}px;width:{w + 2 * pad:.2f}px;height:{h + 2 * pad:.2f}px;{tr}overflow:visible">'
                f'<line x1="{x1 + pad:.2f}" y1="{y1 + pad:.2f}" x2="{x2 + pad:.2f}" y2="{y2 + pad:.2f}" stroke="{ln.color.css()}" stroke-width="{sw:.2f}"{dash}/></svg>')

    def pic_html(self, it):
        if not it.image:
            return self.missing_box(it, "Picture (missing)")
        uri = self.data_uri(*it.image)
        if not uri:
            return self.missing_box(it, f"Picture ({it.image[1].split('/')[-1]}, not rendered)")
        l, t, r, b = it.crop
        w, h = self.px(it.w), self.px(it.h)
        iw = w / max(1e-6, 1 - l - r)
        ih = h / max(1e-6, 1 - t - b)
        geom = self.geom_css(it)
        border = self.line_css(it.line)
        return (f'<div class="sh" style="{self.box_style(it, geom + border)}overflow:hidden">'
                f'<img src="{uri}" style="position:absolute;left:{-l * iw:.2f}px;top:{-t * ih:.2f}px;width:{iw:.2f}px;height:{ih:.2f}px"></div>')

    # ------------------------------------------------ tables

    def table_style(self, view, tbl):
        """Approximate the table style: regions -> (fill Color|None, text Color|None, bold)."""
        tblPr = tbl.find(A + "tblPr")
        sid = tblPr.findtext(A + "tableStyleId") if tblPr is not None else None
        sid = (sid or "").strip().upper()
        known = {
            "{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}": "accent1", "{21E4AEA4-8DFA-4A89-87EB-49C32662AFE8}": "accent2",
            "{F5AB1C69-6EDB-4FF4-983F-18BD219EF322}": "accent3", "{00A15C55-8517-42AA-B614-E9B94910E393}": "accent4",
            "{7DF18680-E054-41AD-8BC1-D1AEF772440D}": "accent5", "{93296810-A885-4BE3-A3E7-6D5BEEA58F35}": "accent6",
            "{073A0DAA-6AF3-43AB-8588-CEC1D06C72B9}": "dk1",
        }
        if sid in ("{2D5ABB26-0587-4C30-8999-92F81FD0307C}", "{5940675A-B579-460E-94D1-54222C63F5DA}"):
            grid = sid.startswith("{5940")
            return {"grid": Color("000000") if grid else None, "whole": None, "band": None, "head": None}
        # a custom style defined in the deck
        custom = self.custom_table_style(view, sid)
        if custom:
            return custom
        slot = known.get(sid, "accent1")
        base = view.cc.theme.colors.get(slot, "4472C4")
        from deckmodel import _apply_mods
        tint = lambda v: Color(_apply_mods(base, [etree.fromstring(f'<a:tint xmlns:a="{NS["a"]}" val="{v}"/>')])[0])
        lt1 = Color(view.cc.theme.colors.get("lt1", "FFFFFF"))
        return {"grid": lt1, "whole": tint(20000), "band": tint(40000), "head": (Color(base), lt1, True)}

    def custom_table_style(self, view, sid):
        try:
            prs_part = self.deck.prs.part
            ts_part = next(r.target_part for r in prs_part.rels.values() if r.reltype.endswith("/tableStyles"))
            root = etree.fromstring(ts_part.blob)
        except Exception:
            return None
        st = next((s for s in root.findall(A + "tblStyle") if s.get("styleId", "").upper() == sid), None)
        if st is None:
            return None

        def region(name):
            r = st.find(A + name)
            if r is None:
                return None, None, False
            fill = r.find(f"{A}tcStyle/{A}fill")
            fc = view.cc.color(fill.find(A + "solidFill")) if fill is not None and fill.find(A + "solidFill") is not None else None
            tx = r.find(A + "tcTxStyle")
            tc = None
            if tx is not None:
                for ch in tx:
                    if etree.QName(ch).localname in ("schemeClr", "srgbClr", "sysClr", "prstClr"):
                        tc = view.cc.color(ch)
            return fc, tc, (tx is not None and tx.get("b") == "on")
        whole = region("wholeTbl")
        band = region("band1H")
        head = region("firstRow")
        return {"grid": None, "whole": whole[0], "band": band[0], "head": head if head[0] or head[1] else None, "whole_text": whole[1]}

    def table_html(self, view, it):
        gf = it.el
        tbl = gf.find(f"{A}graphic/{A}graphicData/{A}tbl")
        if tbl is None:
            return self.missing_box(it, "Table")
        tblPr = tbl.find(A + "tblPr")
        flag = lambda k: tblPr is not None and tblPr.get(k) in ("1", "true")
        st = self.table_style(view, tbl)
        cols = [self.px(int(g.get("w", "0"))) for g in tbl.findall(f"{A}tblGrid/{A}gridCol")]
        rows_html = []
        for ri, tr in enumerate(tbl.findall(A + "tr")):
            cells = []
            for ci, tc in enumerate(tr.findall(A + "tc")):
                if tc.get("hMerge") in ("1", "true") or tc.get("vMerge") in ("1", "true"):
                    continue
                tcPr = tc.find(A + "tcPr")
                f = parse_fill(tcPr, view.cc, it.part) if tcPr is not None else None
                override = None
                fill = f.color if f is not None and f.kind == "solid" else None
                if f is None:
                    is_head = ri == 0 and flag("firstRow") and st.get("head")
                    if is_head:
                        fill, tcol, bold = st["head"]
                        override = {"color": tcol, "bold": bold}
                    else:
                        banded = flag("bandRow") and st.get("band") and ((ri - (1 if flag("firstRow") else 0)) % 2 == 0)
                        fill = st["band"] if banded else st.get("whole")
                        if st.get("whole_text"):
                            override = {"color": st["whole_text"]}
                borders = []
                for side, tag in (("left", "lnL"), ("right", "lnR"), ("top", "lnT"), ("bottom", "lnB")):
                    ln = parse_line(tcPr.find(A + tag), view.cc) if tcPr is not None else None
                    if ln is not None and ln.color is not None:
                        borders.append(f"border-{side}:{max(self.px(ln.width_emu), 0.75):.2f}px solid {ln.color.css()};")
                    elif ln is None and st.get("grid"):
                        borders.append(f"border-{side}:1px solid {st['grid'].css()};")
                tb = view.cell_text(tc)
                span = ""
                if tc.get("gridSpan"):
                    span += f' colspan="{tc.get("gridSpan")}"'
                if tc.get("rowSpan"):
                    span += f' rowspan="{tc.get("rowSpan")}"'
                va = {"t": "top", "ctr": "middle", "b": "bottom"}.get(tb.anchor, "top")
                l, t, r, b = (self.px(v) for v in tb.insets)
                cells.append(f'<td{span} style="vertical-align:{va};padding:{t:.1f}px {r:.1f}px {b:.1f}px {l:.1f}px;'
                             f'{"background:" + fill.css() + ";" if fill else ""}{"".join(borders)}">{self.text_html(tb, override=override)}</td>')
            rows_html.append(f'<tr style="height:{self.px(int(tr.get("h", "0"))):.2f}px">{"".join(cells)}</tr>')
        colgroup = "".join(f'<col style="width:{w:.2f}px">' for w in cols)
        return (f'<div class="sh" style="{self.box_style(it)}height:auto;"><table style="width:{sum(cols):.2f}px">'
                f"<colgroup>{colgroup}</colgroup>{''.join(rows_html)}</table></div>")

    # ------------------------------------------------ charts

    def chart_html(self, view, it):
        try:
            rid = it.el.find(f"{A}graphic/{A}graphicData/{{{NS['c']}}}chart").get(R + "id")
            chart = it.part.related_part(rid).chart
        except Exception:
            return self.missing_box(it, "Chart (not readable)")
        w, h = self.px(it.w), self.px(it.h)
        try:
            svg = self.chart_svg(view, chart, w, h)
        except Exception:  # unusual chart XML: fall back to a labeled box
            svg = None
        if svg is None:
            title = self.chart_title(chart) or ""
            kind = str(chart.chart_type).split(" ")[0]
            return self.missing_box(it, f"Chart: {title} ({kind}, not drawn)" if title else f"Chart ({kind}, not drawn)")
        return f'<div class="sh" style="{self.box_style(it)}">{svg}</div>'

    @staticmethod
    def chart_title(chart):
        try:
            if chart.has_title and chart.chart_title.has_text_frame and chart.chart_title.text_frame.text.strip():
                return chart.chart_title.text_frame.text.strip()
        except Exception:
            pass
        try:
            c = chart._chartSpace.chart
            auto_del = c.find("{%s}autoTitleDeleted" % NS["c"])
            if chart.has_title and len(list(chart.plots[0].series)) == 1 and not (auto_del is not None and auto_del.get("val") in ("1", "true")):
                return chart.plots[0].series[0].name
        except Exception:
            pass
        return None

    def chart_svg(self, view, chart, W, H):
        C = "{%s}" % NS["c"]
        plots = list(chart.plots)
        if not plots:
            return None
        plot = plots[0]
        pname = plot.__class__.__name__
        if pname not in ("BarPlot", "LinePlot", "PiePlot", "DoughnutPlot"):
            return None
        cats = [str(c) for c in plot.categories]
        series = []
        accents = [view.cc.theme.colors[f"accent{i}"] for i in range(1, 7)]
        for i, s in enumerate(plot.series):
            sp = s._element.find(C + "spPr")
            col = None
            if sp is not None:
                f = parse_fill(sp, view.cc, None)
                if f is not None and f.color is not None:
                    col = f.color.css()
                if col is None and sp.find(A + "ln") is not None:
                    ln = parse_line(sp.find(A + "ln"), view.cc)
                    if ln is not None and ln.color is not None:
                        col = ln.color.css()
            series.append((s.name or f"Series {i + 1}", [v if v is not None else 0 for v in s.values], col or "#" + accents[i % 6], s))
        fsz = 10.0
        try:
            if chart.font.size:
                fsz = chart.font.size.pt
        except Exception:
            pass
        fpx = self.pt(fsz)
        txt_col = Color(view.cc.theme.colors.get("dk1", "000000"))
        tcol = txt_col.css()
        out = [f'<svg width="{W:.1f}" height="{H:.1f}" style="overflow:visible;font-family:{self.family_stack(view.theme.fonts["minor"]["latin"], view.theme.fonts["minor"]["ea"])}">']
        title = self.chart_title(chart)
        top = 6
        if title:
            out.append(f'<text x="{W / 2:.1f}" y="{fpx * 1.6 + 4:.1f}" font-size="{fpx * 1.4:.1f}" text-anchor="middle" fill="{tcol}">{esc(title)}</text>')
            top = fpx * 2.4 + 8
        legend = chart.has_legend and (len(series) > 1 or pname in ("PiePlot", "DoughnutPlot"))
        bottom = H - (fpx * 2.2 if legend else 6)
        show_vals = False
        try:
            show_vals = plot.has_data_labels and plot.data_labels.show_value is not False
        except Exception:
            pass

        def fmt(v):
            if abs(v) >= 1000 or float(v).is_integer():
                return f"{v:,.0f}"
            return f"{v:,.2f}".rstrip("0").rstrip(".")

        if pname in ("PiePlot", "DoughnutPlot"):
            vals = series[0][1] if series else []
            total = sum(v for v in vals if v > 0) or 1
            cx, cy = W / 2, (top + bottom) / 2
            r = max(10, min(W, bottom - top) / 2 - 8)
            a0 = -math.pi / 2
            for i, v in enumerate(vals):
                frac = max(v, 0) / total
                a1 = a0 + frac * 2 * math.pi
                col = "#" + accents[i % 6]
                big = 1 if frac > 0.5 else 0
                x0, y0 = cx + r * math.cos(a0), cy + r * math.sin(a0)
                x1, y1 = cx + r * math.cos(a1), cy + r * math.sin(a1)
                if frac >= 0.9999:
                    out.append(f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="{r:.1f}" fill="{col}"/>')
                else:
                    out.append(f'<path d="M{cx:.1f},{cy:.1f} L{x0:.1f},{y0:.1f} A{r:.1f},{r:.1f} 0 {big} 1 {x1:.1f},{y1:.1f} Z" fill="{col}" stroke="#fff" stroke-width="1"/>')
                if show_vals and frac > 0.03:
                    am = (a0 + a1) / 2
                    out.append(f'<text x="{cx + r * 0.65 * math.cos(am):.1f}" y="{cy + r * 0.65 * math.sin(am) + fpx / 3:.1f}" font-size="{fpx:.1f}" text-anchor="middle" fill="#fff">{fmt(v)}</text>')
                a0 = a1
            if pname == "DoughnutPlot":
                bg = view.background()
                out.append(f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="{r * 0.5:.1f}" fill="{bg.color.css() if bg.color else "#fff"}"/>')
            if legend:
                out.append(self.legend_svg([(c, "#" + accents[i % 6]) for i, c in enumerate(cats)], W, H, fpx, tcol))
            out.append("</svg>")
            return "".join(out)

        horizontal = pname == "BarPlot" and (plot._element.find(C + "barDir") is not None and plot._element.find(C + "barDir").get("val") == "bar")
        grouping = plot._element.find(C + "grouping")
        grouping = grouping.get("val") if grouping is not None else "clustered"
        stacked = grouping in ("stacked", "percentStacked")
        n = max([len(cats)] + [len(s[1]) for s in series])
        if pname == "BarPlot" and stacked:
            vmax = max([sum(max(s[1][i], 0) for s in series if i < len(s[1])) for i in range(n)] + [0])
            vmin = min([sum(min(s[1][i], 0) for s in series if i < len(s[1])) for i in range(n)] + [0])
            if grouping == "percentStacked":
                vmax, vmin = 100, 0
        else:
            allv = [v for s in series for v in s[1]] or [0]
            vmax, vmin = max(allv + [0]), min(allv + [0])
        step = self.nice_step((vmax - vmin) or 1)
        vmax = math.ceil(vmax / step) * step if vmax > 0 else 0
        vmin = math.floor(vmin / step) * step if vmin < 0 else 0
        span = (vmax - vmin) or 1
        cat_label_w = max([len(c) for c in cats] + [1]) * fpx * 0.6 if horizontal else 0
        val_label_w = max(len(fmt(vmax)), len(fmt(vmin))) * fpx * 0.6 + 8
        left = 8 + (cat_label_w + 6 if horizontal else val_label_w)
        right = W - 10
        pb = bottom - (fpx * 1.8 if not horizontal else fpx * 1.8)
        pt = top + 4
        grid_col = "#D9D9D9"
        ticks = int(round(span / step))
        for t in range(ticks + 1):
            v = vmin + t * step
            if horizontal:
                x = left + (v - vmin) / span * (right - left)
                out.append(f'<line x1="{x:.1f}" y1="{pt:.1f}" x2="{x:.1f}" y2="{pb:.1f}" stroke="{grid_col}" stroke-width="1"/>')
                out.append(f'<text x="{x:.1f}" y="{pb + fpx * 1.3:.1f}" font-size="{fpx:.1f}" text-anchor="middle" fill="{tcol}">{fmt(v)}</text>')
            else:
                y = pb - (v - vmin) / span * (pb - pt)
                out.append(f'<line x1="{left:.1f}" y1="{y:.1f}" x2="{right:.1f}" y2="{y:.1f}" stroke="{grid_col}" stroke-width="1"/>')
                out.append(f'<text x="{left - 6:.1f}" y="{y + fpx / 3:.1f}" font-size="{fpx:.1f}" text-anchor="end" fill="{tcol}">{fmt(v)}</text>')
        band = ((pb - pt) if horizontal else (right - left)) / max(n, 1)
        zero = (left + (0 - vmin) / span * (right - left)) if horizontal else (pb - (0 - vmin) / span * (pb - pt))
        for i in range(n):
            c0 = (pt if horizontal else left) + i * band
            label = cats[i] if i < len(cats) else ""
            if horizontal:
                out.append(f'<text x="{left - 6:.1f}" y="{c0 + band / 2 + fpx / 3:.1f}" font-size="{fpx:.1f}" text-anchor="end" fill="{tcol}">{esc(label)}</text>')
            else:
                out.append(f'<text x="{c0 + band / 2:.1f}" y="{pb + fpx * 1.3:.1f}" font-size="{fpx:.1f}" text-anchor="middle" fill="{tcol}">{esc(label)}</text>')
        if pname == "BarPlot":
            gap = 1.5
            try:
                gw = plot._element.find(C + "gapWidth")
                gap = int(gw.get("val", "150")) / 100 if gw is not None else 1.5
            except Exception:
                pass
            k = 1 if stacked else max(len(series), 1)
            bw = band / (k + gap)
            for i in range(n):
                c0 = (pt if horizontal else left) + i * band + bw * gap / 2
                pos_acc, neg_acc = 0.0, 0.0
                total = sum(abs(s[1][i]) for s in series if i < len(s[1])) or 1
                for si, (name, vals, col, _) in enumerate(series):
                    if i >= len(vals):
                        continue
                    v = vals[i]
                    if grouping == "percentStacked":
                        v = v / total * 100
                    if stacked:
                        base = pos_acc if v >= 0 else neg_acc
                        a, b = base, base + v
                        if v >= 0:
                            pos_acc = b
                        else:
                            neg_acc = b
                        off = 0
                    else:
                        a, b = 0, v
                        off = si * bw
                    if horizontal:
                        x0 = left + (min(a, b) - vmin) / span * (right - left)
                        x1 = left + (max(a, b) - vmin) / span * (right - left)
                        out.append(f'<rect x="{x0:.1f}" y="{c0 + off:.1f}" width="{max(x1 - x0, 0):.1f}" height="{bw:.1f}" fill="{col}"/>')
                        if show_vals:
                            if stacked:
                                out.append(f'<text x="{(x0 + x1) / 2:.1f}" y="{c0 + off + bw / 2 + fpx / 3:.1f}" font-size="{fpx:.1f}" text-anchor="middle" fill="#fff">{fmt(vals[i])}</text>')
                            else:
                                out.append(f'<text x="{x1 + 4:.1f}" y="{c0 + off + bw / 2 + fpx / 3:.1f}" font-size="{fpx:.1f}" fill="{tcol}">{fmt(vals[i])}</text>')
                    else:
                        y0 = pb - (max(a, b) - vmin) / span * (pb - pt)
                        y1 = pb - (min(a, b) - vmin) / span * (pb - pt)
                        out.append(f'<rect x="{c0 + off:.1f}" y="{y0:.1f}" width="{bw:.1f}" height="{max(y1 - y0, 0):.1f}" fill="{col}"/>')
                        if show_vals:
                            ty = (y0 + y1) / 2 + fpx / 3 if stacked else y0 - 4
                            fill = "#fff" if stacked else tcol
                            out.append(f'<text x="{c0 + off + bw / 2:.1f}" y="{ty:.1f}" font-size="{fpx:.1f}" text-anchor="middle" fill="{fill}">{fmt(vals[i])}</text>')
        else:  # line
            for name, vals, col, _ in series:
                ptsl = []
                for i, v in enumerate(vals):
                    x = left + (i + 0.5) * band
                    y = pb - (v - vmin) / span * (pb - pt)
                    ptsl.append((x, y, v))
                out.append(f'<polyline points="{" ".join(f"{x:.1f},{y:.1f}" for x, y, _ in ptsl)}" fill="none" stroke="{col}" stroke-width="{max(2, fpx / 5):.1f}"/>')
                for x, y, v in ptsl:
                    out.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="{max(2.5, fpx / 4):.1f}" fill="{col}"/>')
                    if show_vals:
                        out.append(f'<text x="{x:.1f}" y="{y - 7:.1f}" font-size="{fpx:.1f}" text-anchor="middle" fill="{tcol}">{fmt(v)}</text>')
        axis = (f'<line x1="{left:.1f}" y1="{pt:.1f}" x2="{left:.1f}" y2="{pb:.1f}" stroke="#BFBFBF"/>' if horizontal
                else f'<line x1="{left:.1f}" y1="{zero:.1f}" x2="{right:.1f}" y2="{zero:.1f}" stroke="#BFBFBF"/>')
        out.append(axis)
        if legend:
            out.append(self.legend_svg([(s[0], s[2]) for s in series], W, H, fpx, tcol))
        out.append("</svg>")
        return "".join(out)

    @staticmethod
    def nice_step(span):
        raw = span / 5
        mag = 10 ** math.floor(math.log10(raw))
        for m in (1, 2, 2.5, 5, 10):
            if raw <= m * mag:
                return m * mag
        return 10 * mag

    @staticmethod
    def legend_svg(entries, W, H, fpx, tcol):
        widths = [fpx * 1.4 + len(str(n)) * fpx * 0.62 + fpx for n, _ in entries]
        x = max(4, (W - sum(widths)) / 2)
        y = H - fpx * 0.8
        out = []
        for (name, col), w in zip(entries, widths):
            out.append(f'<rect x="{x:.1f}" y="{y - fpx * 0.8:.1f}" width="{fpx * 0.8:.1f}" height="{fpx * 0.8:.1f}" fill="{col}"/>')
            out.append(f'<text x="{x + fpx * 1.2:.1f}" y="{y:.1f}" font-size="{fpx:.1f}" fill="{tcol}">{esc(str(name))}</text>')
            x += w
        return "".join(out)

    # ------------------------------------------------ slides

    def slide_html(self, view, key, layout_mode=False):
        H = round(self.deck.height * self.k)
        bg = self.fill_css(view.background()) or "background:#fff;"
        body = "".join(self.item_html(view, it, layout_mode) for it in view.items())
        return f'<div class="slide" id="{key}" style="width:{self.W}px;height:{H}px;{bg}">{body}</div>'

    def page(self, slides_html):
        css = ("*{box-sizing:border-box}body{margin:0;background:#888}"
               ".slide{position:relative;overflow:hidden;margin:0 0 20px 0}"
               ".sh{position:absolute;transform-origin:50% 50%}"
               ".tx{position:absolute;inset:0;display:flex;flex-direction:column;overflow:visible}"
               ".tx p{margin:0}"
               "table{border-collapse:collapse;table-layout:fixed}td{overflow:visible}"
               ".phl{position:absolute;left:2px;top:2px;font:600 22px sans-serif;color:#fff;background:#E8467C;padding:1px 5px;border-radius:3px;white-space:nowrap}")
        return (f"<!DOCTYPE html><html><head><meta charset='utf-8'><style>{''.join(self.font_faces.values())}{css}</style></head>"
                f"<body>{''.join(slides_html)}</body></html>")


def make_grid(paths, labels, out_prefix, cols=4, per_sheet=12, tile_w=400):
    from PIL import Image, ImageDraw, ImageFont

    fi = font_index()
    entry = fi.find(fi.resolve("Noto Sans CJK SC")[0]) or fi.find(fi.resolve("DejaVu Sans")[0])
    font = ImageFont.truetype(entry[0], 16, index=entry[1]) if entry else ImageFont.load_default()
    sheets = []
    for s in range(0, len(paths), per_sheet):
        chunk = list(zip(paths[s:s + per_sheet], labels[s:s + per_sheet]))
        thumbs = []
        for p, lab in chunk:
            im = Image.open(p).convert("RGB")
            im = im.resize((tile_w, round(im.height * tile_w / im.width)))
            thumbs.append((im, lab))
        th = max(t.height for t, _ in thumbs)
        c = min(cols, len(thumbs))
        rows = math.ceil(len(thumbs) / c)
        pad, lab_h = 16, 28
        sheet = Image.new("RGB", (c * (tile_w + pad) + pad, rows * (th + lab_h + pad) + pad), "white")
        d = ImageDraw.Draw(sheet)
        for i, (im, lab) in enumerate(thumbs):
            x = pad + (i % c) * (tile_w + pad)
            y = pad + (i // c) * (th + lab_h + pad)
            sheet.paste(im, (x, y + lab_h))
            d.rectangle([x - 1, y + lab_h - 1, x + tile_w, y + lab_h + im.height], outline="#999")
            d.text((x, y + 4), lab[:48], fill="black", font=font)
        name = f"{out_prefix}-{len(sheets) + 1}.png"
        sheet.save(name)
        sheets.append(os.path.abspath(name))
    return sheets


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


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("deck")
    ap.add_argument("-o", "--out", help="output folder (default render-<deck name>)")
    ap.add_argument("--slides", help="e.g. 1,3,5-7 (default all)")
    ap.add_argument("--width", type=int, default=1600, help="image width in px (default 1600)")
    ap.add_argument("--grid", action="store_true", help="also write labeled contact sheets (grid-N.png)")
    ap.add_argument("--layouts", action="store_true", help="render the slide layouts (placeholders outlined) instead of slides")
    ap.add_argument("--boxes", action="store_true", help="outline every shape's box to see text overflowing its box")
    ap.add_argument("--cols", type=int, default=0, help="grid columns (default 4; 3 for --layouts)")
    a = ap.parse_args()

    deck = Deck(a.deck)
    stem = os.path.splitext(os.path.basename(a.deck))[0]
    out = a.out or f"render-{stem}" + ("-layouts" if a.layouts else "")
    os.makedirs(out, exist_ok=True)
    r = Renderer(deck, a.width)
    if a.layouts:
        views = deck.layouts()
        picks = list(range(1, len(views) + 1))
        labels = {i: f"L{i}: {v.name}" for i, v in enumerate(views, 1)}
        prefix = "layout"
    else:
        views = deck.slides()
        if not views:
            sys.exit(f"{a.deck} has no slides. To see its layouts: python render.py {a.deck} --layouts")
        picks = parse_ranges(a.slides, len(views))
        labels = {i: f"{i}: {v.name}" for i, v in enumerate(views, 1)}
        prefix = "slide"
    digits = max(2, len(str(len(views))))
    htmls, warnings = [], []
    for i in picks:
        try:
            htmls.append(r.slide_html(views[i - 1], f"s{i}", layout_mode=a.layouts))
        except Exception as e:
            warnings.append(f"{prefix} {i}: could not be rendered ({type(e).__name__}: {e})")
            htmls.append(f'<div class="slide" id="s{i}" style="width:{a.width}px;height:{deck.height * r.k:.0f}px;background:#fff;'
                         f'font:24px sans-serif;padding:40px">Render failed: {esc(str(e))}</div>')
    page = os.path.abspath(os.path.join(out, "_render.html"))
    html_page = r.page(htmls)
    if a.boxes:
        html_page = html_page.replace("<body>", "<body class='boxes'>").replace("</style>", ".boxes .sh{box-shadow:inset 0 0 0 1.5px rgba(232,70,124,.75)}</style>", 1)
    with open(page, "w", encoding="utf-8") as f:
        f.write(html_page)
    from playwright.sync_api import sync_playwright

    paths = []
    with sync_playwright() as p:
        b = launch(p)
        pg = b.new_page(viewport={"width": a.width, "height": 900})
        pg.goto("file://" + page)
        pg.evaluate("document.fonts.ready")
        for i in picks:
            path = os.path.abspath(os.path.join(out, f"{prefix}-{i:0{digits}d}.png"))
            pg.locator(f"#s{i}").screenshot(path=path)
            paths.append(path)
        b.close()
    os.remove(page)
    for w in warnings:
        print("warning:", w, file=sys.stderr)
    print("\n".join(paths))
    if a.grid or a.layouts:
        cols = a.cols if a.cols else (3 if a.layouts else 4)
        for g in make_grid(paths, [labels[i] for i in picks], os.path.join(out, "grid"), cols=cols, tile_w=520 if a.layouts else 400):
            print(g)


if __name__ == "__main__":
    main()
