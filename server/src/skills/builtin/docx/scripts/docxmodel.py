"""Reads a .docx/.dotx package for render.py and docx_text.py: parts and relationships, styles with
inheritance (docDefaults -> table style -> paragraph style -> character style -> direct formatting),
theme fonts and colours, numbering (list labels like "1.", "(a)", "一、", "•"), sections, headers and
footers, comments and footnotes. Not called directly.

Part of the Ardelva docx skill (Apache-2.0, see LICENSE.txt / NOTICE.txt).
"""

from __future__ import annotations

import posixpath
import re
import zipfile

from lxml import etree

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
NS = {
    "w": W_NS, "r": R_NS,
    "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
    "wp": "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing",
    "pic": "http://schemas.openxmlformats.org/drawingml/2006/picture",
    "wps": "http://schemas.microsoft.com/office/word/2010/wordprocessingShape",
    "v": "urn:schemas-microsoft-com:vml",
    "mc": "http://schemas.openxmlformats.org/markup-compatibility/2006",
    "c": "http://schemas.openxmlformats.org/drawingml/2006/chart",
    "m": "http://schemas.openxmlformats.org/officeDocument/2006/math",
}
REL_DOC = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"


def w(tag):
    return f"{{{W_NS}}}{tag}"


def wa(el, name, default=None):
    if el is None:
        return default
    v = el.get(w(name))
    return default if v is None else v


def local(el):
    return etree.QName(el).localname


def on(el):
    """Toggle property: <w:b/> or <w:b w:val="true|1|on"/> -> True; val=0/false/off -> False."""
    if el is None:
        return None
    v = el.get(w("val"))
    return v is None or v.lower() in ("1", "true", "on")


class Package:
    def __init__(self, path):
        self.zip = zipfile.ZipFile(path)
        self.names = set(self.zip.namelist())
        self._xml = {}
        self._rels = {}

    def read(self, name):
        return self.zip.read(name) if name in self.names else None

    def xml(self, name):
        if name not in self._xml:
            data = self.read(name)
            self._xml[name] = etree.fromstring(data, etree.XMLParser(resolve_entities=False, huge_tree=True)) if data else None
        return self._xml[name]

    def rels(self, part):
        if part not in self._rels:
            d, b = posixpath.split(part)
            root = self.xml(posixpath.join(d, "_rels", b + ".rels"))
            out = {}
            if root is not None:
                for r in root:
                    t = r.get("Target", "")
                    mode = r.get("TargetMode", "")
                    if mode != "External":
                        t = t.lstrip("/") if t.startswith("/") else posixpath.normpath(posixpath.join(d, t))
                    out[r.get("Id")] = (r.get("Type", "").rsplit("/", 1)[-1], t, mode)
            self._rels[part] = out
        return self._rels[part]


# ------------------------------------------------------------------ properties

def twip_pt(v, default=0.0):
    try:
        return int(float(v)) / 20
    except (TypeError, ValueError):
        return default


def parse_rpr(rpr):
    p = {}
    if rpr is None:
        return p
    for ch in rpr:
        n = local(ch)
        if n == "rFonts":
            for k, key in (("ascii", "ascii"), ("hAnsi", "hansi"), ("eastAsia", "ea"), ("asciiTheme", "ascii_t"),
                           ("hAnsiTheme", "hansi_t"), ("eastAsiaTheme", "ea_t")):
                v = ch.get(w(k))
                if v:
                    p[key] = v
        elif n in ("b", "i", "strike", "dstrike", "caps", "smallCaps", "vanish", "outline", "emboss"):
            p[n] = on(ch)
        elif n == "sz":
            try:
                p["sz"] = int(wa(ch, "val")) / 2
            except (TypeError, ValueError):
                pass
        elif n == "color":
            v = wa(ch, "val")
            if v and v != "auto":
                p["color"] = v
            elif v == "auto":
                p["color"] = "auto"
            if ch.get(w("themeColor")):
                p["color_theme"] = ch.get(w("themeColor"))
                p["color_tint"] = ch.get(w("themeTint")) or ch.get(w("themeShade"))
                p["color_shade"] = bool(ch.get(w("themeShade")))
        elif n == "u":
            p["u"] = wa(ch, "val", "single") not in ("none", "0")
        elif n == "highlight":
            p["highlight"] = wa(ch, "val")
        elif n == "shd":
            f = wa(ch, "fill")
            if f and f != "auto":
                p["shd"] = f
        elif n == "vertAlign":
            p["valign"] = wa(ch, "val")
        elif n == "spacing":
            p["spacing"] = twip_pt(wa(ch, "val"))
        elif n == "rStyle":
            p["rstyle"] = wa(ch, "val")
        elif n == "position":
            try:
                p["position"] = int(wa(ch, "val")) / 2
            except (TypeError, ValueError):
                pass
    return p


