---
name: brand
description: Use for anything outward-facing — PowerPoint decks, Word documents, Excel workbooks, PDFs, reports, charts, posters, web pages or email templates — to apply the company's brand guidelines (colors, fonts, logo, templates). Also use when the user says "in our company style", "on brand", "use our template", or when the result goes to customers, partners or the public.
license: Apache-2.0 (see LICENSE.txt). Modeled on anthropics/skills brand-guidelines, see NOTICE.txt.
---

# Brand guidelines

The company's brand material lives in two places, and both are appended below when this skill loads:

- **Settings → Brand**: brand colors, fonts, company name, footer text and two logo files. They appear below as the "设置里的品牌" (brand settings) section, with a ready-made `THEME`; the logos are copied into the sandbox as `skills/brand/refs/logo-light.<ext>` (for light backgrounds, white pages) and `skills/brand/refs/logo-dark.<ext>` (for dark backgrounds). **Colors, fonts and logos always come from here.**
- **The [[Brand Guidelines]] page** in the knowledge base: where the user fills in the brand — the color and font tables, logo files, the written rules (logo usage, tone of voice…) and template files (.potx / .dotx / .xltx). After filling it in, the user clicks "Import from the Brand Guidelines page" in Settings → Brand; only then do the colors, fonts and logos reach the settings. If the page does not exist, ask the user to click the [[Brand Guidelines]] link, which creates the standard template. The page is appended below and the attachments it links to are copied into `skills/brand/refs/` (same file names as in the knowledge base).

This skill only says how to use them.

## Check the material first

1. Read the brand settings section first. If it says nothing has been filled in, tell the user "Settings → Brand has no brand colors or logo yet, so I used neutral defaults — fill them in and I can redo it". Never invent brand colors. If the Brand Guidelines page already has colors and fonts but the settings do not, remind the user to click "Import from the Brand Guidelines page" in Settings → Brand; where the two differ, the settings win. When you tidy or rewrite the Brand Guidelines page for the user, keep the standard template's format (do not rename the color slots dk1, accent1… or the Headings / Body rows of the font table), otherwise the import cannot read it.
2. Colors: the `THEME` slots follow the theme model — `dk1`/`lt1` are the main dark text and light background, `dk2`/`lt2` the secondary dark and light (headings, light tints), `accent1`–`accent6` the accents (chart series use them in this order), `hlink`/`folHlink` hyperlinks. Colors are six hex digits without `#`.
3. Then read the rules and tone of voice on the Brand Guidelines page and look at the list of referenced attachments: a `.potx` / `.pptx` is a PowerPoint template, `.dotx` / `.docx` a Word template, `.xltx` / `.xlsx` an Excel template. Don't use what isn't there (no logo uploaded → no logo), and don't fetch logos from the web.
4. If a logo is `.svg`, python-pptx, python-docx and openpyxl can't place it: convert it to PNG with PyMuPDF first (`fitz.open("skills/brand/refs/logo-light.svg")[0].get_pixmap(dpi=300).save("logo-light.png")`), keeping the transparent background.

## PowerPoint

Load the `pptx` skill first (skill_load pptx) and follow it to build the deck and run QA. For the brand:

- **Use the company template when there is one:** `prs = open_deck("skills/brand/refs/<template>.potx")`, look at its layouts with `print_layouts(prs)` and `render.py <template> --layouts`, `delete_all_slides(prs)`, then add slides from those layouts and fill the placeholders. The template brings its own theme, fonts, logo and footer: **don't apply_theme** over it and don't add the logo again.
- **No template:** `new_deck()` → `style_master(...)` → slides → `prs.save()` → `apply_theme(path, THEME)` with the THEME from the brand settings, completed to this shape:
  ```python
  THEME = {"name": "<Company>", "headFontFace": "<heading font>", "bodyFontFace": "<body font>",
           "headFontEa": "<CJK heading font, optional>", "bodyFontEa": "<CJK body font, optional>",
           "colors": {"dk1": "...", "lt1": "...", "dk2": "...", "lt2": "...", "accent1": "...", "accent2": "...",
                      "accent3": "...", "accent4": "...", "accent5": "...", "accent6": "...", "hlink": "...", "folHlink": "..."}}
  ```
  If the settings give fewer than 12 colors, derive the missing accents as lighter/darker variants of the given ones (same hue), use accent1 for `hlink` and dk2 for `folHlink`.
- **Put the logo on layouts or the master, never on each slide:** `add_layout_picture(prs.slide_master, "skills/brand/refs/logo-light.png", left, top, height=...)`, or only on the layouts that need it (a cover usually has a larger logo on the Title Slide layout). Use `logo-dark` (the one for dark backgrounds) on dark layouts. Keep the aspect ratio and the clear space the guide asks for; never recolor, shadow, stretch or rotate it.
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
  doc.sections[0].header.paragraphs[0].add_run().add_picture("skills/brand/refs/logo-light.png", height=Cm(1))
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
- **PDF reports:** load the `pdf` skill and build them from HTML with `skills/pdf/assets/report.css` through Chromium (`html_to_pdf.py`). Set `--brand-dk1`, `--brand-dk2`, `--brand-lt2`, `--brand-accent1`… to the brand colors and put the brand fonts first in `--font-head` / `--font-body` (Noto Sans CJK SC as fallback); `logo-light` on the cover (`logo-dark` on a dark cover) and `--header-logo` for the running header.
- **Web / email:** colors as CSS variables (`--brand-accent1: #...`), headings and body in the guide's fonts (with fallbacks), the logo file placed as is.

## Principles

- The brand settings and guidelines win over the palette suggestions in the pptx / docx / xlsx / pdf skills: with brand colors, don't pick "nicer" ones.
- Don't invent brand material: colors, fonts, slogans or logos that aren't in the settings or the guidelines are not added; ask if needed.
- Use only the uploaded logo files; keep proportions and minimum size; no recoloring or effects.
- Keep contrast: light text and `logo-dark` on dark backgrounds.
- When delivering, say briefly which brand elements were used (template / theme colors / logo) and which were missing.
