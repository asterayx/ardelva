"""python-pptx helpers for structured decks and templates.

    import sys; sys.path.insert(0, "skills/pptx/scripts")
    from pptx_helpers import *

    prs = new_deck()                              # 16:9, layouts rescaled to the wide slide
    prs = open_deck("template.potx")              # .pptx / .potx / .pptm
    print_layouts(prs)                            # every layout with its placeholders (idx, type, name)
    style_master(prs, title_pt=36, body_pts=(18, 16, 14), title_bold=True)
    s = prs.slides.add_slide(layout(prs, "Title Only"))
    fill_placeholder(s, 0, "Revenue grew 18%")     # by idx; keeps the placeholder's formatting
    set_alt_text(pic, "Bar chart of revenue by quarter")
    add_layout_picture(layout(prs, "Title Only"), "refs/logo.png", left, top, height=Inches(0.4))
    delete_slide(prs, prs.slides[0]); move_slide(prs, s, 0); duplicate_slide(prs, s)
    remove_empty_placeholders(s)
    style_chart(chart, font_pt=12)                # quiet axes / gridlines, theme accent colors

Part of the Ardelva pptx skill (Apache-2.0, see LICENSE.txt / NOTICE.txt).
"""

import copy
import os
import sys

from lxml import etree
from pptx.dml.color import RGBColor
from pptx.enum.dml import MSO_THEME_COLOR
from pptx.oxml.ns import qn
from pptx.util import Emu, Inches, Pt

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from deckmodel import open_presentation  # noqa: E402

__all__ = [
    "new_deck", "open_deck", "print_layouts", "layout", "style_master", "fill_placeholder", "set_alt_text",
    "add_layout_picture", "delete_slide", "delete_all_slides", "move_slide", "duplicate_slide", "remove_empty_placeholders",
    "style_chart", "theme_color", "save_as_template", "Emu", "Inches", "Pt", "RGBColor", "MSO_THEME_COLOR",
]

WIDE_W, WIDE_H = Inches(13.333), Inches(7.5)


def new_deck(widescreen=True):
    """Blank python-pptx deck. widescreen: 13.333" x 7.5" (16:9) with master and layouts rescaled to fit."""
    from pptx import Presentation

    prs = Presentation()
    if widescreen:
        sx = WIDE_W / prs.slide_width
        prs.slide_width, prs.slide_height = WIDE_W, WIDE_H
        for master in prs.slide_masters:
            for tree in [master.shapes] + [l.shapes for l in master.slide_layouts]:
                for sh in tree:
                    # only shapes with their own position; inherited ones follow the (already scaled) master
                    for xfrm in sh._element.xpath("./p:spPr/a:xfrm | ./p:xfrm | ./p:grpSpPr/a:xfrm"):
                        off, ext = xfrm.find(qn("a:off")), xfrm.find(qn("a:ext"))
                        if off is not None:
                            off.set("x", str(int(int(off.get("x", "0")) * sx)))
                        if ext is not None:
                            ext.set("cx", str(int(int(ext.get("cx", "0")) * sx)))
    return prs


def open_deck(path):
    """Presentation from a .pptx, .potx (template), .pptm or .ppsx. Save with .pptx; save_as_template() for .potx."""
    return open_presentation(path)


def save_as_template(prs, path):
    """Save as a real .potx (content type switched back to template)."""
    import io
    import zipfile

    buf = io.BytesIO()
    prs.save(buf)
    zin = zipfile.ZipFile(io.BytesIO(buf.getvalue()))
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zout:
        for it in zin.infolist():
            data = zin.read(it.filename)
            if it.filename == "[Content_Types].xml":
                data = data.replace(b"presentationml.presentation.main+xml", b"presentationml.template.main+xml")
            zout.writestr(it, data)


def print_layouts(prs):
    """List masters, layouts and their placeholders, so you can pick layouts and fill placeholders by idx."""
    for mi, master in enumerate(prs.slide_masters):
        print(f"Master {mi + 1}")
        for li, l in enumerate(master.slide_layouts):
            used = sum(1 for s in prs.slides if s.slide_layout == l)
            print(f"  [{li}] {l.name!r}" + (f"  (used by {used} slide{'s' if used != 1 else ''})" if used else ""))
            for ph in l.placeholders:
                pf = ph.placeholder_format
                print(f"      idx={pf.idx:<3} {str(pf.type).split(' ')[0]:<14} {ph.name!r}  at {Emu(ph.left).inches:.2f},{Emu(ph.top).inches:.2f}"
                      f" size {Emu(ph.width).inches:.2f}x{Emu(ph.height).inches:.2f} in")


def layout(prs, name):
    """Layout by name (case-insensitive, all masters). Raises with the available names if missing."""
    names = []
    for master in prs.slide_masters:
        for l in master.slide_layouts:
            names.append(l.name)
            if l.name.lower() == name.lower():
                return l
    raise KeyError(f"no layout {name!r}; available: {names}")


