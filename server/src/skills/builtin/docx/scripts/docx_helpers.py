"""python-docx helpers for building and editing Word documents.

    import sys; sys.path.insert(0, "skills/docx/scripts")
    from docx_helpers import *

    doc = open_docx("skills/品牌/refs/公司模板.dotx")   # .docx or .dotx (template content type patched in memory)
    clear_body(doc)                                      # drop the template's sample content, keep section/header/footer
    doc = new_document(page="A4", margins_cm=(2.5, 2.2, 2.5, 2.2))   # or start blank
    style_fonts(doc, latin="Calibri", ea="Noto Sans CJK SC", size=11, color="1F2328")
    style_headings(doc, latin="Georgia", ea="Noto Sans CJK SC", color="1E3A5F", sizes=(16, 14, 12))
    add_toc(doc, levels="1-3")                           # TOC field; Word fills it in on open
    add_page_number(doc.sections[0], "第 {PAGE} 页 / 共 {NUMPAGES} 页")
    p = add_list(doc, ["第一点", ("子项", 1), "第二点"], numbered=True)
    t = add_table(doc, rows, header=True, widths_cm=[4, 3, 3], header_fill="1E3A5F", header_color="FFFFFF")
    add_picture(doc, "chart.png", width_cm=15, alt="2025 年各季度收入", caption="图 1  各季度收入")
    add_comment(doc, paragraph.runs[0], "请核对这个数字", author="Claude")
    doc.save("output/report.docx")

Part of the Ardelva docx skill (Apache-2.0, see LICENSE.txt / NOTICE.txt).
"""

from __future__ import annotations

import io
import re
import zipfile

from docx import Document
from docx.enum.section import WD_ORIENT
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_BREAK
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor

__all__ = ["open_docx", "new_document", "clear_body", "set_page", "add_section", "style_fonts", "style_headings",
           "set_run_font", "add_toc", "add_field", "add_page_number", "update_fields_on_open", "add_list",
           "restart_numbering", "add_table", "set_cell_fill", "set_cell_borders", "set_repeat_header",
           "set_col_widths", "add_picture", "add_caption", "add_hyperlink", "add_comment", "page_break",
           "keep_with_next", "set_alt_text", "Pt", "Cm", "RGBColor", "WD_ALIGN_PARAGRAPH", "WD_BREAK", "qn"]

PAGES = {"A4": (21.0, 29.7), "A3": (29.7, 42.0), "A5": (14.8, 21.0), "Letter": (21.59, 27.94), "Legal": (21.59, 35.56)}


# ------------------------------------------------------------------ open / new

def open_docx(path):
    """Open a .docx or .dotx (python-docx refuses the template content type; it is patched in memory).
    Save the result as .docx."""
    data = open(path, "rb").read()
    z = zipfile.ZipFile(io.BytesIO(data))
    ct = z.read("[Content_Types].xml")
    if b"wordprocessingml.template.main+xml" not in ct and b"macroEnabledTemplate" not in ct:
        return Document(io.BytesIO(data))
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zo:
        for it in z.infolist():
            b = z.read(it.filename)
            if it.filename == "[Content_Types].xml":
                b = b.replace(b"application/vnd.ms-word.template.macroEnabledTemplate.main+xml",
                              b"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml")
                b = b.replace(b"wordprocessingml.template.main+xml", b"wordprocessingml.document.main+xml")
            zo.writestr(it, b)
    out.seek(0)
    return Document(out)


def new_document(page="A4", landscape=False, margins_cm=(2.54, 2.54, 2.54, 2.54)):
    """A blank document with the page set (python-docx's default template is US Letter)."""
    doc = Document()
    set_page(doc.sections[0], page, landscape, margins_cm)
    return doc


def clear_body(doc, keep_section=True):
    """Remove all paragraphs and tables from the body (templates' sample text). Headers/footers and the
    final section properties stay."""
    body = doc.element.body
    for child in list(body):
        if child.tag == qn("w:sectPr") and keep_section:
            continue
        body.remove(child)
    return doc