def parse_ppr(ppr):
    p = {}
    if ppr is None:
        return p
    for ch in ppr:
        n = local(ch)
        if n == "pStyle":
            p["pstyle"] = wa(ch, "val")
        elif n == "jc":
            p["jc"] = wa(ch, "val")
        elif n == "spacing":
            for k in ("before", "after"):
                if ch.get(w(k)) is not None:
                    p[k] = twip_pt(ch.get(w(k)))
            for k in ("beforeAutospacing", "afterAutospacing"):
                if on_attr(ch.get(w(k))):
                    p[k.replace("Autospacing", "")] = 14
            if ch.get(w("line")) is not None:
                p["line"] = int(float(ch.get(w("line"))))
                p["lineRule"] = ch.get(w("lineRule")) or "auto"
        elif n == "ind":
            for k, key in (("left", "left"), ("start", "left"), ("right", "right"), ("end", "right"),
                           ("firstLine", "firstLine"), ("hanging", "hanging")):
                if ch.get(w(k)) is not None:
                    p[key] = twip_pt(ch.get(w(k)))
            for k, key in (("firstLineChars", "firstLineChars"), ("leftChars", "leftChars"), ("hangingChars", "hangingChars")):
                if ch.get(w(k)) is not None:
                    try:
                        p[key] = int(ch.get(w(k))) / 100
                    except ValueError:
                        pass
            if "firstLine" in p and "hanging" in p and ch.get(w("hanging")) is not None:
                p.pop("firstLine")
        elif n == "numPr":
            il = ch.find(w("ilvl"))
            ni = ch.find(w("numId"))
            if ni is not None:
                p["numId"] = wa(ni, "val")
            if il is not None:
                p["ilvl"] = int(wa(il, "val", "0"))
        elif n in ("keepNext", "keepLines", "pageBreakBefore", "contextualSpacing", "widowControl"):
            p[n] = on(ch)
        elif n == "shd":
            f = wa(ch, "fill")
            if f and f != "auto":
                p["shd"] = f
        elif n == "pBdr":
            bd = {}
            for side in ch:
                if wa(side, "val") not in (None, "nil", "none"):
                    bd[local(side)] = (wa(side, "val"), int(wa(side, "sz", "4")) / 8, wa(side, "color", "auto"))
            p["pBdr"] = bd
        elif n == "outlineLvl":
            p["outline"] = int(wa(ch, "val", "9"))
        elif n == "tabs":
            p["tabs"] = [(wa(t, "val"), twip_pt(wa(t, "pos")), wa(t, "leader")) for t in ch]
        elif n == "rPr":
            pass
    return p


def on_attr(v):
    return v is not None and v.lower() in ("1", "true", "on")


# ------------------------------------------------------------------ styles

