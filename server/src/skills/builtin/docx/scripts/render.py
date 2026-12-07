"""Render a .docx / .dotx to page images without Word or LibreOffice, for visual QA.

    python scripts/render.py report.docx                  # render-report/page-01.png ... + report.pdf (approximate)
    python scripts/render.py report.docx --pages 1-3 --grid
    python scripts/render.py report.docx --final          # accept tracked changes in the view (default: markup)
    python scripts/render.py report.docx --no-comments    # hide comment markers and the comment list
    options: -o OUTDIR  --dpi 100  --html (keep the intermediate HTML)

How: the document becomes HTML (styles with inheritance, theme fonts and colours, list numbering,
tables with merged cells, borders, shading and table-style header rows, pictures, text boxes, hyperlinks,
fields' current results, footnotes, tracked changes, comments), headless Chromium lays it out on pages
with each section's page size, margins and columns, then headers and footers (first / even / default,
PAGE and NUMPAGES fields) are stamped onto every page. Prints the PNG paths; look at every one.

Approximate by design - Word's own layout differs in line breaks and page breaks, so page counts can
differ by a little. Fonts that aren't installed are replaced (Latin by a metric-scaled DejaVu, Chinese
by Noto Sans/Serif CJK). Not drawn: charts and SmartArt (grey labelled boxes), equations (plain text),
WordArt and shape geometry (text boxes are drawn as boxes), exact floating-object wrapping (floats
left/right), header watermarks, line numbering, text direction, page borders.

Part of the Ardelva docx skill (Apache-2.0, see LICENSE.txt / NOTICE.txt).
"""

from __future__ import annotations

import argparse
import base64
import colorsys
import html
import json
import math
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from docxmodel import NS, Docx, fmt_num, iter_blocks, local, on, parse_borders, parse_cellmar, parse_ppr, parse_rpr, sect_info, twip_pt, w, wa  # noqa: E402

esc = html.escape
EMU_PX = 9525  # EMU per CSS px
PT_PX = 4 / 3

SANS_CJK = "'Noto Sans CJK SC'"
SERIF_CJK = "'Noto Serif CJK SC'"
CJK_SERIF_NAMES = {"宋体", "simsun", "nsimsun", "新宋体", "仿宋", "fangsong", "仿宋_gb2312", "楷体", "kaiti", "楷体_gb2312",
                   "华文宋体", "华文仿宋", "华文楷体", "stsong", "stfangsong", "stkaiti", "方正小标宋简体", "方正仿宋_gbk",
                   "mingliu", "pmingliu", "新細明體", "細明體", "source han serif sc", "思源宋体", "noto serif cjk sc", "songti sc"}
# installed stand-in and average-width factor for common Latin fonts (keeps line breaks close)
LATIN_SUB = {
    "calibri": ("DejaVu Sans", 0.84), "calibri light": ("DejaVu Sans", 0.82), "arial": ("DejaVu Sans", 0.92),
    "helvetica": ("DejaVu Sans", 0.92), "segoe ui": ("DejaVu Sans", 0.92), "aptos": ("DejaVu Sans", 0.88),
    "verdana": ("DejaVu Sans", 1.0), "tahoma": ("DejaVu Sans", 0.9), "trebuchet ms": ("DejaVu Sans", 0.9),
    "arial narrow": ("DejaVu Sans", 0.76), "times new roman": ("DejaVu Serif", 0.80), "times": ("DejaVu Serif", 0.80),
    "georgia": ("DejaVu Serif", 0.9), "cambria": ("DejaVu Serif", 0.86), "garamond": ("DejaVu Serif", 0.78),
    "book antiqua": ("DejaVu Serif", 0.86), "palatino linotype": ("DejaVu Serif", 0.86),
    "courier new": ("DejaVu Sans Mono", 1.0), "consolas": ("DejaVu Sans Mono", 0.92),
    "menlo": ("DejaVu Sans Mono", 1.0), "monaco": ("DejaVu Sans Mono", 1.0), "sf mono": ("DejaVu Sans Mono", 1.0),
    "courier": ("DejaVu Sans Mono", 1.0), "source code pro": ("DejaVu Sans Mono", 1.0),
}
HIGHLIGHT = {"yellow": "#FFFF00", "green": "#00FF00", "cyan": "#00FFFF", "magenta": "#FF00FF", "blue": "#0000FF", "red": "#FF0000",
             "darkBlue": "#000080", "darkCyan": "#008080", "darkGreen": "#008000", "darkMagenta": "#800080", "darkRed": "#800000",
             "darkYellow": "#808000", "darkGray": "#808080", "lightGray": "#C0C0C0", "black": "#000000", "white": "#FFFFFF"}
BORDER_STYLE = {"single": "solid", "thick": "solid", "double": "double", "dotted": "dotted", "dashed": "dashed",
                "dotDash": "dashed", "dotDotDash": "dashed", "triple": "double", "wave": "solid", "dashSmallGap": "dashed",
                "thinThickSmallGap": "double", "thickThinSmallGap": "double", "thinThickMediumGap": "double"}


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


def tint(hexv, t, shade=False):
    try:
        f = int(t, 16) / 255
    except (TypeError, ValueError):
        return hexv
    r, g, b = (int(hexv[i:i + 2], 16) / 255 for i in (0, 2, 4))
    h, l, s = colorsys.rgb_to_hls(r, g, b)
    l = l * f if shade else l * f + (1 - f)
    r, g, b = colorsys.hls_to_rgb(h, max(0, min(1, l)), s)
    return "%02X%02X%02X" % (round(r * 255), round(g * 255), round(b * 255))