def set_page(section, page="A4", landscape=False, margins_cm=None, header_cm=None, footer_cm=None):
    w, h = PAGES.get(page, page) if isinstance(page, str) else page
    if landscape:
        w, h = max(w, h), min(w, h)
        section.orientation = WD_ORIENT.LANDSCAPE
    else:
        section.orientation = WD_ORIENT.PORTRAIT
    section.page_width, section.page_height = Cm(w), Cm(h)
    if margins_cm:
        t, r, b, l = margins_cm
        section.top_margin, section.right_margin, section.bottom_margin, section.left_margin = Cm(t), Cm(r), Cm(b), Cm(l)
    if header_cm is not None:
        section.header_distance = Cm(header_cm)
    if footer_cm is not None:
        section.footer_distance = Cm(footer_cm)
    return section


def add_section(doc, landscape=None, page=None, new_page=True):
    """Start a new section (e.g. a landscape page for a wide table). Headers/footers continue from the previous one.
    A "different first page" setting is not carried over (it would blank the new section's first header)."""
    from docx.enum.section import WD_SECTION
    prev = doc.sections[-1]
    sec = doc.add_section(WD_SECTION.NEW_PAGE if new_page else WD_SECTION.CONTINUOUS)
    sec.different_first_page_header_footer = False
    if landscape is not None or page:
        w, h = (prev.page_width, prev.page_height) if not page else tuple(Cm(x) for x in PAGES.get(page, page))
        lo = landscape if landscape is not None else prev.orientation == WD_ORIENT.LANDSCAPE
        sec.orientation = WD_ORIENT.LANDSCAPE if lo else WD_ORIENT.PORTRAIT
        sec.page_width, sec.page_height = (max(w, h), min(w, h)) if lo else (min(w, h), max(w, h))
    return sec


# ------------------------------------------------------------------ styles and fonts

def set_run_font(target, latin=None, ea=None, size=None, color=None, bold=None, italic=None):
    """Font on a run or a style (font + East Asian font: without w:eastAsia Word picks its own CJK font)."""
    font = target.font
    if latin:
        font.name = latin
    el = target.element if hasattr(target, "element") else target._element
    rpr = el.get_or_add_rPr()
    if latin or ea:
        rfonts = rpr.get_or_add_rFonts()
        if latin:
            rfonts.set(qn("w:ascii"), latin)
            rfonts.set(qn("w:hAnsi"), latin)
        if ea:
            rfonts.set(qn("w:eastAsia"), ea)
        for a in ("w:asciiTheme", "w:hAnsiTheme", "w:eastAsiaTheme"):
            if rfonts.get(qn(a)) is not None and ((latin and a != "w:eastAsiaTheme") or (ea and a == "w:eastAsiaTheme")):
                del rfonts.attrib[qn(a)]
    if size:
        font.size = Pt(size)
    if color:
        font.color.rgb = RGBColor.from_string(color.lstrip("#").upper())
    if bold is not None:
        font.bold = bold
    if italic is not None:
        font.italic = italic
    return target


def style_fonts(doc, latin="Calibri", ea="Noto Sans CJK SC", size=11, color=None, line_spacing=None, space_after=6):
    """Body text: the Normal style (every other style inherits from it) and the document defaults."""
    normal = doc.styles["Normal"]
    set_run_font(normal, latin, ea, size, color)
    pf = normal.paragraph_format
    if line_spacing:
        pf.line_spacing = line_spacing
    if space_after is not None:
        pf.space_after = Pt(space_after)
    # docDefaults too, so tables and footnotes follow
    rpr_default = doc.styles.element.find(qn("w:docDefaults"))
    if rpr_default is not None:
        rf = rpr_default.find(".//" + qn("w:rFonts"))
        if rf is not None:
            for a in ("w:asciiTheme", "w:hAnsiTheme", "w:eastAsiaTheme", "w:cstheme"):
                rf.attrib.pop(qn(a), None)
            rf.set(qn("w:ascii"), latin)
            rf.set(qn("w:hAnsi"), latin)
            rf.set(qn("w:eastAsia"), ea)
    return doc


