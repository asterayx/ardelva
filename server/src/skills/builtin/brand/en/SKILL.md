---
name: brand
description: Use for anything outward-facing — PowerPoint decks, Word documents, Excel workbooks, PDFs, reports, charts, posters, web pages or email templates — to apply the company's brand guidelines (colors, fonts, logo, templates). Also use when the user says "in our company style", "on brand", "use our template", or when the result goes to customers, partners or the public.
license: Apache-2.0 (see LICENSE.txt). Modeled on anthropics/skills brand-guidelines, see NOTICE.txt.
---

# Brand guidelines

The company's brand material lives on the [[Brand Guidelines]] page in the knowledge base (colors, fonts, logo usage rules; attachments hold the logo files and optional PowerPoint / Word templates). When this skill loads, that page is appended below and the attachments it links to are copied into the sandbox under `skills/brand/refs/` (same file names as in the knowledge base). The brand material is maintained only on that page; this skill only says how to use it.

## Check the material first

1. Read the "Brand Guidelines" page appended below. If it still starts with the "This is a template" line, or the colors are still the example values or say "(fill in)", it has not been filled in: tell the user "the brand guidelines aren't filled in yet, so I used neutral defaults — fill them in and I can redo it". Never invent brand colors.
2. Look at the list of referenced attachments: a `.potx` / `.pptx` is a PowerPoint template, `.dotx` / `.docx` a Word template, `.xltx` / `.xlsx` an Excel template, images are logos (often a version for dark and one for light backgrounds). Don't use what isn't there (no logo file → no logo), and don't fetch logos from the web.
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

Load the `docx` skill first (skill_load docx) and follow it to write the document and run QA (`render.py`, look at every page). For the brand:

- **Start from the .dotx / .docx template when there is one** (styles, page setup, header/footer and logo are in it):
  ```python
  import sys; sys.path.insert(0, "skills/docx/scripts")
  from docx_helpers import *
  doc = open_docx("skills/brand/refs/<template>.dotx")   # opens .dotx too
  clear_body(doc)                                        # drop the sample content, keep sections, header, footer
  ```
  Then write only with the template's styles (`docx_text.py <template> --styles` shows which style each sample paragraph uses; use its custom styles when it has them). **Don't restyle the template's styles or fonts, and don't add the logo again.** Save as `.docx`.
- **No template:** set the styles to the brand fonts and colors first, then write:
  ```python
  doc = new_document(page="A4")
  style_fonts(doc, latin="<body font>", ea="<CJK body font>", size=11, color="<dk1>")
  style_headings(doc, latin="<heading font>", ea="<CJK heading font>", color="<dk2 or accent1>")
  add_table(doc, rows, header_fill="<accent1>", header_color="<lt1>")
  doc.sections[0].header.paragraphs[0].add_run().add_picture("skills/brand/refs/logo.png", height=Cm(1))
  ```
  The logo goes in the header, never in the body.

## Excel workbooks

Load the `xlsx` skill first. With an Excel template (.xltx / .xlsx) start from it with `open_workbook()`; otherwise:

```python
import sys; sys.path.insert(0, "skills/xlsx/scripts")
from xlsx_helpers import *
apply_theme(wb, THEME)                                   # same THEME as for PowerPoint: table styles and charts follow it
set_default_font(wb, "<body font>", 10)
style_header(ws, row=1, fill="<accent1>", color="<lt1>")  # header rows: accent1 fill, lt1 text
```

Chart series in accent1→accent6 order. Add a logo only when asked, never over data.

## Charts, PDF, web

- **matplotlib:** series colors in accent1→accent6 order; text in dk1; very light gray gridlines; the brand font (if it isn't installed in the sandbox, Noto Sans CJK SC — say so when delivering).
  ```python
  import matplotlib.pyplot as plt
  plt.rcParams["axes.prop_cycle"] = plt.cycler(color=["#" + c for c in ACCENTS])
  ```
- **PDF reports:** load the `pdf` skill and build them from HTML with `skills/pdf/assets/report.css` through Chromium (`html_to_pdf.py`). Set `--brand-dk1`, `--brand-dk2`, `--brand-lt2`, `--brand-accent1`… to the brand colors and put the brand fonts first in `--font-head` / `--font-body` (Noto Sans CJK SC as fallback); the logo file on the cover (the light version on a dark cover) and `--header-logo` for the running header.
- **Web / email:** colors as CSS variables (`--brand-accent1: #...`), headings and body in the guide's fonts (with fallbacks), the logo file placed as is.

## Principles

- The brand guide wins over the palette suggestions in the pptx / docx / xlsx / pdf skills: with brand colors, don't pick "nicer" ones.
- Don't invent brand material: colors, fonts, slogans or logos the guide doesn't have are not added; ask if needed.
- Use only the logo files provided; keep proportions and minimum size; no recoloring or effects.
- Keep contrast: light text and the light logo on dark backgrounds.
- When delivering, say briefly which brand elements were used (template / theme colors / logo) and which were missing.