class Styles:
    def __init__(self, root):
        self.by_id = {}
        self.default = {}
        self.rdef, self.pdef = {}, {}
        if root is None:
            return
        dd = root.find(w("docDefaults"))
        if dd is not None:
            self.rdef = parse_rpr(dd.find(f"{w('rPrDefault')}/{w('rPr')}"))
            self.pdef = parse_ppr(dd.find(f"{w('pPrDefault')}/{w('pPr')}"))
        for st in root.findall(w("style")):
            sid = st.get(w("styleId"))
            typ = st.get(w("type"))
            self.by_id[sid] = st
            if on_attr(st.get(w("default"))) or st.get(w("default")) == "1":
                self.default[typ] = sid
        self._cache = {}

    def name(self, sid):
        st = self.by_id.get(sid)
        n = st.find(w("name")) if st is not None else None
        return wa(n, "val", sid) if n is not None else (sid or "")

    def chain(self, sid):
        out, seen = [], set()
        while sid and sid in self.by_id and sid not in seen:
            seen.add(sid)
            st = self.by_id[sid]
            out.append(st)
            b = st.find(w("basedOn"))
            sid = wa(b, "val")
        return list(reversed(out))

    def para(self, sid):
        """(pPr dict, rPr dict) of a paragraph style with inheritance."""
        key = ("p", sid)
        if key not in self._cache:
            pp, rp = {}, {}
            if not sid or sid not in self.by_id:
                sid = self.default.get("paragraph")
            for st in self.chain(sid):
                pp.update(parse_ppr(st.find(w("pPr"))))
                rp.update(parse_rpr(st.find(w("rPr"))))
            self._cache[key] = (pp, rp)
        return self._cache[key]

    def char(self, sid):
        key = ("r", sid)
        if key not in self._cache:
            rp = {}
            for st in self.chain(sid):
                rp.update(parse_rpr(st.find(w("rPr"))))
            self._cache[key] = rp
        return self._cache[key]

    def table(self, sid):
        """Table style: tblPr element chain, base pPr/rPr, conditional parts {type: (tcPr, pPr, rPr) elements}."""
        key = ("t", sid)
        if key not in self._cache:
            if not sid or sid not in self.by_id:
                sid = self.default.get("table")
            pp, rp, borders, shd, cond, cellmar = {}, {}, {}, None, {}, {}
            for st in self.chain(sid):
                pp.update(parse_ppr(st.find(w("pPr"))))
                rp.update(parse_rpr(st.find(w("rPr"))))
                tp = st.find(w("tblPr"))
                if tp is not None:
                    borders.update(parse_borders(tp.find(w("tblBorders"))))
                    cellmar.update(parse_cellmar(tp.find(w("tblCellMar"))))
                tc = st.find(w("tcPr"))
                if tc is not None and tc.find(w("shd")) is not None:
                    shd = wa(tc.find(w("shd")), "fill")
                for c in st.findall(w("tblStylePr")):
                    t = c.get(w("type"))
                    d = cond.setdefault(t, {"ppr": {}, "rpr": {}, "borders": {}, "shd": None})
                    d["ppr"].update(parse_ppr(c.find(w("pPr"))))
                    d["rpr"].update(parse_rpr(c.find(w("rPr"))))
                    tcp = c.find(w("tcPr"))
                    if tcp is not None:
                        d["borders"].update(parse_borders(tcp.find(w("tcBorders"))))
                        if tcp.find(w("shd")) is not None and wa(tcp.find(w("shd")), "fill") not in (None, "auto"):
                            d["shd"] = wa(tcp.find(w("shd")), "fill")
            self._cache[key] = {"ppr": pp, "rpr": rp, "borders": borders, "shd": shd, "cond": cond, "cellmar": cellmar}
        return self._cache[key]


def parse_borders(el):
    out = {}
    if el is None:
        return out
    for side in el:
        n = local(side).replace("start", "left").replace("end", "right")
        val = wa(side, "val")
        if val in ("nil", "none"):
            out[n] = None
        else:
            out[n] = (val, int(wa(side, "sz", "4")) / 8, wa(side, "color", "auto"))
    return out


def parse_cellmar(el):
    out = {}
    if el is None:
        return out
    for side in el:
        n = local(side).replace("start", "left").replace("end", "right")
        out[n] = twip_pt(wa(side, "w"))
    return out


# ------------------------------------------------------------------ numbering

def roman(n):
    vals = [(1000, "m"), (900, "cm"), (500, "d"), (400, "cd"), (100, "c"), (90, "xc"), (50, "l"), (40, "xl"), (10, "x"), (9, "ix"), (5, "v"), (4, "iv"), (1, "i")]
    out = ""
    for v, s in vals:
        while n >= v:
            out += s
            n -= v
    return out


CN = "〇一二三四五六七八九"