def style_headings(doc, latin="Georgia", ea="Noto Sans CJK SC", color="1F3864", sizes=(16, 14, 12, 11), bold=True,
                   space_before=(18, 12, 10, 8), space_after=(8, 6, 4, 4), title_size=26):
    """Heading 1..n (and Title): font, size, colour, spacing, keep with next. TOC entries come from these styles."""
    for i, size in enumerate(sizes, 1):
        st = doc.styles[f"Heading {i}"]
        set_run_font(st, latin, ea, size, color, bold, False)
        pf = st.paragraph_format
        pf.space_before = Pt(space_before[min(i - 1, len(space_before) - 1)])
        pf.space_after = Pt(space_after[min(i - 1, len(space_after) - 1)])
        pf.keep_with_next = True
    try:
        set_run_font(doc.styles["Title"], latin, ea, title_size, color, bold)
    except KeyError:
        pass
    return doc


# ------------------------------------------------------------------ fields

def add_field(paragraph, instr, placeholder=""):
    """Insert a complex field (PAGE, NUMPAGES, TOC \\o "1-3" \\h \\z \\u, SEQ Figure \\* ARABIC, DATE ...)."""
    def fld(t):
        r = OxmlElement("w:r")
        f = OxmlElement("w:fldChar")
        f.set(qn("w:fldCharType"), t)
        if t == "begin":
            f.set(qn("w:dirty"), "true")
        r.append(f)
        return r
    p = paragraph._p
    p.append(fld("begin"))
    r = OxmlElement("w:r")
    it = OxmlElement("w:instrText")
    it.set(qn("xml:space"), "preserve")
    it.text = f" {instr} "
    r.append(it)
    p.append(r)
    p.append(fld("separate"))
    r = OxmlElement("w:r")
    t = OxmlElement("w:t")
    t.set(qn("xml:space"), "preserve")
    t.text = placeholder
    r.append(t)
    p.append(r)
    p.append(fld("end"))
    return paragraph


def update_fields_on_open(doc):
    """Ask Word to refresh fields (TOC, page refs) when the document opens."""
    settings = doc.settings.element
    el = settings.find(qn("w:updateFields"))
    if el is None:
        el = OxmlElement("w:updateFields")
        settings.append(el)
    el.set(qn("w:val"), "true")
    return doc


def add_toc(doc, levels="1-3", title="目录", title_style="TOC Heading", placeholder=None):
    """A table of contents field. python-docx can't compute page numbers: the field is marked dirty so
    Word updates it on open (WPS: right-click > Update field). The placeholder lists the headings
    already in the document (call add_toc after writing them, then move it with `move_before`)."""
    if title:
        try:
            doc.add_paragraph(title, style=title_style)
        except KeyError:
            doc.add_paragraph(title, style="Heading 1")
    p = doc.add_paragraph()
    if placeholder is None:
        lo, hi = (int(x) for x in levels.split("-"))
        heads = [(int(m.group(1)), par.text) for par in doc.paragraphs
                 if (m := re.match(r"Heading (\d)", par.style.name or "")) and lo <= int(m.group(1)) <= hi and par.text.strip()]
        placeholder = "\n".join("    " * (lv - lo) + t for lv, t in heads) or "（打开文档时更新目录 / Update field to build the table of contents）"
    add_field(p, f'TOC \\o "{levels}" \\h \\z \\u', "")
    # the placeholder result: one line per heading, inside the field result
    runs = p._p.findall(qn("w:r"))
    res_run = runs[-2]
    t = res_run.find(qn("w:t"))
    lines = placeholder.split("\n")
    t.text = lines[0]
    for line in lines[1:]:
        br = OxmlElement("w:br")
        res_run.append(br)
        t2 = OxmlElement("w:t")
        t2.set(qn("xml:space"), "preserve")
        t2.text = line
        res_run.append(t2)
    update_fields_on_open(doc)
    return p


