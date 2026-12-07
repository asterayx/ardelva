"""Write a theme's colors, fonts and name into a deck (port of upstream apply_theme.js for python-pptx).

python-pptx cannot set theme colors or theme fonts, so a new deck keeps Office's stock palette
(blue / orange) and Calibri until this runs. Every color written as a scheme color
(MSO_THEME_COLOR.ACCENT_1, ...) and every "+mj-lt" / "+mn-lt" font then follows the theme.

    python scripts/apply_theme.py deck.pptx theme.json [out.pptx]
    python scripts/apply_theme.py deck.pptx '{"name": "Northwind", "colors": {...}}'

    import sys; sys.path.insert(0, "skills/pptx/scripts")
    from apply_theme import apply_theme
    apply_theme("deck.pptx", THEME)            # after prs.save("deck.pptx")

THEME = {
    "name": "Northwind",
    "headFontFace": "Georgia", "bodyFontFace": "Calibri",           # Latin heading / body fonts
    "headFontEa": "Noto Sans CJK SC", "bodyFontEa": "Noto Sans CJK SC",  # optional: Chinese/Japanese/Korean text
    "colors": {"dk1": "1F2328", "lt1": "FFFFFF", "dk2": "1E2761", "lt2": "EEF1F8",
               "accent1": "1E2761", "accent2": "CADCFC", "accent3": "F96167",
               "accent4": "2F3C7E", "accent5": "97BC62", "accent6": "B85042",
               "hlink": "1E2761", "folHlink": "6D2E46"},
}

Colors are six hex digits, no "#". The twelve colors may also sit beside "name" instead of in
"colors". Fonts are optional (missing = keep the deck's). Writes every theme part used by a
slide master (all masters, so a template with several masters stays consistent) and leaves
notes/handout themes alone. Raises, changing nothing, on a bad color, and on an <a:srgbClr>
anywhere in the deck whose value is not six hex digits (PowerPoint would refuse the file).
Works on .pptx and .potx.

Part of the Ardelva pptx skill, adapted from anthropics/skills (Apache-2.0, see LICENSE.txt / NOTICE.txt).
"""

import io
import json
import os
import posixpath
import re
import sys
import zipfile

from lxml import etree

A = "http://schemas.openxmlformats.org/drawingml/2006/main"
SLOTS = ["dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"]
RT_THEME = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme"


def _clean(s):
    return re.sub(r"[\x00-\x08\x0B\x0C\x0E-\x1F]", "", str(s))


def _master_themes(z):
    """Theme part names referenced by slide masters."""
    out = []
    for name in z.namelist():
        m = re.match(r"ppt/slideMasters/_rels/(slideMaster\d+\.xml)\.rels$", name)
        if not m:
            continue
        rels = etree.fromstring(z.read(name))
        for rel in rels:
            if rel.get("Type") == RT_THEME:
                target = posixpath.normpath(posixpath.join("ppt/slideMasters", rel.get("Target")))
                if target not in out:
                    out.append(target)
    return out or [n for n in z.namelist() if re.match(r"ppt/theme/theme\d+\.xml$", n)][:1]


def theme_xml(xml: bytes, theme: dict) -> bytes:
    if not theme or not theme.get("name"):
        raise ValueError("theme['name'] is required. Nothing was changed.")
    colors = theme.get("colors") or theme
    for k in SLOTS:
        if not re.fullmatch(r"[0-9A-Fa-f]{6}", str(colors.get(k, ""))):
            raise ValueError(f'theme colors.{k} is {colors.get(k)!r}; it must be six hex digits with no "#" (slots: {" ".join(SLOTS)}). Nothing was changed.')
    root = etree.fromstring(xml)
    name = _clean(theme["name"])
    root.set("name", name)
    cs = root.find(f".//{{{A}}}clrScheme")
    if cs is None:
        raise ValueError("the theme part has no <a:clrScheme>. Nothing was changed.")
    cs.set("name", name)
    for child in list(cs):
        cs.remove(child)
    for k in SLOTS:
        slot = etree.SubElement(cs, f"{{{A}}}{k}")
        etree.SubElement(slot, f"{{{A}}}srgbClr", val=str(colors[k]).upper())
    fs = root.find(f".//{{{A}}}fontScheme")
    if fs is not None:
        fs.set("name", name)
        for tag, lat_key, ea_key in (("majorFont", "headFontFace", "headFontEa"), ("minorFont", "bodyFontFace", "bodyFontEa")):
            f = fs.find(f"{{{A}}}{tag}")
            if f is None:
                continue
            for key, child in ((lat_key, "latin"), (ea_key, "ea")):
                if not theme.get(key):
                    continue
                el = f.find(f"{{{A}}}{child}")
                if el is None:
                    el = etree.SubElement(f, f"{{{A}}}{child}")
                el.set("typeface", _clean(theme[key]))
                for attr in ("panose", "pitchFamily", "charset"):
                    el.attrib.pop(attr, None)
            # PowerPoint shows CJK text in the script-specific font when <a:ea> is empty; make Hans follow the theme too
            if theme.get(ea_key):
                for s in f.findall(f"{{{A}}}font"):
                    if s.get("script") in ("Hans", "Hant"):
                        s.set("typeface", _clean(theme[ea_key]))
    return etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)


def apply_theme(deck_path, theme, out_path=None):
    out_path = out_path or deck_path
    with open(deck_path, "rb") as f:
        data = f.read()
    zin = zipfile.ZipFile(io.BytesIO(data))
    themes = _master_themes(zin)
    if not themes:
        raise ValueError(f"{deck_path} has no theme part. Nothing was changed.")
    new = {t: theme_xml(zin.read(t), theme) for t in themes}
    bad_re = re.compile(rb'<a:srgbClr val="((?![0-9A-Fa-f]{6}")[^"]*)"')
    for n in zin.namelist():
        if n.endswith(".xml") and n not in new:
            m = bad_re.search(zin.read(n))
            if m:
                raise ValueError(f"{n} has an <a:srgbClr> whose val is {m.group(1)[:40]!r}, not six hex digits; use RGBColor.from_string('RRGGBB') or a theme color there. Nothing was changed.")
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            if item.is_dir():
                continue
            zout.writestr(item, new.get(item.filename, zin.read(item.filename)))
    tmp = out_path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(out.getvalue())
    os.replace(tmp, out_path)
    return themes


def main():
    if len(sys.argv) < 3:
        sys.exit("usage: python apply_theme.py deck.pptx theme.json|'{json}' [out.pptx]")
    deck, src = sys.argv[1], sys.argv[2]
    try:
        theme = json.loads(src) if src.lstrip().startswith("{") else json.load(open(src, encoding="utf-8"))
    except Exception as e:
        sys.exit(f"Error: cannot read the theme as JSON ({e}). Nothing was changed.")
    out = sys.argv[3] if len(sys.argv) > 3 else deck
    try:
        parts = apply_theme(deck, theme, out)
    except ValueError as e:
        sys.exit(f"Error: {e}")
    print(f"Theme \"{theme['name']}\" written to {', '.join(parts)} in {out}")


if __name__ == "__main__":
    main()
