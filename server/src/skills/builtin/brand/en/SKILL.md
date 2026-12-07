---
name: brand
description: Use for anything outward-facing — PowerPoint decks, Word documents, PDFs, reports, charts, posters, web pages or email templates — to apply the company's brand guidelines (colors, fonts, logo, templates). Also use when the user says "in our company style", "on brand", "use our template", or when the result goes to customers, partners or the public.
license: Apache-2.0 (see LICENSE.txt). Modeled on anthropics/skills brand-guidelines, see NOTICE.txt.
---

# Brand guidelines

The company's brand material lives on the [[Brand Guidelines]] page in the knowledge base (colors, fonts, logo usage rules; attachments hold the logo files and optional PowerPoint / Word templates). When this skill loads, that page is appended below and the attachments it links to are copied into the sandbox under `skills/brand/refs/` (same file names as in the knowledge base). The brand material is maintained only on that page; this skill only says how to use it.

## Check the material first

1. Read the "Brand Guidelines" page appended below. If it still starts with the "This is a template" line, or the colors are still the example values or say "(fill in)", it has not been filled in: tell the user "the brand guidelines aren't filled in yet, so I used neutral defaults — fill them in and I can redo it". Never invent brand colors.
2. Look at the list of referenced attachments: a `.potx` / `.pptx` is a PowerPoint template, `.dotx` / `.docx` a Word template, images are logos (often a version for dark and one for light backgrounds). Don't use what isn't there (no logo file → no logo), and don't fetch logos from the web.
3. Colors map to theme slots: `dk1`/`lt1` are the main dark text and light background, `dk2`/`lt2` the secondary dark and light, `accent1`–`accent6` the accents (chart series use them in this order), `hlink`/`folHlink` hyperlinks. Colors are six hex digits without `#`.

## PowerPoint

Load the `pptx` skill first (skill_load pptx) and follow it to build the deck and run QA. For the brand:

- **Use the company template when there is one:** `prs = open_deck("skills/brand/refs/<template>.potx")`, look at its layouts with `print_layouts(prs)` and `render.py <template> --layouts`, `delete_all_slides(prs)`, then add slides from those layouts and fill the placeholders. The template brings its own theme, fonts, logo and footer: **don't apply_theme** over it and don't add the logo again.
- **No template:** `new_deck()` → `style_master(...)` → slides → `prs.save()` → `apply_theme(path, THEME)` with the brand colors and fonts:
  ```python
  THEME = {"name": "<Company>", "headFontFace": "<heading font>", "bodyFontFace": "<body font>",
           "headFontEa": "<CJK heading font, optional>", "bodyFontEa": "<CJK body font, optional>",
           "colors": {"dk1": "...", "lt1": "...", "dk2": "...", "lt2": "...", "accent1": "...", "accent2": "...",
                      "accent3": "...", "accent4": "...", "accent5": "...", "accent6": "...", "hlink": "...", "folHlink": "..."}}
  ```
  If the guide gives fewer than 12 colors, derive the missing accents as lighter/darker variants of the given ones (same hue), use accent1 for `hlink` and dk2 for `folHlink`.
- **Put the logo on layouts or the master, never on each slide:** `add_layout_picture(prs.slide_master, "skills/brand/refs/logo.png", left, top, height=...)`, or only on the layouts that need it (a cover usually has a larger logo on the Title Slide layout). Use the light logo on dark layouts. Keep the aspect ratio and the clear space the guide asks for; never recolor, shadow, stretch or rotate it.
- Use theme colors (`theme_color(...)`) rather than hard-coded hex. In QA check against the brand palette: `check_deck.py deck.pptx --theme theme.json` (theme.json = THEME above).

## Word documents

Use python-docx.

- **Start from the .dotx / .docx template when there is one** (styles, header/footer and logo are in it). python-docx won't open a .dotx directly; patch the content type first:
  ```python
  import io, zipfile
  from docx import Document

  def open_docx(path):
      data = open(path, "rb").read()
      z = zipfile.ZipFile(io.BytesIO(data))
      ct = z.read("[Content_Types].xml")
      if b"wordprocessingml.template.main+xml" not in ct:
          return Document(io.BytesIO(data))
      out = io.BytesIO()
      with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zo:
          for it in z.infolist():
              b = z.read(it.filename)
              if it.filename == "[Content_Types].xml":
                  b = b.replace(b"wordprocessingml.template.main+xml", b"wordprocessingml.document.main+xml")
              zo.writestr(it, b)
      out.seek(0)
      return Document(out)

  doc = open_docx("skills/brand/refs/<template>.dotx")
  for p in list(doc.paragraphs):          # sample body text (headers/footers stay)
      p._element.getparent().remove(p._element)
  ```
  Then write content using only the template's styles: `doc.add_heading(..., level=1)`, `doc.add_paragraph(..., style="List Bullet")`; `[s.name for s in doc.styles]` lists them. Save as `.docx`.
- **No template:** after `Document()`, change the styles first, then write — style, don't format paragraph by paragraph:
  ```python
  from docx.shared import Pt, RGBColor
  from docx.oxml.ns import qn

  def style_font(style, latin, ea, size=None, color=None, bold=None):
      f = style.font
      f.name = latin
      style.element.get_or_add_rPr().get_or_add_rFonts().set(qn("w:eastAsia"), ea)   # CJK font
      if size: f.size = Pt(size)
      if color: f.color.rgb = RGBColor.from_string(color)
      if bold is not None: f.bold = bold

  style_font(doc.styles["Normal"], "<body font>", "<CJK body font>", 11, "<dk1>")
  for lvl, size in ((1, 18), (2, 14), (3, 12)):
      style_font(doc.styles[f"Heading {lvl}"], "<heading font>", "<CJK heading font>", size, "<accent1>", True)
  ```
  The logo goes in the header: `doc.sections[0].header.paragraphs[0].add_run().add_picture("skills/brand/refs/logo.png", height=Cm(1))`, not in the body. Table header rows: accent1 fill, lt1 text.

## Charts, PDF, web

- **matplotlib:** series colors in accent1→accent6 order; text in dk1; very light gray gridlines; the brand font (if it isn't installed in the sandbox, Noto Sans CJK SC — say so when delivering).
  ```python
  import matplotlib.pyplot as plt
  plt.rcParams["axes.prop_cycle"] = plt.cycler(color=["#" + c for c in ACCENTS])
  ```
- **HTML / PDF:** colors as CSS variables (`--brand-accent1: #...`), headings and body in the guide's fonts (with fallbacks), the logo file placed as is.

## Principles

- The brand guide wins over the pptx skill's palette suggestions: with brand colors, don't pick "nicer" ones.
- Don't invent brand material: colors, fonts, slogans or logos the guide doesn't have are not added; ask if needed.
- Use only the logo files provided; keep proportions and minimum size; no recoloring or effects.
- Keep contrast: light text and the light logo on dark backgrounds.
- When delivering, say briefly which brand elements were used (template / theme colors / logo) and which were missing.
