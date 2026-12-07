"""Shared reader for check_deck.py and render.py: resolves what PowerPoint would show.

Not a full OOXML renderer. It flattens each slide (plus the non-placeholder shapes of its
layout and master) into Items with absolute positions in EMU, resolved fills and lines,
and text whose size, font, color, bullets and spacing are looked up through the same
inheritance chain PowerPoint uses (run -> paragraph -> shape list style -> layout
placeholder -> master placeholder -> master text styles -> presentation defaults).
Theme colors are resolved through the master's color map. Also measures text with the
fonts installed here (PIL), standing in metric-compatible or width-scaled fallbacks for
fonts that are not installed.

Part of the Ardelva pptx skill (Apache-2.0, see LICENSE.txt / NOTICE.txt).
"""

from __future__ import annotations

import colorsys
import copy
import io
import os
import re
import subprocess
import zipfile
from dataclasses import dataclass, field
from functools import lru_cache

from lxml import etree

NS = {
    "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
    "p": "http://schemas.openxmlformats.org/presentationml/2006/main",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "c": "http://schemas.openxmlformats.org/drawingml/2006/chart",
    "pic": "http://schemas.openxmlformats.org/drawingml/2006/picture",
    "asvg": "http://schemas.microsoft.com/office/drawing/2016/SVG/main",
}
A = "{%s}" % NS["a"]
P = "{%s}" % NS["p"]
R = "{%s}" % NS["r"]
EMU_PER_PT = 12700
EMU_PER_INCH = 914400
RT_THEME = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme"

TEMPLATE_CT = b"application/vnd.openxmlformats-officedocument.presentationml.template.main+xml"
PRESENTATION_CT = b"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"
MACRO_CT = b"application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml"
SLIDESHOW_CT = b"application/vnd.openxmlformats-officedocument.presentationml.slideshow.main+xml"


def open_presentation(path):
    """python-pptx Presentation for a .pptx, .potx, .pptm or .ppsx (python-pptx only opens .pptx by itself)."""
    from pptx import Presentation

    with open(path, "rb") as f:
        data = f.read()
    if not zipfile.is_zipfile(io.BytesIO(data)):
        raise SystemExit(f"Error: {path} is not a .pptx/.potx (not a zip archive). An old .ppt must be saved as .pptx in PowerPoint first.")
    zin = zipfile.ZipFile(io.BytesIO(data))
    ct = zin.read("[Content_Types].xml")
    if PRESENTATION_CT in ct:
        return Presentation(io.BytesIO(data))
    patched = ct.replace(TEMPLATE_CT, PRESENTATION_CT).replace(MACRO_CT, PRESENTATION_CT).replace(SLIDESHOW_CT, PRESENTATION_CT)
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            zout.writestr(item, patched if item.filename == "[Content_Types].xml" else zin.read(item.filename))
    out.seek(0)
    return Presentation(out)


# ---------------------------------------------------------------- colors

PRESET_COLORS = {
    "black": "000000", "white": "FFFFFF", "red": "FF0000", "green": "008000", "blue": "0000FF", "yellow": "FFFF00",
    "gray": "808080", "grey": "808080", "darkGray": "A9A9A9", "lightGray": "D3D3D3", "orange": "FFA500", "navy": "000080",
}
SCHEME_SLOTS = ["dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"]
DEFAULT_CLRMAP = {"bg1": "lt1", "tx1": "dk1", "bg2": "lt2", "tx2": "dk2", "accent1": "accent1", "accent2": "accent2", "accent3": "accent3",
                  "accent4": "accent4", "accent5": "accent5", "accent6": "accent6", "hlink": "hlink", "folHlink": "folHlink"}


@dataclass
class Color:
    hex: str  # RRGGBB
    alpha: float = 1.0
    scheme: str | None = None  # the scheme slot it came from (accent1, dk1, ...), None for literal colors

    def css(self):
        if self.alpha >= 0.999:
            return "#" + self.hex
        r, g, b = (int(self.hex[i:i + 2], 16) for i in (0, 2, 4))
        return f"rgba({r},{g},{b},{self.alpha:.3f})"

    def luminance(self):
        def ch(v):
            v /= 255
            return v / 12.92 if v <= 0.03928 else ((v + 0.055) / 1.055) ** 2.4
        r, g, b = (int(self.hex[i:i + 2], 16) for i in (0, 2, 4))
        return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b)


def _apply_mods(hexv, el):
    r, g, b = (int(hexv[i:i + 2], 16) / 255 for i in (0, 2, 4))
    alpha = 1.0
    for m in el:
        tag = etree.QName(m).localname
        try:
            v = int(m.get("val", "0")) / 100000
        except ValueError:
            continue
        if tag in ("lumMod", "lumOff"):
            h, l, s = colorsys.rgb_to_hls(r, g, b)
            l = l * v if tag == "lumMod" else min(1.0, max(0.0, l + v))
            r, g, b = colorsys.hls_to_rgb(h, l, s)
        elif tag in ("tint", "shade"):  # toward white / black, in linear RGB like PowerPoint
            lin = [c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in (r, g, b)]
            lin = [c * v + (1 - v) if tag == "tint" else c * v for c in lin]
            r, g, b = (12.92 * c if c <= 0.0031308 else 1.055 * c ** (1 / 2.4) - 0.055 for c in lin)
        elif tag == "satMod":
            h, l, s = colorsys.rgb_to_hls(r, g, b)
            r, g, b = colorsys.hls_to_rgb(h, l, min(1.0, s * v))
        elif tag == "alpha":
            alpha = v
    to = lambda c: max(0, min(255, round(c * 255)))
    return "%02X%02X%02X" % (to(r), to(g), to(b)), alpha