def add_page_number(section, fmt="{PAGE} / {NUMPAGES}", footer=True, align="center", size=9):
    """Page number in the footer (or header): fmt with {PAGE} and {NUMPAGES}, e.g. '第 {PAGE} 页 / 共 {NUMPAGES} 页'."""
    part = section.footer if footer else section.header
    part.is_linked_to_previous = False
    p = part.paragraphs[0] if part.paragraphs and not part.paragraphs[0].text.strip() else part.add_paragraph()
    p.alignment = {"left": WD_ALIGN_PARAGRAPH.LEFT, "center": WD_ALIGN_PARAGRAPH.CENTER, "right": WD_ALIGN_PARAGRAPH.RIGHT}[align]
    for piece in re.split(r"(\{PAGE\}|\{NUMPAGES\})", fmt):
        if piece in ("{PAGE}", "{NUMPAGES}"):
            add_field(p, piece.strip("{}"), "1")
        elif piece:
            p.add_run(piece)
    for r in p._p.iter(qn("w:r")):
        rpr = r.find(qn("w:rPr"))
        if rpr is None:
            rpr = OxmlElement("w:rPr")
            r.insert(0, rpr)
        sz = OxmlElement("w:sz")
        sz.set(qn("w:val"), str(int(size * 2)))
        rpr.append(sz)
    return p


# ------------------------------------------------------------------ lists

def add_list(doc_or_cell, items, numbered=False, style=None, restart=True):
    """Bulleted or numbered list using the built-in List Bullet / List Number styles (levels 2-3 via
    'List Bullet 2'...). items: "text" or ("text", level). Returns the paragraphs.
    Never type '•' or '1.' yourself."""
    base = style or ("List Number" if numbered else "List Bullet")
    paras = []
    for it in items:
        text, level = (it, 0) if isinstance(it, str) else it
        name = base if level == 0 else f"{base} {level + 1}"
        paras.append(doc_or_cell.add_paragraph(text, style=name))
    if numbered and restart and paras:
        restart_numbering(paras[0], paragraphs=paras)
    return paras


def restart_numbering(paragraph, start=1, paragraphs=None):
    """Make a numbered list start again at `start` (a new w:num pointing at the same abstract numbering).
    Applies to `paragraphs` that share this paragraph's style (default: this one and the directly
    following paragraphs in the same style)."""
    doc_part = paragraph.part
    numbering = doc_part.numbering_part.numbering_definitions._numbering
    style = paragraph.style
    numpr = paragraph._p.pPr.numPr if paragraph._p.pPr is not None and paragraph._p.pPr.numPr is not None else None
    num_id = None
    if numpr is not None and numpr.numId is not None:
        num_id = numpr.numId.val
    else:
        st = style
        while st is not None and num_id is None:
            ppr = st.element.pPr
            if ppr is not None and ppr.numPr is not None and ppr.numPr.numId is not None:
                num_id = ppr.numPr.numId.val
            st = st.base_style
    if num_id is None:
        return paragraph
    num = next((n for n in numbering.findall(qn("w:num")) if n.get(qn("w:numId")) == str(num_id)), None)
    if num is None:
        return paragraph
    abs_id = num.find(qn("w:abstractNumId")).get(qn("w:val"))
    new_id = max(int(n.get(qn("w:numId"))) for n in numbering.findall(qn("w:num"))) + 1
    new = OxmlElement("w:num")
    new.set(qn("w:numId"), str(new_id))
    a = OxmlElement("w:abstractNumId")
    a.set(qn("w:val"), abs_id)
    new.append(a)
    for lvl in range(9):
        ov = OxmlElement("w:lvlOverride")
        ov.set(qn("w:ilvl"), str(lvl))
        so = OxmlElement("w:startOverride")
        so.set(qn("w:val"), str(start))
        ov.append(so)
        new.append(ov)
    numbering.append(new)
    # apply to this paragraph and the directly following ones in the same style
    from docx.text.paragraph import Paragraph
    if paragraphs is None:
        paragraphs, el = [], paragraph._p
        while el is not None and el.tag == qn("w:p") and Paragraph(el, paragraph._parent).style.name == style.name:
            paragraphs.append(Paragraph(el, paragraph._parent))
            el = el.getnext()
    for par in paragraphs:
        if par.style.name != style.name:
            continue
        npr = par._p.get_or_add_pPr().get_or_add_numPr()
        npr.get_or_add_ilvl().val = npr.ilvl.val if npr.ilvl is not None and npr.ilvl.val is not None else 0
        npr.get_or_add_numId().val = new_id
    return paragraph