class Renderer:
    def __init__(self, d: Docx, final=False, comments=True):
        self.d, self.final, self.show_comments = d, final, comments
        self.faces = {}
        self.used = set()
        self.fn_refs = []
        self.comment_refs = []
        self.warn = set()
        self.img_n = 0

    # -------------------------------------------------- fonts and colours

    def family(self, rp):
        th = self.d.theme
        latin = rp.get("ascii") or th.font(rp.get("ascii_t")) or rp.get("hansi") or th.font(rp.get("hansi_t")) or th.font("minorHAnsi") or "Calibri"
        ea = rp.get("ea") or th.font(rp.get("ea_t")) or th.font("minorEastAsia") or ""
        names = []
        self.used.update(x for x in (latin, ea) if x)
        ll = latin.lower()
        if ll in LATIN_SUB:
            real, k = LATIN_SUB[ll]
            names.append(self.face(latin, real, k))
        else:
            names.append("'" + latin.replace("'", "") + "'")
        cjk = SERIF_CJK if (ea.lower() in CJK_SERIF_NAMES or ll in CJK_SERIF_NAMES) else SANS_CJK
        if ea:
            names.append("'" + ea.replace("'", "") + "'")
        names += [cjk, "'DejaVu Sans'", "sans-serif"]
        return ",".join(names)

    def face(self, name, real, k):
        key = f"{name}*"
        if key not in self.faces:
            self.faces[key] = "".join(
                f"@font-face{{font-family:'{key}';src:local('{real}{suffix}');font-weight:{wt};font-style:{st};size-adjust:{k * 100:.0f}%;"
                f"unicode-range:U+0000-024F,U+2000-206F,U+20A0-20CF,U+2100-214F;}}"
                for suffix, wt, st in (("", 400, "normal"), (" Bold", 700, "normal"), (" Oblique" if "Serif" not in real else " Italic", 400, "italic"),
                                       (" Bold Oblique" if "Serif" not in real else " Bold Italic", 700, "italic")))
        return f"'{key}'"

    def color(self, rp, key="color"):
        if rp.get("color_theme"):
            base = self.d.theme.color(rp["color_theme"])
            if base:
                return "#" + (tint(base, rp.get("color_tint"), rp.get("color_shade")) if rp.get("color_tint") else base)
        v = rp.get(key)
        if v and v != "auto" and re.fullmatch(r"[0-9A-Fa-f]{6}", v):
            return "#" + v
        return None

    def run_css(self, rp):
        st = [f"font-family:{self.family(rp)}"]
        sz = rp.get("sz", 10)
        if rp.get("valign") in ("superscript", "subscript"):
            st.append(f"font-size:{sz * 0.65:.1f}pt;vertical-align:{'super' if rp['valign'] == 'superscript' else 'sub'}")
        else:
            st.append(f"font-size:{sz:.1f}pt")
        if rp.get("b"):
            st.append("font-weight:700")
        if rp.get("i"):
            st.append("font-style:italic")
        deco = []
        if rp.get("u"):
            deco.append("underline")
        if rp.get("strike") or rp.get("dstrike"):
            deco.append("line-through")
        if deco:
            st.append("text-decoration:" + " ".join(deco))
        c = self.color(rp)
        if c:
            st.append(f"color:{c}")
        if rp.get("highlight") in HIGHLIGHT:
            st.append(f"background:{HIGHLIGHT[rp['highlight']]}")
        elif rp.get("shd") and re.fullmatch(r"[0-9A-Fa-f]{6}", rp["shd"]):
            st.append(f"background:#{rp['shd']}")
        if rp.get("caps"):
            st.append("text-transform:uppercase")
        if rp.get("smallCaps"):
            st.append("font-variant:small-caps")
        if rp.get("spacing"):
            st.append(f"letter-spacing:{rp['spacing']}pt")
        if rp.get("position"):
            st.append(f"position:relative;top:{-rp['position']}pt")
        return ";".join(st)

    # -------------------------------------------------- paragraphs

    def para_props(self, p, tstyle=None):
        ppr_el = p.find(w("pPr"))
        direct = parse_ppr(ppr_el)
        sty = self.d.styles
        spp, srp = sty.para(direct.get("pstyle"))
        pp = dict(sty.pdef)
        rp = dict(sty.rdef)
        if tstyle:
            pp.update(tstyle.get("ppr", {}))
            rp.update(tstyle.get("rpr", {}))
        pp.update(spp)
        rp.update(srp)
        num = None
        nid = direct.get("numId", pp.get("numId"))
        ilvl = direct.get("ilvl", pp.get("ilvl", 0))
        if nid and nid != "0":
            lvl, _ = self.d.numbering.level(nid, ilvl)
            if lvl:
                lp = {k: v for k, v in lvl["ppr"].items() if k in ("left", "hanging", "firstLine", "leftChars", "hangingChars")}
                pp.update(lp)
                num = (nid, ilvl)
        pp.update({k: v for k, v in direct.items() if k not in ("numId", "ilvl")})
        # paragraph mark run properties don't style runs; ignore
        return pp, rp, num

    def para(self, p, tstyle=None, in_cell=False):
        pp, prp, num = self.para_props(p, tstyle)
        cls = ["p"]
        st = []
        before, after = pp.get("before", 0), pp.get("after", 0)
        if pp.get("contextualSpacing"):
            prev = p.getprevious()
            if prev is not None and prev.tag == w("p") and parse_ppr(prev.find(w("pPr"))).get("pstyle") == parse_ppr(p.find(w("pPr"))).get("pstyle"):
                before = 0
            nxt = p.getnext()
            if nxt is not None and nxt.tag == w("p") and parse_ppr(nxt.find(w("pPr"))).get("pstyle") == parse_ppr(p.find(w("pPr"))).get("pstyle"):
                after = 0
        st.append(f"padding-top:{before}pt;padding-bottom:{after}pt")
        sz = prp.get("sz", 10)
        line, rule = pp.get("line"), pp.get("lineRule", "auto")
        if line:
            if rule == "auto":
                st.append(f"line-height:{max(0.5, line / 240) * 1.22:.3f}")
            elif rule == "exact":
                st.append(f"line-height:{line / 20:.1f}pt;max-height:none")
            else:
                st.append(f"line-height:max({line / 20:.1f}pt,{1.22 * sz:.1f}pt)" if line / 20 > sz else "line-height:1.22")
        else:
            st.append("line-height:1.22")
        left = pp.get("left", 0) + pp.get("leftChars", 0) * sz
        right = pp.get("right", 0)
        first = pp.get("firstLine", 0) + pp.get("firstLineChars", 0) * sz
        hang = pp.get("hanging", 0) + pp.get("hangingChars", 0) * sz
        indent = first - hang
        if left:
            st.append(f"padding-left:{left}pt")
        if right:
            st.append(f"padding-right:{right}pt")
        if indent:
            st.append(f"text-indent:{indent}pt")
        jc = pp.get("jc")
        if jc:
            st.append("text-align:" + {"both": "justify", "distribute": "justify", "center": "center", "right": "right", "end": "right"}.get(jc, "left"))
        if pp.get("shd") and re.fullmatch(r"[0-9A-Fa-f]{6}", pp["shd"]):
            st.append(f"background:#{pp['shd']}")
        for side, (val, wpt, col) in (pp.get("pBdr") or {}).items():
            if side in ("top", "bottom", "left", "right"):
                st.append(f"border-{side}:{max(0.5, wpt):.2f}pt {BORDER_STYLE.get(val, 'solid')} {('#' + col) if col and col != 'auto' else '#000'}")
        if pp.get("pageBreakBefore") and not in_cell:
            st.append("break-before:page")
        if pp.get("keepNext"):
            st.append("break-after:avoid")
        if pp.get("keepLines"):
            st.append("break-inside:avoid")
        style_id = pp.get("pstyle") or ""
        if pp.get("outline") is not None and pp["outline"] < 9 or re.match(r"(?i)heading\d|标题", style_id):
            cls.append("h")
        label = ""
        if num:
            text, lvl = self.d.numbering.label(*num)
            if text or lvl:
                lrp = dict(prp)
                lrp.update(lvl.get("rpr", {}) if lvl else {})
                suff = (lvl or {}).get("suff", "tab")
                gap = "&nbsp;" if suff == "space" else ""
                width = f"min-width:{hang}pt;" if (suff == "tab" and hang) else ""
                label = f'<span class="num" style="{width}{self.run_css(lrp)};text-indent:0">{esc(text)}{gap}</span>'
        pieces = self.runs(p, prp)
        segments = pieces.split("\x00PB\x00")
        out = []
        for i, seg in enumerate(segments):
            body = (label if i == 0 else "") + seg
            if not re.sub(r"<[^>]+>", "", body).strip() and "<img" not in body and "class=\"box\"" not in body:
                body += f'<span style="font-size:{sz}pt;font-family:{self.family(prp)}">&#8203;</span>'
            extra = ";break-before:page" if i > 0 else ""
            tabs = ""
            if 'class="tab"' in body and pp.get("tabs"):
                tabs = " data-tabs='" + json.dumps([[v, pos, ld] for v, pos, ld in pp["tabs"] if v != "clear"]) + "'"
            out.append(f'<div class="{" ".join(cls)}"{tabs} style="{";".join(st)}{extra};font-size:{sz}pt">{body}</div>')
        return "".join(out)

    def runs(self, parent, prp, part=None):
        """Inline content of a paragraph (or hyperlink / ins / del / smartTag...)."""
        out = []
        fld = []  # stack of field states: "instr" | "result"
        instr = []
        for el in parent:
            t = local(el)
            if t == "pPr":
                continue
            if t == "r":
                fc = el.find(w("fldChar"))
                if fc is not None:
                    typ = fc.get(w("fldCharType"))
                    if typ == "begin":
                        fld.append("instr")
                        instr.append("")
                    elif typ == "separate" and fld:
                        fld[-1] = "result"
                    elif typ == "end" and fld:
                        fld.pop()
                        instr.pop()
                    continue
                if fld and fld[-1] == "instr":
                    it = el.find(w("instrText"))
                    if it is not None and instr:
                        instr[-1] += it.text or ""
                    continue
                out.append(self.run(el, prp, part))
            elif t == "hyperlink":
                inner = self.runs(el, prp, part)
                rid = el.get(f"{{{NS['r']}}}id")
                href = ""
                if rid:
                    rels = self.d.pkg.rels(part) if part else self.d.rels
                    href = rels.get(rid, ("", "", ""))[1]
                out.append(f'<a href="{esc(href)}">{inner}</a>' if href else inner)
            elif t in ("ins", "moveTo"):
                inner = self.runs(el, prp, part)
                out.append(inner if self.final else f'<span class="ins" title="{esc(el.get(w("author"), ""))}">{inner}</span>')
            elif t in ("del", "moveFrom"):
                if not self.final:
                    out.append(f'<span class="del" title="{esc(el.get(w("author"), ""))}">{self.runs(el, prp, part)}</span>')
            elif t in ("smartTag", "customXml", "fldSimple", "sdtContent", "bdo", "dir"):
                out.append(self.runs(el, prp, part))
            elif t == "sdt":
                c = el.find(w("sdtContent"))
                if c is not None:
                    out.append(self.runs(c, prp, part))
            elif t == "commentRangeStart" and self.show_comments:
                out.append(f'<span class="cmt-s" data-c="{el.get(w("id"))}"></span>')
            elif t == "commentReference" and self.show_comments:
                pass
            elif t == "oMath" or t == "oMathPara":
                txt = "".join(x.text or "" for x in el.iter(f"{{{NS['m']}}}t"))
                out.append(f'<span class="math">{esc(txt)}</span>')
            elif t == "AlternateContent":
                ch = el.find(f"{{{NS['mc']}}}Choice")
                fb = el.find(f"{{{NS['mc']}}}Fallback")
                use = ch if ch is not None else fb
                if use is not None:
                    out.append(self.runs(use, prp, part))
        return "".join(out)

    def run(self, r, prp, part=None):
        rpr_el = r.find(w("rPr"))
        direct = parse_rpr(rpr_el)
        rp = dict(prp)
        if direct.get("rstyle"):
            rp.update(self.d.styles.char(direct["rstyle"]))
        rp.update(direct)
        if rp.get("vanish"):
            return ""
        css = self.run_css(rp)
        out = []
        buf = []

        def flush():
            if buf:
                out.append(f'<span style="{css}">{"".join(buf)}</span>')
                buf.clear()
        for ch in r:
            t = local(ch)
            if t in ("t", "delText"):
                buf.append(esc(ch.text or "").replace("  ", " &nbsp;"))
            elif t == "tab":
                buf.append('<span class="tab">\t</span>')
            elif t == "br":
                typ = ch.get(w("type"))
                if typ == "page":
                    flush()
                    out.append("\x00PB\x00")
                elif typ == "column":
                    buf.append("<br>")
                else:
                    buf.append("<br>")
            elif t == "cr":
                buf.append("<br>")
            elif t in ("noBreakHyphen",):
                buf.append("&#8209;")
            elif t == "softHyphen":
                buf.append("&shy;")
            elif t == "sym":
                c = ch.get(w("char"), "")
                try:
                    code = int(c, 16)
                    buf.append({0xF0FC: "✓", 0xF0FB: "✗", 0xF06C: "●", 0xF0A8: "□", 0xF0FE: "☑", 0xF0A7: "▪"}.get(code, chr(code if code < 0xF000 else code - 0xF000)))
                except ValueError:
                    pass
            elif t in ("drawing", "pict", "object"):
                flush()
                out.append(self.drawing(ch, part))
            elif t == "AlternateContent":
                flush()
                chc = ch.find(f"{{{NS['mc']}}}Choice")
                use = chc if chc is not None else ch.find(f"{{{NS['mc']}}}Fallback")
                if use is not None:
                    for sub in use:
                        if local(sub) in ("drawing", "pict"):
                            out.append(self.drawing(sub, part))
            elif t == "footnoteReference" or t == "endnoteReference":
                self.fn_refs.append(ch.get(w("id")))
                buf.append(f'<sup class="fn">{len(self.fn_refs)}</sup>')
            elif t == "commentReference" and self.show_comments:
                cid = ch.get(w("id"))
                self.comment_refs.append(cid)
                buf.append(f'<sup class="cref">[C{len(self.comment_refs)}]</sup>')
            elif t == "lastRenderedPageBreak":
                pass
        flush()
        return "".join(out)

    # -------------------------------------------------- drawings

    def drawing(self, el, part=None):
        a_ns, wp = NS["a"], NS["wp"]
        anchor = el.find(f"{{{wp}}}anchor")
        inline = el.find(f"{{{wp}}}inline")
        box = anchor if anchor is not None else inline
        cx = cy = None
        if box is not None:
            ext = box.find(f"{{{wp}}}extent")
            if ext is not None:
                cx, cy = int(ext.get("cx", "0")) / EMU_PX, int(ext.get("cy", "0")) / EMU_PX
        style = ""
        if anchor is not None:
            ph = anchor.find(f"{{{wp}}}positionH")
            align = ph.find(f"{{{wp}}}align").text if ph is not None and ph.find(f"{{{wp}}}align") is not None else None
            off = ph.find(f"{{{wp}}}posOffset") if ph is not None else None
            wrap_none = anchor.find(f"{{{wp}}}wrapNone") is not None
            if wrap_none or on_attr(anchor.get("behindDoc")):
                style = "display:block;margin:4pt auto;" if not align else ""
            if align in ("right", "outside") or (off is not None and int(off.text or 0) / EMU_PX > 300):
                style = "float:right;margin:0 0 6pt 10pt;"
            elif align in ("left", "inside") or off is not None:
                style = "float:left;margin:0 10pt 6pt 0;"
            else:
                style = "display:block;margin:4pt auto;"
        blip = el.find(f".//{{{a_ns}}}blip")
        if blip is not None:
            rid = blip.get(f"{{{NS['r']}}}embed") or blip.get(f"{{{NS['r']}}}link")
            data, target = self.d.image(rid, part)
            return self.img(data, target, cx, cy, style, el)
        vimg = el.find(f".//{{{NS['v']}}}imagedata")
        if vimg is not None:
            rid = vimg.get(f"{{{NS['r']}}}id")
            data, target = self.d.image(rid, part)
            shape = vimg.getparent()
            m = re.search(r"width:([\d.]+)pt.*?height:([\d.]+)pt", shape.get("style", "")) if shape is not None else None
            if m:
                cx, cy = float(m.group(1)) * PT_PX, float(m.group(2)) * PT_PX
            return self.img(data, target, cx, cy, style, el)
        txbx = el.find(f".//{{{NS['w']}}}txbxContent")
        if txbx is not None:
            inner = "".join(self.block(b, part=part) for b in iter_blocks(txbx))
            wcss = f"width:{cx:.0f}px;" if cx else ""
            return f'<div class="box" style="{style or "display:block;margin:4pt 0;"}{wcss}">{inner}</div>'
        if el.find(f".//{{{NS['c']}}}chart") is not None:
            self.warn.add("charts are drawn as grey boxes")
            return self.placeholder("chart", cx, cy, style)
        if el.find(f".//{{{a_ns}}}graphicData") is not None and "diagram" in (el.find(f".//{{{a_ns}}}graphicData").get("uri") or ""):
            self.warn.add("SmartArt is drawn as a grey box")
            return self.placeholder("SmartArt", cx, cy, style)
        if box is not None and cx:
            return self.placeholder("shape", cx, cy, style) if cy and cy > 8 else ""
        return ""

    def placeholder(self, label, cx, cy, style):
        return (f'<span class="ph" style="{style}width:{(cx or 200):.0f}px;height:{(cy or 100):.0f}px">{label}</span>')

    def img(self, data, target, cx, cy, style, el):
        if not data:
            return self.placeholder("missing picture", cx, cy, style)
        ext = (target or "").rsplit(".", 1)[-1].lower()
        if ext in ("emf", "wmf"):
            self.warn.add("EMF/WMF pictures are drawn as grey boxes")
            return self.placeholder(f"{ext.upper()} picture", cx, cy, style)
        mime = {"jpg": "jpeg", "jpeg": "jpeg", "png": "png", "gif": "gif", "bmp": "bmp", "svg": "svg+xml", "tif": "tiff", "tiff": "tiff", "webp": "webp"}.get(ext, "png")
        size = (f"width:{cx:.1f}px;" if cx else "") + (f"height:{cy:.1f}px;" if cy else "")
        return f'<img style="{style}{size}" src="data:image/{mime};base64,{base64.b64encode(data).decode()}">'

    # -------------------------------------------------- tables

    def table(self, tbl, part=None):
        tp = tbl.find(w("tblPr"))
        sid = wa(tp.find(w("tblStyle")), "val") if tp is not None else None
        ts = self.d.styles.table(sid)
        look = tp.find(w("tblLook")) if tp is not None else None

        def lk(name, bit):
            if look is None:
                return name in ("firstRow", "firstColumn", "noVBand")
            v = look.get(w(name))
            if v is not None:
                return on_attr(v)
            val = look.get(w("val"))
            return bool(int(val, 16) & bit) if val else False
        first_row, last_row = lk("firstRow", 0x20), lk("lastRow", 0x40)
        first_col, last_col = lk("firstColumn", 0x80), lk("lastColumn", 0x100)
        band_h = not lk("noHBand", 0x200)
        borders = dict(ts["borders"])
        cellmar = {"left": 5.4, "right": 5.4, "top": 0, "bottom": 0}
        cellmar.update(ts["cellmar"])
        if tp is not None:
            borders.update(parse_borders(tp.find(w("tblBorders"))))
            cellmar.update(parse_cellmar(tp.find(w("tblCellMar"))))
        grid = [twip_pt(wa(g, "w")) for g in tbl.findall(f"{w('tblGrid')}/{w('gridCol')}")]
        jc = wa(tp.find(w("jc")), "val") if tp is not None else None
        ind = twip_pt(wa(tp.find(w("tblInd")), "w")) if tp is not None and tp.find(w("tblInd")) is not None else 0
        tw = tp.find(w("tblW")) if tp is not None else None
        width_css = ""
        if tw is not None and wa(tw, "type") == "pct":
            v = wa(tw, "w", "0")
            width_css = f"width:{float(v.rstrip('%')) if v.endswith('%') else int(v) / 50:.0f}%;"
        elif grid:
            width_css = f"width:{sum(grid):.1f}pt;"
        margin = "margin-left:auto;margin-right:auto;" if jc == "center" else ("margin-left:auto;" if jc in ("right", "end") else f"margin-left:{ind}pt;")
        rows = tbl.findall(w("tr"))
        # vMerge -> rowspan
        layout = []
        for tr in rows:
            cells, col = [], 0
            for tc in tr.findall(w("tc")) + [x for sdt in tr.findall(w("sdt")) for x in sdt.iter(w("tc"))]:
                tcp = tc.find(w("tcPr"))
                span = int(wa(tcp.find(w("gridSpan")), "val", "1")) if tcp is not None and tcp.find(w("gridSpan")) is not None else 1
                vm = tcp.find(w("vMerge")) if tcp is not None else None
                vmv = None if vm is None else (wa(vm, "val") or "continue")
                cells.append([tc, col, span, vmv, 1])
                col += span
            layout.append(cells)
        for ri, cells in enumerate(layout):
            for c in cells:
                if c[3] == "restart":
                    n = 1
                    for rj in range(ri + 1, len(layout)):
                        nxt = next((x for x in layout[rj] if x[1] == c[1]), None)
                        if nxt is not None and nxt[3] == "continue":
                            n += 1
                        else:
                            break
                    c[4] = n
        nrows = len(rows)
        ncols = max((c[1] + c[2] for cells in layout for c in cells), default=len(grid))
        out = [f'<table class="tbl" style="{width_css}{margin}">']
        if grid:
            out.append("<colgroup>" + "".join(f'<col style="width:{g:.1f}pt">' for g in grid) + "</colgroup>")
        head_open = False
        body_started = False
        for ri, (tr, cells) in enumerate(zip(rows, layout)):
            trp = tr.find(w("trPr"))
            is_header = trp is not None and on(trp.find(w("tblHeader")))
            if is_header and not body_started and not head_open:
                out.append("<thead>")
                head_open = True
            if not is_header and head_open:
                out.append("</thead><tbody>")
                head_open = False
                body_started = True
            elif not is_header and not body_started:
                out.append("<tbody>")
                body_started = True
            hcss = ""
            if trp is not None and trp.find(w("trHeight")) is not None:
                h = twip_pt(wa(trp.find(w("trHeight")), "val"))
                hcss = f"height:{h}pt;" if h else ""
            cant_split = trp is not None and on(trp.find(w("cantSplit")))
            out.append(f'<tr style="{hcss}{"break-inside:avoid;" if cant_split else ""}">')
            for tc, col, span, vmv, rowspan in cells:
                if vmv == "continue":
                    continue
                conds = []
                if ri == 0 and first_row:
                    conds.append("firstRow")
                elif ri == nrows - 1 and last_row:
                    conds.append("lastRow")
                if col == 0 and first_col:
                    conds.append("firstCol")
                if col + span == ncols and last_col:
                    conds.append("lastCol")
                body_idx = ri - (1 if first_row else 0)
                if band_h and "firstRow" not in conds and "lastRow" not in conds and body_idx >= 0:
                    conds.append("band1Horz" if body_idx % 2 == 0 else "band2Horz")
                cstyle = {"ppr": dict(ts["ppr"]), "rpr": dict(ts["rpr"])}
                shd = ts["shd"]
                cb = {}
                for cnd in ["wholeTable"] + sorted(conds, key=lambda x: ("band" not in x, x)):
                    cd = ts["cond"].get(cnd)
                    if cd:
                        cstyle["ppr"].update(cd["ppr"])
                        cstyle["rpr"].update(cd["rpr"])
                        cb.update(cd["borders"])
                        if cd["shd"]:
                            shd = cd["shd"]
                tcp = tc.find(w("tcPr"))
                st = []
                for side, inner in (("top", "insideH"), ("bottom", "insideH"), ("left", "insideV"), ("right", "insideV")):
                    edge = (side == "top" and ri == 0) or (side == "bottom" and ri + rowspan >= nrows) or \
                           (side == "left" and col == 0) or (side == "right" and col + span >= ncols)
                    b = borders.get(side if edge else inner)
                    if side in cb:
                        b = cb[side]
                    elif (inner in cb) and not edge:
                        b = cb[inner]
                    if tcp is not None and tcp.find(w("tcBorders")) is not None:
                        tb = parse_borders(tcp.find(w("tcBorders")))
                        if side in tb:
                            b = tb[side]
                    if b:
                        val, wpt, colr = b
                        st.append(f"border-{side}:{max(0.5, wpt):.2f}pt {BORDER_STYLE.get(val, 'solid')} {('#' + colr) if colr and colr not in ('auto',) else '#000'}")
                if tcp is not None and tcp.find(w("shd")) is not None:
                    f = wa(tcp.find(w("shd")), "fill")
                    if f and f != "auto":
                        shd = f
                if shd and re.fullmatch(r"[0-9A-Fa-f]{6}", shd):
                    st.append(f"background:#{shd}")
                va = wa(tcp.find(w("vAlign")), "val") if tcp is not None and tcp.find(w("vAlign")) is not None else "top"
                st.append("vertical-align:" + {"center": "middle", "bottom": "bottom"}.get(va, "top"))
                mar = dict(cellmar)
                if tcp is not None:
                    mar.update(parse_cellmar(tcp.find(w("tcMar"))))
                st.append(f"padding:{mar.get('top', 0)}pt {mar.get('right', 5.4)}pt {mar.get('bottom', 0)}pt {mar.get('left', 5.4)}pt")
                inner = "".join(self.block(b, cstyle, part, in_cell=True) for b in iter_blocks(tc))
                attrs = (f' colspan="{span}"' if span > 1 else "") + (f' rowspan="{rowspan}"' if rowspan > 1 else "")
                tag = "td"
                out.append(f'<{tag}{attrs} style="{";".join(st)}">{inner}</{tag}>')
            out.append("</tr>")
        out.append("</thead>" if head_open else "</tbody>")
        out.append("</table>")
        return "".join(out)

    # -------------------------------------------------- blocks, sections, document

    def block(self, el, tstyle=None, part=None, in_cell=False):
        if el.tag == w("p"):
            return self.para(el, tstyle, in_cell)
        if el.tag == w("tbl"):
            return self.table(el, part)
        return ""

    def header_footer(self, rid):
        root, target = self.d.part_xml(rid)
        if root is None:
            return "", target
        return "".join(self.block(b, part=target) for b in iter_blocks(root)), target