class Theme:
    def __init__(self, xml_el):
        self.el = xml_el
        self.name = xml_el.get("name", "") if xml_el is not None else ""
        self.colors = {"dk1": "000000", "lt1": "FFFFFF", "dk2": "44546A", "lt2": "E7E6E6", "accent1": "4472C4", "accent2": "ED7D31",
                       "accent3": "A5A5A5", "accent4": "FFC000", "accent5": "5B9BD5", "accent6": "70AD47", "hlink": "0563C1", "folHlink": "954F72"}
        self.fonts = {"major": {"latin": "Calibri Light", "ea": ""}, "minor": {"latin": "Calibri", "ea": ""}}
        self.fill_styles, self.line_styles, self.bg_fill_styles = [], [], []
        if xml_el is None:
            return
        cs = xml_el.find(f".//{A}clrScheme")
        if cs is not None:
            for slot in SCHEME_SLOTS:
                c = cs.find(A + slot)
                if c is None or not len(c):
                    continue
                v = c[0]
                if v.tag == A + "srgbClr":
                    self.colors[slot] = v.get("val", "000000").upper()
                elif v.tag == A + "sysClr":
                    self.colors[slot] = v.get("lastClr", "000000").upper()
        fs = xml_el.find(f".//{A}fontScheme")
        if fs is not None:
            for kind, tag in (("major", "majorFont"), ("minor", "minorFont")):
                f = fs.find(A + tag)
                if f is None:
                    continue
                lat, ea = f.find(A + "latin"), f.find(A + "ea")
                self.fonts[kind] = {"latin": lat.get("typeface", "") if lat is not None else "", "ea": ea.get("typeface", "") if ea is not None else ""}
                # script-specific east-asian font (PowerPoint uses Hans for zh-CN when <a:ea> is empty)
                if not self.fonts[kind]["ea"]:
                    for s in f.findall(A + "font"):
                        if s.get("script") in ("Hans", "Hant", "Jpan", "Hang"):
                            self.fonts[kind]["ea"] = s.get("typeface", "")
                            if s.get("script") == "Hans":
                                break
        fmt = xml_el.find(f".//{A}fmtScheme")
        if fmt is not None:
            fl, ll, bl = fmt.find(A + "fillStyleLst"), fmt.find(A + "lnStyleLst"), fmt.find(A + "bgFillStyleLst")
            self.fill_styles = list(fl) if fl is not None else []
            self.line_styles = list(ll) if ll is not None else []
            self.bg_fill_styles = list(bl) if bl is not None else []

    def font(self, typeface, ea=False):
        """Resolve +mj-lt / +mn-ea style theme font references."""
        if not typeface:
            return ""
        m = re.match(r"^\+(mj|mn)-(lt|ea|cs)$", typeface)
        if not m:
            return typeface
        kind = "major" if m.group(1) == "mj" else "minor"
        return self.fonts[kind]["ea" if m.group(2) == "ea" else "latin"]


class ColorCtx:
    """Theme + color map in effect for a slide (slide clrMapOvr > layout clrMapOvr > master clrMap)."""

    def __init__(self, theme: Theme, clrmap: dict):
        self.theme = theme
        self.clrmap = clrmap

    def color(self, el, ph: Color | None = None) -> Color | None:
        """Color from a color element (srgbClr, schemeClr, ...) or a fill element holding one."""
        if el is None:
            return None
        tag = etree.QName(el).localname
        if tag in ("solidFill", "fgClr", "bgClr") or (tag not in ("srgbClr", "schemeClr", "sysClr", "prstClr", "scrgbClr", "hslClr")):
            for ch in el:
                c = self.color(ch, ph)
                if c is not None:
                    return c
            return None
        scheme = None
        if tag == "srgbClr":
            base = (el.get("val") or "000000").upper()
            if not re.fullmatch(r"[0-9A-F]{6}", base):
                base = "000000"
        elif tag == "schemeClr":
            v = el.get("val", "tx1")
            if v == "phClr":
                if ph is None:
                    return None
                base, scheme = ph.hex, ph.scheme
            else:
                slot = self.clrmap.get(v, v)
                scheme = slot
                base = self.theme.colors.get(slot, "000000")
        elif tag == "sysClr":
            base = (el.get("lastClr") or ("FFFFFF" if el.get("val") == "window" else "000000")).upper()
        elif tag == "prstClr":
            base = PRESET_COLORS.get(el.get("val", ""), "000000")
        elif tag == "scrgbClr":
            to = lambda k: max(0, min(255, round(int(el.get(k, "0")) / 100000 * 255)))
            base = "%02X%02X%02X" % (to("r"), to("g"), to("b"))
        else:  # hslClr
            h, s, l = int(el.get("hue", "0")) / 21600000, int(el.get("sat", "0")) / 100000, int(el.get("lum", "0")) / 100000
            r, g, b = colorsys.hls_to_rgb(h, l, s)
            base = "%02X%02X%02X" % (round(r * 255), round(g * 255), round(b * 255))
        hexv, alpha = _apply_mods(base, el)
        return Color(hexv, alpha, scheme)


# ---------------------------------------------------------------- fills and lines

@dataclass
class Fill:
    kind: str  # none | solid | gradient | image
    color: Color | None = None
    stops: list = field(default_factory=list)  # [(pos 0..1, Color)]
    angle: float = 90.0  # degrees, OOXML convention (0 = left to right)
    radial: bool = False
    image: tuple | None = None  # (blob, content_type)


@dataclass
class Line:
    color: Color | None
    width_emu: int = 9525
    dash: str = "solid"


def parse_fill(spPr_like, cc: ColorCtx, part, ph: Color | None = None) -> Fill | None:
    """Fill from an element containing a fill child (spPr, bgPr, tcPr). None = not specified."""
    if spPr_like is None:
        return None
    for ch in spPr_like:
        tag = etree.QName(ch).localname
        if tag == "noFill":
            return Fill("none")
        if tag == "solidFill":
            c = cc.color(ch, ph)
            return Fill("solid", c) if c else Fill("none")
        if tag == "gradFill":
            stops = []
            for gs in ch.findall(f"{A}gsLst/{A}gs"):
                c = cc.color(gs, ph)
                if c:
                    stops.append((int(gs.get("pos", "0")) / 100000, c))
            stops.sort(key=lambda s: s[0])
            lin = ch.find(A + "lin")
            ang = int(lin.get("ang", "0")) / 60000 if lin is not None else 90.0
            return Fill("gradient", stops[0][1] if stops else None, stops, ang, ch.find(A + "path") is not None)
        if tag == "blipFill":
            img = blip_image(ch, part)
            return Fill("image", image=img) if img else Fill("none")
        if tag == "pattFill":
            c = cc.color(ch.find(A + "fgClr"), ph)
            return Fill("solid", c) if c else Fill("none")
        if tag == "grpFill":
            return Fill("group")
    return None


def parse_line(ln, cc: ColorCtx, ph: Color | None = None) -> Line | None:
    """Line from <a:ln>. None = not specified; Line(color=None) = no line."""
    if ln is None:
        return None
    w = int(ln.get("w", "9525"))
    if ln.find(A + "noFill") is not None:
        return Line(None, w)
    c = cc.color(ln.find(A + "solidFill"), ph) if ln.find(A + "solidFill") is not None else None
    if c is None and ln.find(A + "gradFill") is not None:
        g = ln.find(f"{A}gradFill/{A}gsLst/{A}gs")
        c = cc.color(g, ph) if g is not None else None
    d = ln.find(A + "prstDash")
    if c is None and ln.find(A + "solidFill") is None:
        return Line(None, w, "unset")  # width only, color comes from style
    return Line(c, w, d.get("val", "solid") if d is not None else "solid")