# ------------------------------------------------------------------ tables

def set_cell_fill(cell, hex_color):
    tcPr = cell._tc.get_or_add_tcPr()
    for old in tcPr.findall(qn("w:shd")):
        tcPr.remove(old)
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")       # never "solid": that renders black in some viewers
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), hex_color.lstrip("#").upper())
    tcPr.append(shd)
    return cell


def set_cell_borders(cell, color="BFBFBF", size=4, sides=("top", "left", "bottom", "right")):
    tcPr = cell._tc.get_or_add_tcPr()
    b = tcPr.find(qn("w:tcBorders"))
    if b is None:
        b = OxmlElement("w:tcBorders")
        tcPr.append(b)
    for s in sides:
        e = OxmlElement(f"w:{s}")
        e.set(qn("w:val"), "single")
        e.set(qn("w:sz"), str(size))
        e.set(qn("w:color"), color)
        b.append(e)
    return cell


def set_repeat_header(row):
    """Repeat this row at the top of every page the table continues on."""
    trPr = row._tr.get_or_add_trPr()
    el = OxmlElement("w:tblHeader")
    el.set(qn("w:val"), "true")
    trPr.append(el)
    # and don't let rows split across pages
    return row


def set_col_widths(table, widths_cm):
    """Column widths that Word, WPS and Google Docs all respect: the grid and every cell."""
    table.autofit = False
    grid = table._tbl.tblGrid
    cols = grid.findall(qn("w:gridCol"))
    for gc, w in zip(cols, widths_cm):
        gc.set(qn("w:w"), str(int(Cm(w) / 635)))  # twips
    for row in table.rows:
        for cell, w in zip(row.cells, widths_cm):
            cell.width = Cm(w)
    return table


def add_table(doc_or_cell, rows, header=True, widths_cm=None, style="Table Grid", header_fill="1F3864",
              header_color="FFFFFF", font_size=None, align_numbers=True, zebra=None, border_color=None):
    """A table from a list of rows (first row = header when header=True). Numbers right-aligned.
    zebra: fill colour for every other body row."""
    nrows, ncols = len(rows), max(len(r) for r in rows)
    t = doc_or_cell.add_table(rows=nrows, cols=ncols)
    try:
        t.style = style
    except Exception:
        pass
    t.alignment = WD_TABLE_ALIGNMENT.CENTER
    for i, row in enumerate(rows):
        for j in range(ncols):
            val = row[j] if j < len(row) else ""
            cell = t.cell(i, j)
            cell.text = "" if val is None else str(val)
            par = cell.paragraphs[0]
            par.paragraph_format.space_after = Pt(0)
            run = par.runs[0] if par.runs else par.add_run()
            if font_size:
                run.font.size = Pt(font_size)
            is_num = isinstance(val, (int, float)) or (isinstance(val, str) and re.fullmatch(r"[-+(]?[¥$€£]?[\d,]+(\.\d+)?%?\)?", val.strip() or "x"))
            if align_numbers and is_num and not (header and i == 0):
                par.alignment = WD_ALIGN_PARAGRAPH.RIGHT
            if header and i == 0:
                run.font.bold = True
                if header_fill:
                    set_cell_fill(cell, header_fill)
                if header_color:
                    run.font.color.rgb = RGBColor.from_string(header_color)
            elif zebra and i % 2 == 0:
                set_cell_fill(cell, zebra)
            if border_color:
                set_cell_borders(cell, border_color)
    if header:
        set_repeat_header(t.rows[0])
    if widths_cm:
        set_col_widths(t, widths_cm)
    return t