def on_attr(v):
    return v is not None and str(v).lower() in ("1", "true", "on")


CSS = """
body{margin:0;color:#000;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.p{margin:0;orphans:2;widows:2;overflow-wrap:anywhere}
.p .tab{display:inline-block;min-width:2.2em;white-space:pre;overflow:hidden;vertical-align:baseline;height:1em}
.p .tab.lead{direction:rtl;text-align:left;letter-spacing:1px}
.num{display:inline-block;white-space:pre}
.tbl{border-collapse:collapse;table-layout:fixed;margin-top:0;margin-bottom:0}
.tbl td{overflow-wrap:anywhere}
thead{display:table-header-group}
img{vertical-align:bottom;max-width:100%}
.box{border:0.75pt solid #888;padding:4pt 6pt;box-sizing:border-box;break-inside:avoid}
.ph{display:inline-flex;align-items:center;justify-content:center;background:#eee;border:1px dashed #999;color:#666;font:11px 'DejaVu Sans',sans-serif;vertical-align:bottom;max-width:100%}
.ins{color:#1a7f37;text-decoration:underline}
.ins span{color:#1a7f37 !important;text-decoration:underline}
.del span{color:#cf222e !important;text-decoration:line-through}
.cref{color:#b54708;font:bold 7pt 'DejaVu Sans',sans-serif}
.fn{font-size:65%}
.math{font-style:italic;font-family:'DejaVu Serif',serif}
.sm{position:absolute;font-size:1px;color:#fff;line-height:1px}
.notes{border-top:0.75pt solid #999;margin-top:12pt;padding-top:6pt;font:9pt 'Noto Sans CJK SC',sans-serif;color:#333}
.notes p{margin:2pt 0}
.notes .cm b{color:#b54708}
a{color:inherit;text-decoration:inherit}
"""