def blip_image(blip_fill, part):
    """(blob, content_type) of a blipFill's picture; prefers the SVG of an SVG picture."""
    blip = blip_fill.find(A + "blip")
    if blip is None:
        return None
    rid = None
    svg = blip.find(f".//{{{NS['asvg']}}}svgBlip")
    if svg is not None:
        rid = svg.get(R + "embed")
    rid = rid or blip.get(R + "embed")
    if not rid:
        return None
    try:
        ip = part.related_part(rid)
        return ip.blob, ip.content_type
    except Exception:
        return None


def src_rect(blip_fill):
    sr = blip_fill.find(A + "srcRect") if blip_fill is not None else None
    if sr is None:
        return (0, 0, 0, 0)
    return tuple(int(sr.get(k, "0")) / 100000 for k in ("l", "t", "r", "b"))


# ---------------------------------------------------------------- text

@dataclass
class Run:
    text: str
    size: float  # pt
    bold: bool = False
    italic: bool = False
    underline: bool = False
    strike: bool = False
    color: Color | None = None
    font: str = ""  # latin typeface
    font_ea: str = ""  # east asian typeface
    baseline: int = 0
    is_break: bool = False
    explicit_color: bool = False  # srgbClr / schemeClr written on the run itself
    raw_color_el: object = None


@dataclass
class Para:
    runs: list
    level: int = 0
    align: str = "l"
    marL: int = 0
    indent: int = 0
    line_spacing: tuple = ("pct", 1.0)
    space_before: tuple = ("pts", 0.0)
    space_after: tuple = ("pts", 0.0)
    bullet: str | None = None  # text of the bullet, None = no bullet
    bullet_color: Color | None = None
    bullet_size: float = 1.0
    bullet_font: str = ""
    end_size: float = 18.0

    @property
    def text(self):
        return "".join("\n" if r.is_break else r.text for r in self.runs)


@dataclass
class TextBody:
    paras: list
    insets: tuple = (91440, 45720, 91440, 45720)  # l, t, r, b
    anchor: str = "t"
    wrap: bool = True
    autofit: str = "none"  # none | norm | shape
    font_scale: float = 1.0
    line_reduction: float = 0.0
    vertical: bool = False

    @property
    def text(self):
        return "\n".join(p.text for p in self.paras)

    def has_text(self):
        return any(r.text.strip() for p in self.paras for r in p.runs if not r.is_break)


def _lvl(lst, level):
    if lst is None:
        return None
    return lst.find(f"{A}lvl{level + 1}pPr")


def _autonum(scheme, n):
    def roman(x):
        vals = [(1000, "m"), (900, "cm"), (500, "d"), (400, "cd"), (100, "c"), (90, "xc"), (50, "l"), (40, "xl"), (10, "x"), (9, "ix"), (5, "v"), (4, "iv"), (1, "i")]
        out = ""
        for v, s in vals:
            while x >= v:
                out += s
                x -= v
        return out
    s = scheme or "arabicPeriod"
    if s.startswith("alphaLc"):
        core = chr(ord("a") + (n - 1) % 26)
    elif s.startswith("alphaUc"):
        core = chr(ord("A") + (n - 1) % 26)
    elif s.startswith("romanLc"):
        core = roman(n)
    elif s.startswith("romanUc"):
        core = roman(n).upper()
    elif s.startswith("circleNum"):
        core = chr(0x2460 + n - 1) if n <= 20 else str(n)
        return core
    else:
        core = str(n)
    if s.endswith("ParenBoth"):
        return f"({core})"
    if s.endswith("ParenR"):
        return f"{core})"
    if s.endswith("Period"):
        return f"{core}."
    if s.endswith("Plain"):
        return core
    return f"{core}."


# ---------------------------------------------------------------- shapes

@dataclass
class Item:
    kind: str  # text | shape | pic | table | chart | graphic | line
    el: object
    part: object
    x: int
    y: int
    w: int
    h: int
    name: str = ""
    shape_id: str = ""
    rot: float = 0.0
    flip_h: bool = False
    flip_v: bool = False
    source: str = "slide"  # slide | layout | master
    ph_type: str | None = None
    ph_idx: str | None = None
    geom: str = "rect"
    adj: dict = field(default_factory=dict)
    fill: Fill | None = None
    line: Line | None = None
    text: TextBody | None = None
    image: tuple | None = None
    crop: tuple = (0, 0, 0, 0)
    descr: str = ""
    is_textbox: bool = False
    in_group: bool = False

    @property
    def rect(self):
        return (self.x, self.y, self.x + self.w, self.y + self.h)


TITLE_TYPES = ("title", "ctrTitle")
BODY_LIKE = ("body", "obj", "subTitle", "chart", "tbl", "clipArt", "dgm", "media", "pic", None)


def ph_info(el):
    ph = el.find(f"./*/{P}nvPr/{P}ph")
    if ph is None:
        return None
    return ph.get("type", "obj"), ph.get("idx", "0")


def find_ph(spTree, ptype, idx):
    """Matching placeholder in a layout or master shape tree."""
    if spTree is None:
        return None
    cands = []
    for el in spTree.iter(P + "sp"):
        info = ph_info(el)
        if info:
            cands.append((el, info))
    # same idx first (except title-ish, where type rules), then same type, then body for body-like
    if ptype not in TITLE_TYPES + ("dt", "ftr", "sldNum", "hdr"):
        for el, (t, i) in cands:
            if i == idx and idx != "0":
                return el
    for el, (t, i) in cands:
        if t == ptype or (ptype in TITLE_TYPES and t in TITLE_TYPES):
            return el
    if ptype in BODY_LIKE:
        for el, (t, i) in cands:
            if t == "body":
                return el
        for el, (t, i) in cands:
            if t == "obj":
                return el
    return None