# ------------------------------------------------------------------ pictures, captions, links, comments

def set_alt_text(inline_shape, text):
    docpr = inline_shape._inline.docPr
    docpr.set("descr", text)
    return inline_shape


def add_picture(doc, path, width_cm=None, height_cm=None, alt=None, caption=None, align="center"):
    """A picture in its own paragraph (centred), with alt text and an optional caption below."""
    p = doc.add_paragraph()
    p.alignment = {"left": WD_ALIGN_PARAGRAPH.LEFT, "center": WD_ALIGN_PARAGRAPH.CENTER, "right": WD_ALIGN_PARAGRAPH.RIGHT}[align]
    p.paragraph_format.keep_with_next = bool(caption)
    run = p.add_run()
    shape = run.add_picture(path, width=Cm(width_cm) if width_cm else None, height=Cm(height_cm) if height_cm else None)
    if alt:
        set_alt_text(shape, alt)
    if caption:
        add_caption(doc, caption)
    return shape


def add_caption(doc, text, label=None, align="center"):
    """Caption paragraph ('Caption' style). With label='图' or 'Figure' a SEQ field numbers it: label + number + text."""
    try:
        p = doc.add_paragraph(style="Caption")
    except KeyError:
        p = doc.add_paragraph()
    p.alignment = {"left": WD_ALIGN_PARAGRAPH.LEFT, "center": WD_ALIGN_PARAGRAPH.CENTER}[align]
    if label:
        p.add_run(f"{label} ")
        n = sum(1 for par in doc.paragraphs if par.style.name == "Caption" and par.text.startswith(label))
        add_field(p, f"SEQ {label} \\* ARABIC", str(max(n, 1)))
        p.add_run("  " + text)
    else:
        p.add_run(text)
    return p


def add_hyperlink(paragraph, url, text, color="0563C1", underline=True):
    part = paragraph.part
    r_id = part.relate_to(url, "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink", is_external=True)
    h = OxmlElement("w:hyperlink")
    h.set(qn("r:id"), r_id)
    r = OxmlElement("w:r")
    rpr = OxmlElement("w:rPr")
    st = OxmlElement("w:rStyle")
    st.set(qn("w:val"), "Hyperlink")
    rpr.append(st)
    c = OxmlElement("w:color")
    c.set(qn("w:val"), color)
    rpr.append(c)
    if underline:
        u = OxmlElement("w:u")
        u.set(qn("w:val"), "single")
        rpr.append(u)
    r.append(rpr)
    t = OxmlElement("w:t")
    t.text = text
    t.set(qn("xml:space"), "preserve")
    r.append(t)
    h.append(r)
    paragraph._p.append(h)
    return h


def add_comment(doc, runs, text, author="Claude", initials="C"):
    """A Word comment anchored on a run or list of runs (python-docx >= 1.2)."""
    if not hasattr(doc, "add_comment"):
        raise RuntimeError("python-docx >= 1.2 needed; or use scripts/comment.py on the unpacked document")
    return doc.add_comment(runs, text=text, author=author, initials=initials)


def page_break(doc):
    doc.add_paragraph().add_run().add_break(WD_BREAK.PAGE)


def keep_with_next(paragraph, on=True):
    paragraph.paragraph_format.keep_with_next = on
    return paragraph