TAB_JS = r"""(deftab) => {
  // lay out tabs like Word: positions are measured from the text column's left edge (pt -> px)
  const PX = 4 / 3, step = (deftab || 36) * PX;
  document.querySelectorAll('.p').forEach(p => {
    const tabsEls = p.querySelectorAll('.tab');
    if (!tabsEls.length) return;
    const stops = JSON.parse(p.dataset.tabs || '[]').map(([v, pos, ld]) => [v, pos * PX, ld]).sort((a, b) => a[1] - b[1]);
    const left = p.getBoundingClientRect().left;
    tabsEls.forEach((t, i) => {
      t.style.minWidth = '0'; t.style.width = '0px'; t.textContent = '';
      const x = t.getBoundingClientRect().left - left;
      let stop = stops.find(s => s[1] > x + 0.5);
      let w;
      if (!stop) { w = step - (x % step); if (w < 2) w += step; stop = ['left', x + w, null]; }
      const cs = getComputedStyle(p), maxX = p.clientWidth - parseFloat(cs.paddingRight);
      w = Math.min(stop[1], maxX) - x;  // Word lets a stop past the margin hang into it; keep it inside
      if (stop[0] === 'right' || stop[0] === 'end' || stop[0] === 'center' || stop[0] === 'decimal') {
        const r = document.createRange();
        r.setStartAfter(t);
        const nxt = tabsEls[i + 1];
        if (nxt) r.setEndBefore(nxt); else r.setEnd(p, p.childNodes.length);
        const rects = [...r.getClientRects()].filter(q => q.width > 0);
        const tw = rects.length ? Math.max(...rects.map(q => q.right)) - Math.min(...rects.map(q => q.left)) : 0;
        w -= (stop[0] === 'center' ? tw / 2 : tw) + 1;
      }
      w = Math.max(w, 1);
      t.style.width = w + 'px';
      const ld = stop[2];
      if (ld && ld !== 'none') {
        t.classList.add('lead');
        t.textContent = ld === 'dot' ? '.'.repeat(400) : ld === 'middleDot' ? '·'.repeat(400) : '';
        if (ld === 'hyphen' || ld === 'underscore' || ld === 'heavy') t.style.borderBottom = '1px solid currentColor';
      }
    });
  });
}"""