class SlideView:
    """One slide (or a layout / master shown as a slide) with everything needed to resolve it."""

    def __init__(self, deck: "Deck", part_obj, kind="slide", number=0):
        self.deck = deck
        self.obj = part_obj
        self.kind = kind
        self.number = number
        if kind == "slide":
            self.layout = part_obj.slide_layout
            self.master = self.layout.slide_master
        elif kind == "layout":
            self.layout = part_obj
            self.master = part_obj.slide_master
        else:
            self.layout = None
            self.master = part_obj
        self.theme = deck.theme_of(self.master)
        clrmap = dict(DEFAULT_CLRMAP)
        cm = self.master._element.find(P + "clrMap")
        if cm is not None:
            clrmap.update(cm.attrib)
        for o in [self.layout, part_obj if kind == "slide" else None]:
            if o is None:
                continue
            ov = o._element.find(f"{P}clrMapOvr/{A}overrideClrMapping")
            if ov is not None:
                clrmap.update(ov.attrib)
        self.cc = ColorCtx(self.theme, clrmap)
        self.master_tree = self.master._element.find(f"{P}cSld/{P}spTree")
        self.layout_tree = self.layout._element.find(f"{P}cSld/{P}spTree") if self.layout is not None else None
        tx = self.master._element.find(P + "txStyles")
        self.txstyles = {
            "title": tx.find(P + "titleStyle") if tx is not None else None,
            "body": tx.find(P + "bodyStyle") if tx is not None else None,
            "other": tx.find(P + "otherStyle") if tx is not None else None,
        }
        self.default_style = deck.prs.part._element.find(P + "defaultTextStyle")

    @property
    def name(self):
        if self.kind == "slide":
            return self.layout.name
        return self.obj.name

    # ------------------------------------------------ background

    def background(self) -> Fill:
        objs = [self.obj] if self.kind != "slide" else [self.obj, self.layout]
        if self.kind == "layout":
            objs = [self.obj]
        objs.append(self.master)
        for o in objs:
            bg = o._element.find(f"{P}cSld/{P}bg")
            if bg is None:
                continue
            bgPr = bg.find(P + "bgPr")
            if bgPr is not None:
                f = parse_fill(bgPr, self.cc, o.part)
                if f is not None:
                    return f
            ref = bg.find(P + "bgRef")
            if ref is not None:
                ph = self.cc.color(ref)
                idx = int(ref.get("idx", "0"))
                lst = self.theme.bg_fill_styles if idx >= 1001 else self.theme.fill_styles
                i = idx - 1001 if idx >= 1001 else idx - 1
                if 0 <= i < len(lst):
                    wrap = etree.Element("wrap")
                    wrap.append(copy.deepcopy(lst[i]))
                    f = parse_fill(wrap, self.cc, self.master.part, ph)
                    if f is not None:
                        return f
                return Fill("solid", ph) if ph else Fill("solid", Color("FFFFFF"))
        return Fill("solid", Color(self.theme.colors.get(self.cc.clrmap.get("bg1", "lt1"), "FFFFFF")))

    # ------------------------------------------------ shapes

    def items(self, inherited=True):
        """Flattened shapes in drawing order: master, layout (non-placeholders), then the view itself."""
        out = []
        show_master = self.obj._element.get("showMasterSp", "1") not in ("0", "false")
        if inherited and self.kind == "slide":
            layout_show = self.layout._element.get("showMasterSp", "1") not in ("0", "false")
            if show_master and layout_show:
                self._walk(self.master_tree, self.master.part, "master", out, skip_ph=True)
            if show_master:
                self._walk(self.layout_tree, self.layout.part, "layout", out, skip_ph=True)
        elif inherited and self.kind == "layout" and show_master:
            self._walk(self.master_tree, self.master.part, "master", out, skip_ph=True)
        tree = self.obj._element.find(f"{P}cSld/{P}spTree")
        self._walk(tree, self.obj.part, self.kind, out, skip_ph=False)
        return out

    def _walk(self, tree, part, source, out, skip_ph, xf=None, in_group=False):
        if tree is None:
            return
        for el in tree:
            tag = etree.QName(el).localname
            if tag not in ("sp", "pic", "grpSp", "graphicFrame", "cxnSp"):
                if tag == "AlternateContent":
                    choice = el.find("{http://schemas.openxmlformats.org/markup-compatibility/2006}Fallback")
                    if choice is not None:
                        self._walk(choice, part, source, out, skip_ph, xf, in_group)
                continue
            cnv = el.find(f"./*/{P}cNvPr")
            if cnv is not None and cnv.get("hidden") in ("1", "true"):
                continue
            info = ph_info(el)
            if info and skip_ph:
                continue
            if tag == "grpSp":
                gx = el.find(f"{P}grpSpPr/{A}xfrm")
                if gx is None:
                    self._walk(el, part, source, out, skip_ph, xf, True)
                    continue
                off, ext = gx.find(A + "off"), gx.find(A + "ext")
                choff, chext = gx.find(A + "chOff"), gx.find(A + "chExt")
                ox, oy = int(off.get("x", 0)), int(off.get("y", 0))
                cx, cy = int(ext.get("cx", 0)), int(ext.get("cy", 0))
                if xf:
                    ox, oy, cx, cy = self._map(xf, ox, oy, cx, cy)
                chx, chy = (int(choff.get("x", 0)), int(choff.get("y", 0))) if choff is not None else (0, 0)
                chw, chh = (int(chext.get("cx", 0)), int(chext.get("cy", 0))) if chext is not None else (cx, cy)
                sub = (ox, oy, cx / chw if chw else 1, cy / chh if chh else 1, chx, chy)
                self._walk(el, part, source, out, skip_ph, sub, True)
                continue
            item = self._item(el, tag, part, source, info)
            if item is None:
                continue
            if xf:
                item.x, item.y, item.w, item.h = self._map(xf, item.x, item.y, item.w, item.h)
            item.in_group = in_group
            out.append(item)

    @staticmethod
    def _map(xf, x, y, w, h):
        ox, oy, sx, sy, chx, chy = xf
        return round(ox + (x - chx) * sx), round(oy + (y - chy) * sy), round(w * sx), round(h * sy)

    def _bases(self, el, info, source):
        """Layout and master placeholder elements this placeholder inherits from (most specific first)."""
        if not info:
            return []
        t, i = info
        out = []
        if source == "slide" and self.layout_tree is not None:
            lp = find_ph(self.layout_tree, t, i)
            if lp is not None:
                out.append((lp, self.layout.part))
                lt, li = ph_info(lp)
                mp = find_ph(self.master_tree, lt, li)
            else:
                mp = find_ph(self.master_tree, t, i)
            if mp is not None:
                out.append((mp, self.master.part))
        elif source == "layout":
            mp = find_ph(self.master_tree, t, i)
            if mp is not None:
                out.append((mp, self.master.part))
        return out

    def _item(self, el, tag, part, source, info):
        bases = self._bases(el, info, source)
        chain = [(el, part)] + bases
        xfrm = None
        for e, _ in chain:
            sppr = e.find(P + "spPr") if tag != "graphicFrame" else None
            x = sppr.find(A + "xfrm") if sppr is not None else e.find(P + "xfrm")
            if x is None and tag == "grpSp":
                x = e.find(f"{P}grpSpPr/{A}xfrm")
            if x is not None and x.find(A + "off") is not None:
                xfrm = x
                break
        if xfrm is None:
            return None
        off, ext = xfrm.find(A + "off"), xfrm.find(A + "ext")
        it = Item(kind="shape", el=el, part=part, x=int(off.get("x", 0)), y=int(off.get("y", 0)),
                  w=int(ext.get("cx", 0)) if ext is not None else 0, h=int(ext.get("cy", 0)) if ext is not None else 0, source=source)
        it.rot = int(xfrm.get("rot", "0")) / 60000
        it.flip_h = xfrm.get("flipH") in ("1", "true")
        it.flip_v = xfrm.get("flipV") in ("1", "true")
        cnv = el.find(f"./*/{P}cNvPr")
        if cnv is not None:
            it.name, it.shape_id, it.descr = cnv.get("name", ""), cnv.get("id", ""), cnv.get("descr", "")
        if info:
            it.ph_type, it.ph_idx = info
        it.is_textbox = el.find(f"{P}nvSpPr/{P}cNvSpPr[@txBox='1']") is not None

        # style refs (p:style) give default fill / line / font color
        style = el.find(P + "style")
        st_fill = st_line = st_font = None
        if style is not None:
            fr, lr, fo = style.find(A + "fillRef"), style.find(A + "lnRef"), style.find(A + "fontRef")
            if fr is not None and int(fr.get("idx", "0")) > 0:
                phc = self.cc.color(fr)
                i = int(fr.get("idx")) - 1
                lst = self.theme.fill_styles
                if 0 <= i < len(lst):
                    wrap = etree.Element("wrap")
                    wrap.append(copy.deepcopy(lst[i]))
                    st_fill = parse_fill(wrap, self.cc, part, phc)
                if st_fill is None and phc:
                    st_fill = Fill("solid", phc)
            if lr is not None and int(lr.get("idx", "0")) > 0:
                phc = self.cc.color(lr)
                i = int(lr.get("idx")) - 1
                w = 12700
                if 0 <= i < len(self.theme.line_styles):
                    w = int(self.theme.line_styles[i].get("w", "12700"))
                st_line = Line(phc, w)
            if fo is not None:
                st_font = self.cc.color(fo)

        if tag in ("sp", "cxnSp"):
            geom = None
            for e, _ in chain:
                g = e.find(f"{P}spPr/{A}prstGeom")
                if g is not None:
                    geom = g
                    break
                if e.find(f"{P}spPr/{A}custGeom") is not None:
                    break
            it.geom = geom.get("prst", "rect") if geom is not None else ("custom" if el.find(f"{P}spPr/{A}custGeom") is not None else "rect")
            if geom is not None:
                for gd in geom.findall(f"{A}avLst/{A}gd"):
                    m = re.match(r"val\s+(-?\d+)", gd.get("fmla", ""))
                    if m:
                        it.adj[gd.get("name")] = int(m.group(1))
            for e, pt in chain:
                f = parse_fill(e.find(P + "spPr"), self.cc, pt)
                if f is not None:
                    it.fill = f
                    break
            if it.fill is None:
                it.fill = st_fill or Fill("none")
            for e, _ in chain:
                ln = parse_line(e.find(f"{P}spPr/{A}ln"), self.cc)
                if ln is not None:
                    if ln.dash == "unset":
                        ln = Line(st_line.color if st_line else None, ln.width_emu)
                    it.line = ln
                    break
            if it.line is None:
                it.line = st_line
            if tag == "cxnSp" or it.geom in ("line", "straightConnector1", "bentConnector2", "bentConnector3", "curvedConnector3"):
                it.kind = "line"
            txb = el.find(P + "txBody")
            if txb is not None or info:
                it.text = self.text_body(el, info, source, bases, st_font)
                if it.kind != "line":
                    it.kind = "text" if (it.text and it.text.has_text()) or info or it.is_textbox else "shape"
                if it.kind == "text" and not (it.text and it.text.has_text()) and not info:
                    it.kind = "shape"
        elif tag == "pic":
            it.kind = "pic"
            bf = el.find(P + "blipFill")
            it.image = blip_image(bf, part) if bf is not None else None
            it.crop = src_rect(bf)
            g = el.find(f"{P}spPr/{A}prstGeom")
            it.geom = g.get("prst", "rect") if g is not None else "rect"
            it.line = parse_line(el.find(f"{P}spPr/{A}ln"), self.cc)
        elif tag == "graphicFrame":
            gd = el.find(f"{A}graphic/{A}graphicData")
            uri = gd.get("uri", "") if gd is not None else ""
            if uri.endswith("/table"):
                it.kind = "table"
            elif uri.endswith("/chart"):
                it.kind = "chart"
            else:
                it.kind = "graphic"
                it.geom = "smartart" if "diagram" in uri else ("ole" if "ole" in uri else "graphic")
        return it

    # ------------------------------------------------ text resolution

    def _list_styles(self, el, info, source, bases):
        """List-style elements to consult, most specific first."""
        lsts = []
        own = el.find(f"{P}txBody/{A}lstStyle")
        if own is not None:
            lsts.append(own)
        for b, _ in bases:
            l = b.find(f"{P}txBody/{A}lstStyle")
            if l is not None:
                lsts.append(l)
        if info:
            t = info[0]
            if t in TITLE_TYPES:
                lsts.append(self.txstyles["title"])
            elif t in ("dt", "ftr", "sldNum", "hdr"):
                lsts.append(self.txstyles["other"])
            else:
                lsts.append(self.txstyles["body"])
        else:
            lsts.append(self.txstyles["other"])
        lsts.append(self.default_style)
        return [l for l in lsts if l is not None]

    def text_body(self, el, info, source, bases, st_font=None, txBody=None, lsts=None) -> TextBody:
        txb = txBody if txBody is not None else el.find(P + "txBody")
        if lsts is None:
            lsts = self._list_styles(el, info, source, bases)
        tb = TextBody(paras=[])
        # bodyPr: most specific attribute wins
        bprs = []
        if txb is not None and txb.find(A + "bodyPr") is not None:
            bprs.append(txb.find(A + "bodyPr"))
        for b, _ in bases:
            bp = b.find(f"{P}txBody/{A}bodyPr")
            if bp is not None:
                bprs.append(bp)

        def battr(name, default):
            for bp in bprs:
                if bp.get(name) is not None:
                    return bp.get(name)
            return default
        tb.insets = tuple(int(battr(k, d)) for k, d in (("lIns", 91440), ("tIns", 45720), ("rIns", 91440), ("bIns", 45720)))
        tb.anchor = battr("anchor", "t")
        tb.wrap = battr("wrap", "square") != "none"
        tb.vertical = battr("vert", "horz") not in ("horz",)
        for bp in bprs:
            if bp.find(A + "normAutofit") is not None:
                na = bp.find(A + "normAutofit")
                tb.autofit = "norm"
                tb.font_scale = int(na.get("fontScale", "100000")) / 100000
                tb.line_reduction = int(na.get("lnSpcReduction", "0")) / 100000
                break
            if bp.find(A + "spAutoFit") is not None:
                tb.autofit = "shape"
                break
            if bp.find(A + "noAutofit") is not None:
                break
        if txb is None:
            return tb
        counters = {}
        for p in txb.findall(A + "p"):
            tb.paras.append(self._para(p, lsts, st_font, counters))
        return tb

    def _para(self, p, lsts, st_font, counters):
        ppr = p.find(A + "pPr")
        level = int(ppr.get("lvl", "0")) if ppr is not None else 0
        chain = ([ppr] if ppr is not None else []) + [x for x in (_lvl(l, level) for l in lsts) if x is not None]

        def attr(name, default=None):
            for e in chain:
                if e.get(name) is not None:
                    return e.get(name)
            return default

        def child(*names):
            for e in chain:
                for n in names:
                    c = e.find(A + n)
                    if c is not None:
                        return c
            return None

        def spacing(name, default):
            c = child(name)
            if c is None:
                return default
            if c.find(A + "spcPct") is not None:
                return ("pct", int(c.find(A + "spcPct").get("val", "100000")) / 100000)
            if c.find(A + "spcPts") is not None:
                return ("pts", int(c.find(A + "spcPts").get("val", "0")) / 100)
            return default

        para = Para(runs=[], level=level)
        para.align = attr("algn", "l")
        para.marL = int(attr("marL", "0"))
        para.indent = int(attr("indent", "0"))
        para.line_spacing = spacing("lnSpc", ("pct", 1.0))
        para.space_before = spacing("spcBef", ("pts", 0.0))
        para.space_after = spacing("spcAft", ("pts", 0.0))

        # run defaults: defRPr chain (most specific first)
        defs = [e.find(A + "defRPr") for e in chain if e.find(A + "defRPr") is not None]

        def run_props(rpr):
            rp = ([rpr] if rpr is not None else []) + defs

            def ra(name, default=None):
                for e in rp:
                    if e.get(name) is not None:
                        return e.get(name)
                return default

            def rc(name):
                for e in rp:
                    c = e.find(A + name)
                    if c is not None:
                        return c
                return None
            size = int(ra("sz", "1800")) / 100
            col = None
            explicit = False
            fill = rc("solidFill")
            if rpr is not None and rpr.find(A + "solidFill") is not None:
                explicit = True
            if fill is not None:
                col = self.cc.color(fill)
            elif rc("noFill") is not None:
                col = Color("FFFFFF", 0.0)
            if col is None:
                col = st_font or self.cc.color(etree.fromstring(f'<a:schemeClr xmlns:a="{NS["a"]}" val="tx1"/>'))
            lat, ea = rc("latin"), rc("ea")
            font = self.theme.font(lat.get("typeface", "") if lat is not None else "+mn-lt") or self.theme.fonts["minor"]["latin"]
            font_ea = self.theme.font(ea.get("typeface", "") if ea is not None else "+mn-ea") or self.theme.fonts["minor"]["ea"]
            return dict(size=size, bold=ra("b", "0") in ("1", "true"), italic=ra("i", "0") in ("1", "true"),
                        underline=ra("u", "none") not in ("none",), strike=ra("strike", "noStrike") not in ("noStrike",),
                        color=col, font=font, font_ea=font_ea, baseline=int(ra("baseline", "0")), explicit_color=explicit,
                        raw_color_el=(rpr.find(A + "solidFill") if rpr is not None else None))

        for r in p:
            tag = etree.QName(r).localname
            if tag == "r":
                t = r.find(A + "t")
                para.runs.append(Run(text=t.text or "" if t is not None else "", **run_props(r.find(A + "rPr"))))
            elif tag == "br":
                para.runs.append(Run(text="", is_break=True, **run_props(r.find(A + "rPr"))))
            elif tag == "fld":
                t = r.find(A + "t")
                txt = t.text or "" if t is not None else ""
                if r.get("type") == "slidenum" and self.number:
                    txt = str(self.number)
                para.runs.append(Run(text=txt, **run_props(r.find(A + "rPr"))))
        end = p.find(A + "endParaRPr")
        para.end_size = run_props(end)["size"]

        # bullets (only when the paragraph has text)
        if child("buNone") is None or (ppr is not None and (ppr.find(A + "buChar") is not None or ppr.find(A + "buAutoNum") is not None)):
            bc, an = None, None
            for e in chain:
                if e.find(A + "buNone") is not None:
                    break
                if e.find(A + "buChar") is not None:
                    bc = e.find(A + "buChar").get("char", "•")
                    break
                if e.find(A + "buAutoNum") is not None:
                    an = e.find(A + "buAutoNum")
                    break
            if bc is not None:
                para.bullet = bc
            elif an is not None:
                key = (level, an.get("type"))
                counters[key] = counters.get(key, int(an.get("startAt", "1")) - 1) + 1
                para.bullet = _autonum(an.get("type"), counters[key])
        if para.bullet is None or not para.text.strip():
            if not para.text.strip():
                para.bullet = None
            for k in list(counters):
                if k[0] > level:
                    del counters[k]
        else:
            for k in list(counters):
                if k[0] > level:
                    del counters[k]
        if para.bullet is not None:
            bclr = child("buClr")
            para.bullet_color = self.cc.color(bclr) if bclr is not None else None
            bsz = child("buSzPct")
            para.bullet_size = int(bsz.get("val", "100000")) / 100000 if bsz is not None else 1.0
            bf = child("buFont")
            para.bullet_font = bf.get("typeface", "") if bf is not None else ""
        return para

    def cell_text(self, tc) -> TextBody:
        txb = tc.find(A + "txBody")
        lsts = [l for l in (self.txstyles["other"], self.default_style) if l is not None]
        tb = self.text_body(tc, None, "slide", [], None, txBody=txb, lsts=lsts)
        tcpr = tc.find(A + "tcPr")
        g = lambda k, d: int(tcpr.get(k, d)) if tcpr is not None else int(d)
        tb.insets = (g("marL", "91440"), g("marT", "45720"), g("marR", "91440"), g("marB", "45720"))
        tb.anchor = tcpr.get("anchor", "t") if tcpr is not None else "t"
        return tb