def style_master(prs, title_pt=None, body_pts=None, title_bold=None, title_align=None, body_space_before_pt=None):
    """Set the master text styles (titleStyle / bodyStyle levels 1..n) so every layout and slide inherits them."""
    for master in prs.slide_masters:
        tx = master._element.find(qn("p:txStyles"))
        if tx is None:
            continue
        ts, bs = tx.find(qn("p:titleStyle")), tx.find(qn("p:bodyStyle"))
        if ts is not None:
            lvl = ts.find(qn("a:lvl1pPr"))
            d = lvl.find(qn("a:defRPr")) if lvl is not None else None
            if d is not None:
                if title_pt:
                    d.set("sz", str(int(title_pt * 100)))
                if title_bold is not None:
                    d.set("b", "1" if title_bold else "0")
            if lvl is not None and title_align:
                lvl.set("algn", {"left": "l", "center": "ctr", "right": "r"}.get(title_align, title_align))
        if bs is not None and (body_pts or body_space_before_pt is not None):
            for i in range(9):
                lvl = bs.find(qn(f"a:lvl{i + 1}pPr"))
                if lvl is None:
                    continue
                d = lvl.find(qn("a:defRPr"))
                if body_pts and d is not None:
                    d.set("sz", str(int(body_pts[min(i, len(body_pts) - 1)] * 100)))
                if body_space_before_pt is not None:
                    sb = lvl.find(qn("a:spcBef"))
                    if sb is not None:
                        for c in list(sb):
                            sb.remove(c)
                        etree.SubElement(sb, qn("a:spcPts"), val=str(int(body_space_before_pt * 100)))
    # placeholders on layouts sometimes carry their own sizes; leave those (templates mean them)


def fill_placeholder(slide, idx, text_or_paras, level=0):
    """Fill placeholder idx with a string or a list of paragraphs (str or (str, level)). Keeps formatting by
    writing runs, never touching the layout's styles."""
    ph = slide.placeholders[idx]
    tf = ph.text_frame
    paras = [text_or_paras] if isinstance(text_or_paras, str) else list(text_or_paras)
    for i, item in enumerate(paras):
        text, lvl = (item, level) if isinstance(item, str) else item
        p = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
        p.level = lvl
        if p.runs:
            p.runs[0].text = text
            for r in p.runs[1:]:
                r._r.getparent().remove(r._r)
        else:
            p.add_run().text = text
    return ph


def set_alt_text(shape, text):
    """Alt text (descr) for screen readers; every picture and chart needs one."""
    shape._element._nvXxPr.cNvPr.set("descr", text)


def theme_color(font_or_fill, slot=MSO_THEME_COLOR.ACCENT_1, brightness=0.0):
    """Give a font or a fill a theme color (follows apply_theme). brightness -1..1 (lumMod/lumOff)."""
    from pptx.dml.fill import FillFormat

    if isinstance(font_or_fill, FillFormat):  # shape.fill, slide.background.fill
        font_or_fill.solid()
        target = font_or_fill.fore_color
    else:  # Font (run.font)
        target = font_or_fill.color
    target.theme_color = slot
    if brightness:
        target.brightness = brightness


def add_layout_picture(layout_obj, image, left, top, width=None, height=None, name="Logo", descr="Logo"):
    """Put a picture (a logo) on a layout or master so every slide using it shows it. python-pptx has no API for this."""
    from PIL import Image

    part = layout_obj.part
    image_part, rid = part.get_or_add_image_part(image)
    with Image.open(image if isinstance(image, str) else image) as im:
        iw, ih = im.size
    if width is None and height is None:
        height = Inches(0.5)
    if width is None:
        width = int(height * iw / ih)
    if height is None:
        height = int(width * ih / iw)
    tree = layout_obj.shapes._spTree
    ids = [int(e.get("id")) for e in tree.iter() if e.tag.endswith("}cNvPr") and e.get("id", "").isdigit()]
    from pptx.oxml.shapes.picture import CT_Picture

    pic = CT_Picture.new_pic(max(ids + [1]) + 1, name, descr, rid, int(left), int(top), int(width), int(height))
    tree.append(pic)
    return pic


def delete_slide(prs, slide):
    """Remove a slide (and its relationship) from the deck."""
    sldIdLst = prs.slides._sldIdLst
    for sldId in list(sldIdLst):
        if prs.part.related_part(sldId.rId) is slide.part:
            prs.part.drop_rel(sldId.rId)
            sldIdLst.remove(sldId)
            return
    raise ValueError("slide not in this presentation")


def delete_all_slides(prs):
    """Templates often ship sample slides; start clean but keep masters and layouts."""
    for s in list(prs.slides):
        delete_slide(prs, s)