def page_label(n, fmt):
    return fmt_num(n, fmt) if fmt else str(n)


def fill_fields(html_text, page, pages, secpages):
    return html_text.replace("\ue001PAGE\ue001", str(page)).replace("\ue001NUMPAGES\ue001", str(pages)).replace("\ue001SECTIONPAGES\ue001", str(secpages))


def mark_fields(root):
    """Replace PAGE / NUMPAGES field results in a header/footer XML tree with placeholders."""
    from lxml import etree
    for p in root.iter(w("p")):
        state, instr, result_runs = None, "", []
        for el in list(p.iter(w("r"))):
            fc = el.find(w("fldChar"))
            if fc is not None:
                typ = fc.get(w("fldCharType"))
                if typ == "begin":
                    state, instr, result_runs = "instr", "", []
                elif typ == "separate":
                    state = "result"
                elif typ == "end":
                    key = instr.strip().split(" ")[0].upper() if instr.strip() else ""
                    if key in ("PAGE", "NUMPAGES", "SECTIONPAGES"):
                        for i, rr in enumerate(result_runs):
                            for t in rr.findall(w("t")):
                                t.text = f"\ue001{key}\ue001" if i == 0 else ""
                        if not result_runs:  # no result run: add one
                            nr = etree.SubElement(p, w("r"))
                            el.addprevious(nr)
                            t = etree.SubElement(nr, w("t"))
                            t.text = f"\ue001{key}\ue001"
                    state = None
                continue
            if state == "instr":
                it = el.find(w("instrText"))
                if it is not None:
                    instr += it.text or ""
            elif state == "result":
                result_runs.append(el)
        for fs in p.iter(w("fldSimple")):
            key = (fs.get(w("instr")) or "").strip().split(" ")[0].upper()
            if key in ("PAGE", "NUMPAGES", "SECTIONPAGES"):
                ts = list(fs.iter(w("t")))
                if ts:
                    ts[0].text = f"\ue001{key}\ue001"
                    for t in ts[1:]:
                        t.text = ""
                else:
                    r = etree.SubElement(fs, w("r"))
                    etree.SubElement(r, w("t")).text = f"\ue001{key}\ue001"


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("docx")
    ap.add_argument("-o", "--out")
    ap.add_argument("--pages", help="e.g. 1-3,6 (default all)")
    ap.add_argument("--dpi", type=int, default=100)
    ap.add_argument("--grid", action="store_true", help="also contact sheets (grid-N.png)")
    ap.add_argument("--final", action="store_true", help="show tracked changes accepted (default: markup)")
    ap.add_argument("--no-comments", action="store_true")
    ap.add_argument("--html", action="store_true", help="keep the intermediate HTML")
    a = ap.parse_args()
    if a.docx.lower().endswith(".doc"):
        sys.exit("legacy .doc can't be read here: ask the user to open it in Word / WPS and save it as .docx")

    d = Docx(a.docx)
    r = Renderer(d, final=a.final, comments=not a.no_comments)
    sections = d.sections()
    infos = []
    prev_refs = {}
    for sp, _ in sections:
        info = sect_info(sp)
        refs = dict(prev_refs)
        refs.update(info["refs"])
        info["refs"] = refs
        prev_refs = refs
        infos.append(info)

    # body html: one block per section with its own named page
    css_pages, body = [], []
    page_names = {}
    for i, ((sp, blocks), info) in enumerate(zip(sections, infos)):
        geo = (round(info["w"], 1), round(info["h"], 1), info["top"], info["right"], info["bottom"], info["left"])
        if geo not in page_names:
            page_names[geo] = f"s{len(page_names)}"
            css_pages.append(f"@page {page_names[geo]} {{size:{info['w']}pt {info['h']}pt;margin:{info['top']}pt {info['right']}pt {info['bottom']}pt {info['left']}pt}}")
        brk = "" if i == 0 or info["type"] == "continuous" else "break-before:page;"
        cols = f"column-count:{info['cols']};column-gap:{info['col_space']}pt;" if info["cols"] > 1 else ""
        content = "".join(r.block(b) for b in blocks)
        width = f"width:{info['w'] - info['left'] - info['right']:.1f}pt;"
        body.append(f'<section style="page:{page_names[geo]};{brk}{cols}{width}"><span class="sm">⟦S{i}⟧</span>{content}</section>')
    notes = []
    if r.fn_refs:
        items = []
        for n, fid in enumerate(r.fn_refs, 1):
            fe = d.footnotes.get(fid)
            txt = "".join(re.sub(r"<[^>]+>", "", r.para(p_)) for p_ in fe.findall(w("p"))) if fe is not None else ""
            items.append(f"<p><sup>{n}</sup> {esc(html.unescape(txt))}</p>")
        notes.append('<div class="notes"><b>Footnotes</b>' + "".join(items) + "</div>")
    if r.comment_refs:
        items = []
        for n, cid in enumerate(r.comment_refs, 1):
            c = d.comments.get(cid, {})
            items.append(f'<p class="cm"><b>[C{n}] {esc(c.get("author", ""))}</b>: {esc(c.get("text", ""))}</p>')
        notes.append('<div class="notes"><b>Comments</b>' + "".join(items) + "</div>")
    if notes:
        body[-1] = body[-1].replace("</section>", "".join(notes) + "</section>")
    default_rp = dict(d.styles.rdef)
    default_rp.update(d.styles.para(None)[1])
    base = f"body{{font-family:{r.family(default_rp)};font-size:{default_rp.get('sz', 10)}pt}}"
    doc_html = ("<!doctype html><html><head><meta charset='utf-8'><style>" + "".join(r.faces.values()) + CSS + base +
                "\n".join(css_pages) + "</style></head><body>" + "".join(body) + "</body></html>")

    stem = os.path.splitext(os.path.basename(a.docx))[0]
    out = a.out or f"render-{stem}"
    os.makedirs(out, exist_ok=True)
    html_path = os.path.abspath(os.path.join(out, "_body.html"))
    with open(html_path, "w", encoding="utf-8") as f:
        f.write(doc_html)
    pdf_body = os.path.abspath(os.path.join(out, "_body.pdf"))

    from playwright.sync_api import sync_playwright
    import pymupdf

    with sync_playwright() as p:
        b = launch(p)
        pg = b.new_page()
        pg.goto("file://" + html_path)
        pg.evaluate("document.fonts.ready")
        pg.evaluate(TAB_JS, d.default_tab)
        pg.pdf(path=pdf_body, prefer_css_page_size=True, print_background=True)
        doc = pymupdf.open(pdf_body)
        n = doc.page_count
        # which section starts on which page
        starts = {}
        for pno in range(n):
            txt = doc[pno].get_text()
            for m in re.finditer(r"⟦S(\d+)⟧", txt):
                starts.setdefault(int(m.group(1)), pno)
        sec_of = []
        cur = 0
        for pno in range(n):
            for s, sp_ in starts.items():
                if sp_ == pno and s > cur:
                    cur = s
            sec_of.append(cur)
        # page numbers
        numbers, counter = [], 0
        for pno in range(n):
            s = sec_of[pno]
            first_of_sec = starts.get(s) == pno
            if first_of_sec and infos[s]["pgStart"] is not None:
                counter = infos[s]["pgStart"]
            else:
                counter += 1
            numbers.append(counter)
        # header / footer bands
        cache = {}
        bands = {"header": [], "footer": []}
        for pno in range(n):
            s = sec_of[pno]
            info = infos[s]
            first_of_sec = starts.get(s) == pno
            kind = "first" if (info["titlePg"] and first_of_sec) else ("even" if d.even_odd and numbers[pno] % 2 == 0 else "default")
            secpages = sum(1 for x in sec_of if x == s)
            for which in ("header", "footer"):
                rid = info["refs"].get((which, kind))
                if rid is None and kind == "even":
                    rid = info["refs"].get((which, "default"))
                if kind == "first" and rid is None:
                    rid = None  # titlePg without a first header: blank
                if rid is None:
                    bands[which].append(None)
                    continue
                if rid not in cache:
                    root, target = d.part_xml(rid)
                    if root is None:
                        cache[rid] = ""
                    else:
                        mark_fields(root)
                        cache[rid] = "".join(r.block(bl, part=target) for bl in iter_blocks(root))
                txt = fill_fields(cache[rid], page_label(numbers[pno], info["pgFmt"]), n, secpages)
                bands[which].append((txt, info))
        band_pdfs = {}
        for which in ("header", "footer"):
            if not any(bands[which]):
                continue
            parts_, pcss = [], {}
            for pno, item in enumerate(bands[which]):
                if item is None:
                    txt, info = "", infos[sec_of[pno]]
                else:
                    txt, info = item
                hgt = max(info["top"] if which == "header" else info["bottom"], 24)
                key = (info["w"], hgt)
                if key not in pcss:
                    pcss[key] = f"b{len(pcss)}"
                dist = info["header"] if which == "header" else info["footer"]
                pad = f"padding:{dist}pt {info['right']}pt 0 {info['left']}pt;justify-content:flex-start" if which == "header" \
                    else f"padding:0 {info['right']}pt {dist}pt {info['left']}pt;justify-content:flex-end"
                parts_.append(f'<div class="band" style="page:{pcss[key]};height:{hgt}pt;{pad}">{txt}</div>')
            css = "".join(f"@page {v}{{size:{k[0]}pt {k[1]}pt;margin:0}}" for k, v in pcss.items())
            band_html = ("<!doctype html><html><head><meta charset='utf-8'><style>" + "".join(r.faces.values()) + CSS + base + css +
                         ".band{box-sizing:border-box;display:flex;flex-direction:column;overflow:hidden;break-after:page}</style></head><body>" +
                         "".join(parts_) + "</body></html>")
            bpath = os.path.abspath(os.path.join(out, f"_{which}.html"))
            with open(bpath, "w", encoding="utf-8") as f:
                f.write(band_html)
            pg.goto("file://" + bpath)
            pg.evaluate("document.fonts.ready")
            pg.evaluate(TAB_JS, d.default_tab)
            bpdf = os.path.abspath(os.path.join(out, f"_{which}.pdf"))
            pg.pdf(path=bpdf, prefer_css_page_size=True, print_background=True)
            band_pdfs[which] = bpdf
            if not a.html:
                os.remove(bpath)
        b.close()

    for which, bpdf in band_pdfs.items():
        bd = pymupdf.open(bpdf)
        for pno in range(min(n, bd.page_count)):
            if bands[which][pno] is None:
                continue
            page = doc[pno]
            br = bd[pno].rect
            rect = pymupdf.Rect(0, 0, br.width, br.height) if which == "header" else \
                pymupdf.Rect(0, page.rect.height - br.height, br.width, page.rect.height)
            page.show_pdf_page(rect, bd, pno, overlay=True)
        bd.close()
        os.remove(bpdf)
    # hide the section markers' text from the final PDF's text layer is not needed (1px white)
    final_pdf = os.path.abspath(os.path.join(out, f"{stem}.pdf"))
    doc.save(final_pdf, garbage=3, deflate=True)
    doc.close()
    os.remove(pdf_body)
    if not a.html:
        os.remove(html_path)

    doc = pymupdf.open(final_pdf)
    sel = parse_ranges(a.pages, doc.page_count)
    digits = max(2, len(str(doc.page_count)))
    paths = []
    for i in sel:
        path = os.path.abspath(os.path.join(out, f"page-{i:0{digits}d}.png"))
        doc[i - 1].get_pixmap(dpi=a.dpi).save(path)
        paths.append(path)
    print("\n".join(paths))
    print(f"{final_pdf}  ({doc.page_count} pages, approximate layout)")
    if a.grid and paths:
        for g in make_grid(paths, [f"page {i}" for i in sel], os.path.join(out, "grid")):
            print(g)
    missing = sorted(r.used - installed_fonts() - {"Symbol", "Wingdings", "Wingdings 2", "Wingdings 3"})
    if missing:
        print("note: fonts not installed here, replaced for the preview: " + ", ".join(missing[:10]))
    for wmsg in sorted(r.warn):
        print("note:", wmsg)