class Deck:
    def __init__(self, path):
        self.path = path
        self.prs = open_presentation(path)
        self.width = self.prs.slide_width
        self.height = self.prs.slide_height
        self._themes = {}

    def theme_of(self, master):
        key = id(master.part)
        if key not in self._themes:
            el = None
            for rel in master.part.rels.values():
                if rel.reltype == RT_THEME:
                    try:
                        el = etree.fromstring(rel.target_part.blob)
                    except Exception:
                        el = None
                    break
            self._themes[key] = Theme(el)
        return self._themes[key]

    def slides(self):
        return [SlideView(self, s, "slide", n) for n, s in enumerate(self.prs.slides, 1)]

    def layouts(self):
        out = []
        for m in self.prs.slide_masters:
            for l in m.slide_layouts:
                out.append(SlideView(self, l, "layout"))
        return out


# ---------------------------------------------------------------- fonts and text measuring

# Average Latin character width (em) of common fonts over typical business text, measured with
# metric-compatible clones where available (Liberation Sans = Arial, Carlito = Calibri, ...);
# the rest are estimates. Used to scale a fallback font's measurement when the real font is
# not installed in the sandbox.
WIDTH_EM = {
    "arial": 0.4526, "helvetica": 0.4526, "helvetica neue": 0.4526, "liberation sans": 0.4526, "arimo": 0.4526,
    "calibri": 0.4151, "carlito": 0.4151, "calibri light": 0.405,
    "cambria": 0.413, "caladea": 0.413,
    "times new roman": 0.4091, "liberation serif": 0.4091, "tinos": 0.4091, "times": 0.4091,
    "courier new": 0.6001, "liberation mono": 0.6001, "cousine": 0.6001, "consolas": 0.55,
    "georgia": 0.455, "verdana": 0.53, "tahoma": 0.46, "trebuchet ms": 0.44, "segoe ui": 0.45, "aptos": 0.44,
    "arial black": 0.56, "impact": 0.39, "garamond": 0.39, "century gothic": 0.50, "gill sans": 0.42, "gill sans mt": 0.42,
    "franklin gothic": 0.43, "palatino linotype": 0.44, "book antiqua": 0.44, "bookman old style": 0.48, "century schoolbook": 0.47,
    "dejavu sans": 0.5167, "dejavu serif": 0.5259, "inter": 0.4837, "roboto": 0.45, "open sans": 0.48, "lato": 0.44,
    "montserrat": 0.53, "poppins": 0.52, "lora": 0.47, "source sans pro": 0.42, "source sans 3": 0.42, "noto sans": 0.48,
    "noto sans cjk sc": 0.469, "noto sans sc": 0.469, "source han sans sc": 0.469, "source han sans cn": 0.469, "思源黑体": 0.469,
    "noto serif cjk sc": 0.4955, "noto serif sc": 0.4955, "source han serif sc": 0.4955, "思源宋体": 0.4955,
    "microsoft yahei": 0.45, "微软雅黑": 0.45, "microsoft yahei ui": 0.45, "dengxian": 0.44, "等线": 0.44,
    "simsun": 0.5, "宋体": 0.5, "nsimsun": 0.5, "simhei": 0.5, "黑体": 0.5, "kaiti": 0.5, "楷体": 0.5, "fangsong": 0.5, "仿宋": 0.5,
    "pingfang sc": 0.47, "苹方": 0.47, "hiragino sans gb": 0.47, "wenquanyi zen hei": 0.5,
}
# metric-compatible stand-ins, tried before width scaling
ALIASES = {
    "arial": ["Liberation Sans", "Arimo"], "helvetica": ["Liberation Sans", "Arimo"], "calibri": ["Carlito"],
    "cambria": ["Caladea"], "times new roman": ["Liberation Serif", "Tinos"], "courier new": ["Liberation Mono", "Cousine"],
    "微软雅黑": ["Microsoft YaHei"], "microsoft yahei": ["微软雅黑"], "宋体": ["SimSun"], "simsun": ["宋体"], "黑体": ["SimHei"], "simhei": ["黑体"],
    "思源黑体": ["Source Han Sans SC", "Noto Sans CJK SC"], "source han sans sc": ["Noto Sans CJK SC"], "source han sans cn": ["Noto Sans CJK SC"],
    "思源宋体": ["Source Han Serif SC", "Noto Serif CJK SC"], "source han serif sc": ["Noto Serif CJK SC"],
}
SERIF_HINT = ("serif", "times", "georgia", "cambria", "garamond", "palatino", "antiqua", "bookman", "schoolbook", "lora", "宋", "song", "ming", "明朝", "仿宋", "楷")
FALLBACK_SANS = ["Noto Sans CJK SC", "Source Han Sans SC", "DejaVu Sans", "Liberation Sans", "WenQuanYi Zen Hei"]
FALLBACK_SERIF = ["Noto Serif CJK SC", "Source Han Serif SC", "DejaVu Serif", "Liberation Serif"] + FALLBACK_SANS