def move_slide(prs, slide, new_index):
    sldIdLst = prs.slides._sldIdLst
    for sldId in list(sldIdLst):
        if prs.part.related_part(sldId.rId) is slide.part:
            sldIdLst.remove(sldId)
            sldIdLst.insert(new_index, sldId)
            return
    raise ValueError("slide not in this presentation")


def duplicate_slide(prs, slide, index=None):
    """Copy a slide (shapes, pictures, background, notes text) after the last slide or at index.
    Charts and embedded objects stay shared with the source (editing one changes both): rebuild those instead."""
    new = prs.slides.add_slide(slide.slide_layout)
    for sh in list(new.shapes):
        sh._element.getparent().remove(sh._element)
    rid_map = {}
    for rid, rel in slide.part.rels.items():
        if rel.is_external:
            rid_map[rid] = new.part.relate_to(rel.target_ref, rel.reltype, is_external=True)
        elif "notesSlide" in rel.reltype or "slideLayout" in rel.reltype:
            continue
        else:
            rid_map[rid] = new.part.relate_to(rel.target_part, rel.reltype)
    tree = new.shapes._spTree
    for el in slide.shapes._spTree:
        if el.tag.endswith("}nvGrpSpPr") or el.tag.endswith("}grpSpPr"):
            continue
        c = copy.deepcopy(el)
        for e in c.iter():
            for k, v in list(e.attrib.items()):
                if k.startswith("{http://schemas.openxmlformats.org/officeDocument/2006/relationships}") and v in rid_map:
                    e.set(k, rid_map[v])
        tree.append(c)
    bg = slide._element.cSld.find(qn("p:bg"))
    if bg is not None:
        new._element.cSld.insert(0, copy.deepcopy(bg))
    if slide.has_notes_slide and slide.notes_slide.notes_text_frame is not None:
        new.notes_slide.notes_text_frame.text = slide.notes_slide.notes_text_frame.text
    if index is not None:
        move_slide(prs, new, index)
    return new


def remove_empty_placeholders(slide):
    """Delete placeholders left empty (they show "Click to add text" in PowerPoint's editor)."""
    for sh in list(slide.placeholders):
        empty = sh.has_text_frame and not sh.text_frame.text.strip()
        if empty and sh._element.tag.endswith("}sp"):
            sh._element.getparent().remove(sh._element)


def style_chart(chart, font_pt=12, font_color=MSO_THEME_COLOR.TEXT_1, gridline_rgb="D9D9D9", colors=None, data_labels=None, legend=None):
    """Quiet, consistent chart styling: theme font at font_pt, light value gridlines, no category gridlines,
    series in theme accents (or colors = list of MSO_THEME_COLOR / 'RRGGBB'). data_labels=True shows values."""
    chart.font.size = Pt(font_pt)
    chart.font.color.theme_color = font_color
    chart.font.name = "+mn-lt"
    try:
        va = chart.value_axis
        va.has_major_gridlines = True
        va.major_gridlines.format.line.color.rgb = RGBColor.from_string(gridline_rgb)
        va.major_gridlines.format.line.width = Pt(0.75)
        va.format.line.fill.background()
        ca = chart.category_axis
        ca.has_major_gridlines = False
        ca.format.line.color.rgb = RGBColor.from_string(gridline_rgb)
    except (ValueError, AttributeError):
        pass  # pie / doughnut: no axes
    accents = colors or [MSO_THEME_COLOR.ACCENT_1, MSO_THEME_COLOR.ACCENT_2, MSO_THEME_COLOR.ACCENT_3,
                         MSO_THEME_COLOR.ACCENT_4, MSO_THEME_COLOR.ACCENT_5, MSO_THEME_COLOR.ACCENT_6]
    plot = chart.plots[0]
    is_pie = plot.__class__.__name__ in ("PiePlot", "DoughnutPlot")
    targets = list(plot.series[0].points) if is_pie and len(plot.series) == 1 else list(plot.series)
    for i, s in enumerate(targets):
        c = accents[i % len(accents)]
        fmt = s.format
        line_chart = plot.__class__.__name__.startswith("Line") or plot.__class__.__name__.startswith("XyPlot")
        if line_chart:
            fmt.line.width = Pt(2.25)
            col = fmt.line.color
        else:
            fmt.fill.solid()
            col = fmt.fill.fore_color
        if isinstance(c, str):
            col.rgb = RGBColor.from_string(c)
        else:
            col.theme_color = c
    if data_labels is not None:
        plot.has_data_labels = bool(data_labels)
        if data_labels:
            plot.data_labels.font.size = Pt(font_pt)
            plot.data_labels.show_value = True
    if legend is not None:
        chart.has_legend = bool(legend)
        if legend:
            from pptx.enum.chart import XL_LEGEND_POSITION
            chart.legend.position = XL_LEGEND_POSITION.BOTTOM
            chart.legend.include_in_layout = False