def chinese(n):
    if n <= 10:
        return "十" if n == 10 else CN[n]
    if n < 20:
        return "十" + CN[n % 10] if n % 10 else "十"
    if n < 100:
        return CN[n // 10] + "十" + (CN[n % 10] if n % 10 else "")
    return str(n)


def fmt_num(n, fmt):
    if fmt in ("decimal", None):
        return str(n)
    if fmt == "decimalZero":
        return f"{n:02d}"
    if fmt == "lowerLetter":
        return chr(96 + (n - 1) % 26 + 1) * ((n - 1) // 26 + 1)
    if fmt == "upperLetter":
        return chr(64 + (n - 1) % 26 + 1) * ((n - 1) // 26 + 1)
    if fmt == "lowerRoman":
        return roman(n)
    if fmt == "upperRoman":
        return roman(n).upper()
    if fmt in ("chineseCounting", "chineseCountingThousand", "ideographTraditional", "japaneseCounting", "taiwaneseCounting", "chineseLegalSimplified"):
        return chinese(n)
    if fmt in ("ideographDigital", "taiwaneseDigital", "japaneseDigitalTenThousand"):
        return "".join(CN[int(d)] for d in str(n))
    if fmt == "decimalEnclosedCircle" or fmt == "decimalEnclosedCircleChinese":
        return chr(0x2460 + n - 1) if 1 <= n <= 20 else str(n)
    if fmt == "decimalFullWidth":
        return "".join(chr(0xFF10 + int(d)) for d in str(n))
    if fmt == "decimalEnclosedParen":
        return f"({n})"
    if fmt == "none":
        return ""
    return str(n)


BULLET_MAP = {"": "•", "": "▪", "": "➢", "": "✓", "": "❖", "": "◆", "o": "◦",
              "": "■", "": "◇", "": "◆", "": "➔", "": "•", "": "•"}


class Numbering:
    def __init__(self, root, styles):
        self.abstract, self.nums = {}, {}
        self.counters = {}
        self.styles = styles
        if root is None:
            return
        for a in root.findall(w("abstractNum")):
            levels = {}
            link = a.find(w("numStyleLink"))
            for lvl in a.findall(w("lvl")):
                il = int(lvl.get(w("ilvl"), "0"))
                levels[il] = {
                    "start": int(wa(lvl.find(w("start")), "val", "1")),
                    "fmt": wa(lvl.find(w("numFmt")), "val", "decimal"),
                    "text": wa(lvl.find(w("lvlText")), "val", ""),
                    "ppr": parse_ppr(lvl.find(w("pPr"))),
                    "rpr": parse_rpr(lvl.find(w("rPr"))),
                    "suff": wa(lvl.find(w("suff")), "val", "tab"),
                    "legal": lvl.find(w("isLgl")) is not None,
                }
            self.abstract[a.get(w("abstractNumId"))] = {"levels": levels, "link": wa(link, "val")}
        for n in root.findall(w("num")):
            ov = {}
            for o in n.findall(w("lvlOverride")):
                so = o.find(w("startOverride"))
                if so is not None:
                    ov[int(o.get(w("ilvl"), "0"))] = int(wa(so, "val", "1"))
            self.nums[n.get(w("numId"))] = (wa(n.find(w("abstractNumId")), "val"), ov)

    def level(self, num_id, ilvl):
        if num_id not in self.nums:
            return None, None
        aid, ov = self.nums[num_id]
        a = self.abstract.get(aid)
        if a and not a["levels"] and a["link"]:  # numStyleLink -> style's numbering
            pp, _ = self.styles.para(a["link"])
            if pp.get("numId") and pp["numId"] != num_id:
                return self.level(pp["numId"], ilvl)
        if not a:
            return None, None
        return a["levels"].get(ilvl), (aid, ov)

    def label(self, num_id, ilvl):
        """Advance the counter for (list, level) and return (label text, level dict)."""
        lvl, key = self.level(num_id, ilvl)
        if lvl is None:
            return "", None
        aid, ov = key
        ck = num_id if ov else aid
        cnt = self.counters.setdefault(ck, {})
        if ilvl not in cnt:
            start = ov.get(ilvl, lvl["start"])
            cnt[ilvl] = start
        else:
            cnt[ilvl] += 1
        for deeper in [k for k in cnt if k > ilvl]:
            del cnt[deeper]
        a = self.abstract[aid]["levels"]
        text = lvl["text"]
        if lvl["fmt"] == "bullet":
            t = text or "•"
            return BULLET_MAP.get(t, t if t.isprintable() and ord(t[0]) < 0xF000 else "•"), lvl

        def rep(m):
            k = int(m.group(1)) - 1
            n = cnt.get(k, (a.get(k) or {}).get("start", 1))
            f = (a.get(k) or {}).get("fmt", "decimal")
            if lvl["legal"]:
                f = "decimal"
            return fmt_num(n, f)
        return re.sub(r"%(\d)", rep, text), lvl


# ------------------------------------------------------------------ theme

class Theme:
    SLOTS = {"dark1": "dk1", "light1": "lt1", "dark2": "dk2", "light2": "lt2", "text1": "dk1", "background1": "lt1",
             "text2": "dk2", "background2": "lt2", "accent1": "accent1", "accent2": "accent2", "accent3": "accent3",
             "accent4": "accent4", "accent5": "accent5", "accent6": "accent6", "hyperlink": "hlink", "followedHyperlink": "folHlink"}

    def __init__(self, root):
        self.colors, self.fonts = {}, {}
        if root is None:
            return
        a = NS["a"]
        cs = root.find(f".//{{{a}}}clrScheme")
        if cs is not None:
            for ch in cs:
                v = ch.find(f"{{{a}}}srgbClr")
                s = ch.find(f"{{{a}}}sysClr")
                self.colors[local(ch)] = v.get("val") if v is not None else (s.get("lastClr") if s is not None else "000000")
        for kind in ("major", "minor"):
            f = root.find(f".//{{{a}}}{kind}Font")
            if f is None:
                continue
            lat = f.find(f"{{{a}}}latin")
            ea = f.find(f"{{{a}}}ea")
            hans = f.find(f"{{{a}}}font[@script='Hans']")
            self.fonts[kind] = {"latin": lat.get("typeface") if lat is not None else "",
                                "ea": (ea.get("typeface") if ea is not None else "") or (hans.get("typeface") if hans is not None else "")}

    def font(self, ref):
        """minorHAnsi / majorEastAsia ... -> typeface"""
        if not ref:
            return None
        kind = "major" if ref.startswith("major") else "minor"
        f = self.fonts.get(kind, {})
        return f.get("ea") if "EastAsia" in ref else f.get("latin")

    def color(self, name):
        return self.colors.get(self.SLOTS.get(name, name))


# ------------------------------------------------------------------ document

class Docx:
    def __init__(self, path):
        self.path = path
        self.pkg = Package(path)
        root_rels = self.pkg.rels("")  # _rels/.rels
        if not root_rels:
            d = self.pkg.xml("_rels/.rels")
            root_rels = {r.get("Id"): (r.get("Type", "").rsplit("/", 1)[-1], r.get("Target", "").lstrip("/"), "") for r in d} if d is not None else {}
        main = next((t for (typ, t, _) in root_rels.values() if typ == "officeDocument"), "word/document.xml")
        self.main = main
        self.doc = self.pkg.xml(main)
        if self.doc is None:
            raise ValueError("not a Word document (no word/document.xml); legacy .doc must be re-saved as .docx")
        self.rels = self.pkg.rels(main)
        part = lambda typ: next((t for (ty, t, _) in self.rels.values() if ty == typ), None)  # noqa: E731
        self.styles = Styles(self.pkg.xml(part("styles")) if part("styles") else None)
        self.numbering = Numbering(self.pkg.xml(part("numbering")) if part("numbering") else None, self.styles)
        self.theme = Theme(self.pkg.xml(part("theme")) if part("theme") else None)
        st = self.pkg.xml(part("settings")) if part("settings") else None
        dt = st.find(w("defaultTabStop")) if st is not None else None
        self.default_tab = twip_pt(wa(dt, "val"), 36.0) if dt is not None else 36.0
        self.even_odd = st is not None and st.find(w("evenAndOddHeaders")) is not None and on(st.find(w("evenAndOddHeaders"))) is not False
        self.comments = {}
        cpart = part("comments")
        if cpart:
            for c in self.pkg.xml(cpart).findall(w("comment")):
                text = "\n".join("".join(t.text or "" for t in p.iter(w("t"))) for p in c.findall(w("p")))
                self.comments[c.get(w("id"))] = {"author": c.get(w("author"), ""), "date": c.get(w("date"), ""), "text": text}
        self.footnotes = {}
        fpart = part("footnotes")
        if fpart:
            for f in self.pkg.xml(fpart).findall(w("footnote")):
                if f.get(w("type")) in (None, "normal"):
                    self.footnotes[f.get(w("id"))] = f
        self.footnote_part = fpart

    @property
    def body(self):
        return self.doc.find(w("body"))

    def sections(self):
        """[(sectPr element, [block elements])] in order. Blocks: w:p / w:tbl (sdt unwrapped)."""
        out, cur = [], []
        for el in iter_blocks(self.body):
            if el.tag == w("sectPr"):
                out.append((el, cur))
                cur = []
                continue
            cur.append(el)
            sp = el.find(f"{w('pPr')}/{w('sectPr')}") if el.tag == w("p") else None
            if sp is not None:
                out.append((sp, cur))
                cur = []
        if cur:
            out.append((None, cur))
        return out

    def part_xml(self, rid, rels=None):
        rels = rels or self.rels
        if rid not in rels:
            return None, None
        target = rels[rid][1]
        return self.pkg.xml(target), target

    def image(self, rid, part=None):
        rels = self.pkg.rels(part) if part else self.rels
        if rid not in rels:
            return None, None
        typ, target, mode = rels[rid]
        if mode == "External":
            return None, target
        return self.pkg.read(target), target


def iter_blocks(parent):
    for el in parent:
        t = el.tag
        if t in (w("p"), w("tbl"), w("sectPr")):
            yield el
        elif t == w("sdt"):
            c = el.find(w("sdtContent"))
            if c is not None:
                yield from iter_blocks(c)
        elif t in (w("customXml"),) or local(el) in ("ins", "moveTo"):
            yield from iter_blocks(el)
        elif t == f"{{{NS['mc']}}}AlternateContent":
            ch = el.find(f"{{{NS['mc']}}}Choice")
            if ch is not None:
                yield from iter_blocks(ch)


def sect_info(sp):
    """Page geometry of a sectPr (twips -> pt). Defaults: A4 portrait, 1 inch margins."""
    info = {"w": 595.3, "h": 841.9, "top": 72, "right": 72, "bottom": 72, "left": 72, "header": 36, "footer": 36,
            "cols": 1, "col_space": 36, "titlePg": False, "type": "nextPage", "pgStart": None, "pgFmt": "decimal", "refs": {}}
    if sp is None:
        return info
    sz = sp.find(w("pgSz"))
    if sz is not None:
        info["w"], info["h"] = twip_pt(wa(sz, "w"), info["w"]), twip_pt(wa(sz, "h"), info["h"])
        if wa(sz, "orient") == "landscape" and info["w"] < info["h"]:
            info["w"], info["h"] = info["h"], info["w"]
    mar = sp.find(w("pgMar"))
    if mar is not None:
        for k in ("top", "right", "bottom", "left", "header", "footer"):
            if mar.get(w(k)) is not None:
                info[k] = abs(twip_pt(mar.get(w(k))))
    cols = sp.find(w("cols"))
    if cols is not None:
        info["cols"] = int(wa(cols, "num", "1"))
        info["col_space"] = twip_pt(wa(cols, "space", "720"))
    info["titlePg"] = on(sp.find(w("titlePg"))) or False
    t = sp.find(w("type"))
    if t is not None:
        info["type"] = wa(t, "val", "nextPage")
    pn = sp.find(w("pgNumType"))
    if pn is not None:
        if wa(pn, "start"):
            info["pgStart"] = int(wa(pn, "start"))
        info["pgFmt"] = wa(pn, "fmt", "decimal")
    for kind in ("headerReference", "footerReference"):
        for ref in sp.findall(w(kind)):
            info["refs"][(kind[:6], ref.get(w("type"), "default"))] = ref.get(f"{{{R_NS}}}id")
    return info