def is_cjk(ch):
    o = ord(ch)
    return (0x2E80 <= o <= 0x9FFF) or (0xAC00 <= o <= 0xD7AF) or (0xF900 <= o <= 0xFAFF) or (0xFF00 <= o <= 0xFFEF) or (0x3000 <= o <= 0x303F) or (0x20000 <= o <= 0x2FFFF)


class FontIndex:
    """Installed fonts by family name (fc-list when present, else a scan of the usual folders)."""

    def __init__(self, extra_dirs=()):
        self.fams = {}  # lower family -> list of (path, index, bold, italic)
        self._load(extra_dirs)

    def _add(self, fam, path, index, style):
        st = (style or "").lower()
        self.fams.setdefault(fam.strip().lower(), []).append((path, int(index), "bold" in st or "black" in st or "heavy" in st, "italic" in st or "oblique" in st))

    def _load(self, extra_dirs):
        try:
            out = subprocess.run(["fc-list", "--format", "%{file}\t%{index}\t%{family}\t%{style}\n"], capture_output=True, text=True, timeout=20).stdout
            for line in out.splitlines():
                parts = line.split("\t")
                if len(parts) < 4:
                    continue
                path, index, fams, style = parts
                for fam in fams.split(","):
                    self._add(fam, path, index or 0, style.split(",")[0])
        except Exception:
            pass
        dirs = list(extra_dirs)
        if not self.fams:
            dirs += ["/usr/share/fonts", "/usr/local/share/fonts", os.path.expanduser("~/.fonts"), os.path.expanduser("~/.local/share/fonts")]
        from PIL import ImageFont
        for d in dirs:
            for root, _, files in os.walk(d):
                for f in files:
                    if not f.lower().endswith((".ttf", ".otf", ".ttc", ".otc")):
                        continue
                    path = os.path.join(root, f)
                    for idx in range(0, 8 if f.lower().endswith(("c",)) else 1):
                        try:
                            fam, style = ImageFont.truetype(path, 10, index=idx).getname()
                        except Exception:
                            break
                        self._add(fam, path, idx, style)

    def has(self, family):
        return family.strip().lower() in self.fams

    def find(self, family, bold=False, italic=False):
        lst = self.fams.get(family.strip().lower())
        if not lst:
            return None
        best = sorted(lst, key=lambda e: (e[2] != bold) * 2 + (e[3] != italic))[0]
        return best

    def resolve(self, family):
        """(installed family to measure/draw with, width scale for Latin text, exact?)"""
        fam = (family or "").strip()
        key = fam.lower()
        if fam and self.has(fam):
            return fam, 1.0, True
        for alias in ALIASES.get(key, []):
            if self.has(alias):
                return alias, 1.0, True
        fallbacks = FALLBACK_SERIF if any(h in key for h in SERIF_HINT) else FALLBACK_SANS
        fb = next((f for f in fallbacks if self.has(f)), None)
        if fb is None:
            fb = next(iter(self.fams), "")
        scale = 1.0
        if key in WIDTH_EM and fb.lower() in WIDTH_EM:
            scale = WIDTH_EM[key] / WIDTH_EM[fb.lower()]
        return fb, scale, False