def installed_fonts():
    import subprocess
    try:
        out = subprocess.run(["fc-list", ":", "family"], capture_output=True, text=True).stdout
    except FileNotFoundError:
        return set()
    return {f.strip() for line in out.splitlines() for f in line.split(",")}


def parse_ranges(spec, n):
    if not spec:
        return list(range(1, n + 1))
    out = []
    for part in spec.split(","):
        if "-" in part:
            x, y = part.split("-", 1)
            out += list(range(int(x or 1), int(y or n) + 1))
        elif part.strip():
            out.append(int(part))
    return [i for i in out if 1 <= i <= n]


def make_grid(paths, labels, out_prefix, cols=4, per_sheet=12, tile_w=360):
    from PIL import Image, ImageDraw, ImageFont
    try:
        font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 16)
    except OSError:
        font = ImageFont.load_default()
    sheets = []
    for s in range(0, len(paths), per_sheet):
        chunk = list(zip(paths[s:s + per_sheet], labels[s:s + per_sheet]))
        thumbs = [(Image.open(p).convert("RGB"), lab) for p, lab in chunk]
        thumbs = [(im.resize((tile_w, round(im.height * tile_w / im.width))), lab) for im, lab in thumbs]
        th = max(t.height for t, _ in thumbs)
        c = min(cols, len(thumbs))
        rows = math.ceil(len(thumbs) / c)
        pad, lab_h = 16, 28
        sheet = Image.new("RGB", (c * (tile_w + pad) + pad, rows * (th + lab_h + pad) + pad), "white")
        dr = ImageDraw.Draw(sheet)
        for i, (im, lab) in enumerate(thumbs):
            x = pad + (i % c) * (tile_w + pad)
            y = pad + (i // c) * (th + lab_h + pad)
            sheet.paste(im, (x, y + lab_h))
            dr.rectangle([x - 1, y + lab_h - 1, x + tile_w, y + lab_h + im.height], outline="#999")
            dr.text((x, y + 4), lab, fill="black", font=font)
        name = f"{out_prefix}-{len(sheets) + 1}.png"
        sheet.save(name)
        sheets.append(os.path.abspath(name))
    return sheets


if __name__ == "__main__":
    main()