_FONT_INDEX = None


def font_index(extra_dirs=()):
    global _FONT_INDEX
    if _FONT_INDEX is None:
        _FONT_INDEX = FontIndex(extra_dirs)
    return _FONT_INDEX


@lru_cache(maxsize=256)
def _pil_font(path, index):
    from PIL import ImageFont
    return ImageFont.truetype(path, 200, index=index)


def measure(text, family, size_pt, bold=False, italic=False, family_ea=""):
    """Approximate rendered width of text in points."""
    fi = font_index()
    width = 0.0
    lat_fam, lat_scale, _ = fi.resolve(family)
    ea_fam, _, _ = fi.resolve(family_ea or "Noto Sans CJK SC")
    if not fi.has(ea_fam):
        ea_fam = lat_fam
    seg, seg_cjk = "", None

    def flush(s, cjk):
        if not s:
            return 0.0
        fam = ea_fam if cjk else lat_fam
        entry = fi.find(fam, bold, italic) if fam else None
        if entry is None:
            return len(s) * (1.0 if cjk else 0.5) * size_pt
        f = _pil_font(entry[0], entry[1])
        w = f.getlength(s) / 200 * size_pt
        if not cjk:
            w *= lat_scale
            if bold and not entry[2]:
                w *= 1.06
        return w
    for ch in text:
        c = is_cjk(ch)
        if seg_cjk is None or c == seg_cjk:
            seg += ch
            seg_cjk = c
        else:
            width += flush(seg, seg_cjk)
            seg, seg_cjk = ch, c
    width += flush(seg, seg_cjk)
    return width


def _tokens(runs):
    """Split runs into breakable tokens: (text, run, trailing_space). CJK characters break anywhere."""
    out = []
    for r in runs:
        if r.is_break:
            out.append(("\n", r))
            continue
        for m in re.finditer(r"[⺀-鿿가-힯豈-﫿＀-￯　-〿][，。、；：！？）》」』”’]*|[^\s⺀-鿿가-힯豈-﫿＀-￯　-〿]+\s*|\s+", r.text):
            out.append((m.group(0), r))
    return out


def text_height(tb: TextBody, width_emu: int, scale=1.0):
    """Estimated (height_emu, widest_line_emu, lines) of a text body laid out in a box width_emu wide."""
    avail = width_emu - tb.insets[0] - tb.insets[2]
    total = 0.0
    widest = 0.0
    nlines = 0
    fs = tb.font_scale * scale
    prev_after = 0.0
    for i, p in enumerate(tb.paras):
        sizes = [r.size * fs for r in p.runs if r.text or r.is_break] or [p.end_size * fs]
        maxsz = max(sizes)
        lines = []  # line widths in pt
        cur = 0.0
        first_avail = (avail - p.marL - p.indent) / EMU_PER_PT
        rest_avail = (avail - p.marL) / EMU_PER_PT
        lim = first_avail
        line_sizes = []
        cur_size = 0.0
        if p.bullet:
            cur = 0.0
        for tok, r in _tokens(p.runs):
            if tok == "\n":
                lines.append(cur)
                line_sizes.append(cur_size or r.size * fs)
                cur, cur_size, lim = 0.0, 0.0, rest_avail
                continue
            w = measure(tok, r.font, r.size * fs, r.bold, r.italic, r.font_ea)
            wt = measure(tok.rstrip(), r.font, r.size * fs, r.bold, r.italic, r.font_ea) if tok != tok.rstrip() else w
            if tb.wrap and cur > 0 and cur + wt > lim + 0.5:
                lines.append(cur)
                line_sizes.append(cur_size)
                cur, cur_size, lim = 0.0, 0.0, rest_avail
            # a single token longer than the line wraps by characters
            while tb.wrap and cur == 0 and wt > lim + 0.5 and len(tok.strip()) > 1:
                cut = len(tok)
                while cut > 1 and measure(tok[:cut], r.font, r.size * fs, r.bold, r.italic, r.font_ea) > lim:
                    cut -= 1
                lines.append(measure(tok[:cut], r.font, r.size * fs, r.bold, r.italic, r.font_ea))
                line_sizes.append(r.size * fs)
                tok = tok[cut:]
                lim = rest_avail
                w = measure(tok, r.font, r.size * fs, r.bold, r.italic, r.font_ea)
                wt = measure(tok.rstrip(), r.font, r.size * fs, r.bold, r.italic, r.font_ea)
            cur += w
            cur_size = max(cur_size, r.size * fs)
        lines.append(cur)
        line_sizes.append(cur_size or maxsz)
        for lw in lines:
            widest = max(widest, lw * EMU_PER_PT + p.marL + max(p.indent, 0))
        kind, val = p.line_spacing
        h = 0.0
        for s in line_sizes:
            h += (s * 1.2 * val * (1 - tb.line_reduction)) if kind == "pct" else val
        bef = p.space_before[1] * maxsz if p.space_before[0] == "pct" else p.space_before[1]
        aft = p.space_after[1] * maxsz if p.space_after[0] == "pct" else p.space_after[1]
        if i == 0:
            bef = 0.0
        total += max(bef, 0) + h + aft
        prev_after = aft
        nlines += len(lines)
    total -= prev_after * 0  # PowerPoint keeps the last paragraph's space after
    return round(total * EMU_PER_PT + tb.insets[1] + tb.insets[3]), round(widest + tb.insets[0] + tb.insets[2]), nlines
