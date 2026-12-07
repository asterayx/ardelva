---
name: pdf
description: Use this skill whenever the user wants to do anything with PDF files. This includes reading or extracting text/tables from PDFs, combining or merging multiple PDFs into one, splitting PDFs apart, rotating pages, adding watermarks or page numbers, creating new PDFs (reports, letters, one-pagers), filling PDF forms, encrypting/decrypting PDFs, extracting images, and OCR on scanned PDFs to make them searchable. If the user mentions a .pdf file (or PDF, 扫描件) or asks to produce one, use this skill.
license: Complete terms in LICENSE.txt (Apache-2.0). Modified from anthropics/skills, see NOTICE.txt.
---

# PDF processing (PyMuPDF + headless Chromium)

Everything runs with `run_python` in the code sandbox: Python 3.12 with **PyMuPDF** (`import pymupdf`), `Pillow`, `pandas`, Playwright's **headless Chromium**, and the **tesseract** OCR engine (Chinese `chi_sim` + English). There is **no pypdf, pdfplumber, reportlab, qpdf, pdftk, poppler (pdftotext, pdftoppm, pdfimages) or LibreOffice** — don't try them; PyMuPDF does all of it. This skill's files are under `skills/pdf/` (scripts in `skills/pdf/scripts/`, a report stylesheet in `skills/pdf/assets/report.css`). Put the files you hand over in `output/`.

| Task | Approach |
|---|---|
| **Read** text, tables, metadata | `extract.py doc.pdf` (`--tables`, `--info`, `--pages`) |
| **Scanned** PDF / image-only pages | `extract.py doc.pdf --ocr` to read; `pdf_tools.py ocr` to make it searchable |
| **Merge / split / reorder / rotate** | `pdf_tools.py merge / split / select / rotate` |
| **Watermark, stamp, page numbers** | `pdf_tools.py watermark / number` |
| **Password** protect / remove | `pdf_tools.py encrypt / decrypt` |
| **Images** out of a PDF | `extract.py doc.pdf --images imgs/` |
| **Create** a new PDF (report, letter, brochure) | HTML + CSS → `html_to_pdf.py` (Chromium). See [Creating PDFs](#creating-pdfs) |
| **Fill a form** | Read [FORMS.md](FORMS.md) and follow it step by step (`forms.py`) |
| **QA** anything you produced | `render.py out.pdf --grid`, then look at the PNGs |

Word or PowerPoint → PDF is not possible here (no LibreOffice): build the PDF from HTML instead, or deliver the .docx/.pptx and let the user export it. Encrypted input: every script takes `--password`; ask the user for it, never guess.

## Scripts

Run them as `python skills/pdf/scripts/<script> ...` (paths relative to `/workspace`). Pages are 1-based everywhere; ranges like `2,5-7`, `5-` (to the end).

| Script | What it does |
|---|---|
| `extract.py doc.pdf [--pages] [--tables [--csv DIR] [--strategy text]] [--ocr [all]] [--words] [--images DIR] [--info]` | Overview (pages, sizes, metadata, encryption, form fields, outline, scanned pages, fonts), then each page's text in reading order under `<!-- Page N -->`. `--tables` adds every detected table as markdown (and CSV). `--ocr` runs tesseract on pages without a text layer. `--words` prints words with their boxes |
| `pdf_tools.py <cmd> ...` | `merge`, `split`, `select` (reorder / delete / extract pages), `rotate`, `watermark` (text, image or another PDF; over or `--under`), `number` (page numbers, `--skip` the cover), `encrypt`, `decrypt`, `meta`, `ocr` (adds an invisible text layer), `compress`. `python pdf_tools.py <cmd> -h` for options |
| `html_to_pdf.py in.html out.pdf [--header ..] [--footer "{page} / {pages}"] [--header-logo logo.png]` | HTML + CSS → PDF with headless Chromium; reports pages, fonts, missing fonts, overflowing elements, broken images |
| `render.py doc.pdf [--pages] [--dpi 110] [--grid] [--fields] [--boxes fields.json]` | Pages → PNG (`render-<name>/page-NN.png`) for visual QA; `--grid` contact sheets; `--fields` / `--boxes` outline form fields |
| `forms.py fields / fill / structure / annotate` | Form workflow — see [FORMS.md](FORMS.md) |
| `check_bounding_boxes.py fields.json` | Validates entry boxes before `forms.py annotate` (unchanged from upstream) |

Coordinates are PDF points (1/72 inch) with the **origin at the top-left** of the page (PyMuPDF's convention). On a PNG rendered at `dpi`, `x_px = x_pt * dpi / 72`.

## Reading

```bash
python skills/pdf/scripts/extract.py input/report.pdf --info          # what is it: pages, scanned?, form?
python skills/pdf/scripts/extract.py input/report.pdf --tables        # text + tables as markdown
python skills/pdf/scripts/extract.py input/scan.pdf --ocr             # OCR pages with no text layer
```

- Tables: the default detects ruled tables (`--strategy lines`). For tables aligned with whitespace and no lines use `--strategy text`; check the result against `render.py` — merged cells and multi-line cells often need hand fixing. For analysis, load the CSVs with pandas (`--csv tables/`).
- OCR output is a reading aid: numbers, names and amounts must be checked against the page image (`render.py --pages N`) before you rely on them. For other languages pass `--lang` (installed: `chi_sim`, `eng`).
- In Python:
  ```python
  import pymupdf
  doc = pymupdf.open("input/report.pdf")          # doc.authenticate(pw) if doc.needs_pass
  for page in doc:
      text = page.get_text(sort=True)            # "words" / "blocks" / "dict" for positions and fonts
      for t in page.find_tables().tables:         # strategy="text" for unruled tables
          df = t.to_pandas()
  hits = doc[0].search_for("毛利率")              # rectangles of every match
  ```

## Editing pages

```bash
python skills/pdf/scripts/pdf_tools.py merge output/all.pdf a.pdf b.pdf:2-5 c.pdf
python skills/pdf/scripts/pdf_tools.py select in.pdf output/out.pdf --pages 1,3-       # drop page 2
python skills/pdf/scripts/pdf_tools.py watermark in.pdf output/out.pdf --text "内部资料 请勿外传"
python skills/pdf/scripts/pdf_tools.py number in.pdf output/out.pdf --format "第 {n} 页 / 共 {total} 页" --skip 1 --pos br
python skills/pdf/scripts/pdf_tools.py encrypt in.pdf output/out.pdf --user-pw 1234 --no-copy
```

For anything else, PyMuPDF directly: `doc.insert_pdf(other, from_page=, to_page=)`, `doc.select([...])`, `doc.delete_page(n)`, `page.set_rotation(90)`, `page.insert_image(rect, filename=...)`, `page.show_pdf_page(rect, src_doc, pno)` (stamp / n-up), `page.add_redact_annot(rect)` + `page.apply_redactions()` (real redaction — the text is removed, not covered), `doc.set_toc([[1, "第一章", 1], ...])` (bookmarks), `doc.set_metadata({...})`, `doc.save(out, garbage=3, deflate=True)`.

- **Text you add with PyMuPDF must use a font that has the glyphs.** The PDF base-14 fonts (`helv`, `tiro`) have no Chinese: use `pymupdf.Font("cjk")` with a `TextWriter`, `fontname="china-s"` with `page.insert_text`, or `page.insert_htmlbox(rect, html)` (picks fallback fonts itself and wraps text).
- On pages made by other programs, call `page.wrap_contents()` before drawing on them (pdf_tools does it) — otherwise a transform left in the page's content stream can shift or scale what you add.
- Save to a new file; never overwrite the input until the result has been checked.

## Creating PDFs

Write the document as **HTML + CSS and print it with Chromium** (`html_to_pdf.py`). This gives real typography (Chinese line breaking, justified text, kerning), tables that split across pages with repeated headers, SVG and images, and CSS paged media (`@page` size and margins, `break-before`, named pages for a full-bleed cover). Don't hand-place text with PyMuPDF for multi-page documents.

```python
from pathlib import Path
html = f"""<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>2025 年第三季度经营报告</title>
<link rel="stylesheet" href="/workspace/skills/pdf/assets/report.css">
<style>:root {{ --brand-accent1: #0B3C5D; --brand-dk2: #0B3C5D; --brand-lt2: #EEF3F7; }}</style></head><body>
<section class="cover"><h1>2025 年第三季度经营报告</h1><div class="meta">财务部 · 2025 年 10 月</div></section>
<h1>摘要</h1>
<div class="kpis"><div class="kpi"><b>¥1.42 亿</b><span>营业收入</span></div>…</div>
<table><thead><tr><th>产品线</th><th class="num">2025 Q3</th></tr></thead><tbody>…</tbody></table>
</body></html>"""
Path("output/report.html").write_text(html, encoding="utf-8")
```
```bash
python skills/pdf/scripts/html_to_pdf.py output/report.html output/draft.pdf
python skills/pdf/scripts/pdf_tools.py number output/draft.pdf output/report.pdf --skip 1   # numbers from page 2
python skills/pdf/scripts/render.py output/report.pdf --grid
```

- `assets/report.css` gives A4 pages with 18–22 mm margins, a heading scale, tables (accent header row, zebra stripes, `td.num` right-aligned tabular figures, header repeated on every page), KPI tiles, callouts, figures and a full-bleed `.cover` page. Override the `--brand-*` and `--font-*` variables; add your own rules after it.
- **Header / footer:** `--header "文本"`, `--footer "{page} / {pages}"`, `--header-logo logo.png`. Chromium prints them on every page, cover included. When the first page must stay clean, leave them out and add numbers afterwards with `pdf_tools.py number --skip 1`.
- **Charts:** matplotlib → SVG or 200-dpi PNG files, then `<figure><img src="chart.svg"><figcaption>…</figcaption></figure>`. JS-drawn charts need `--wait 800`.
- **Fonts:** the sandbox has Noto Sans/Serif CJK and DejaVu. Fonts are embedded in the PDF, so a font that isn't installed is replaced for good — `html_to_pdf.py` prints `font not installed` lines; mention it when delivering (e.g. "the brand font isn't available here, Noto Sans CJK was used"). A @font-face pointing to a font file the user supplied works.
- Page breaks: `class="page-break"` before a section, `class="keep"` on blocks that must not split; headings never end a page (`break-after: avoid` in the CSS). Avoid fixed heights for content blocks.
- Small single-page items (a label, a certificate) can also be drawn with PyMuPDF (`page.insert_htmlbox`, `draw_rect`, `insert_image`); `pymupdf.Story` lays out HTML without Chromium but supports far less CSS.

### Brand

If the `brand` / `品牌` skill is available, or the user asks for company style, load it and use its brand page: set the `--brand-*` variables to the brand colors (accent1 = table headers and KPI numbers, dk2 = headings and cover background, lt2 = tints), the brand fonts first in `--font-head` / `--font-body` with Noto Sans CJK SC as fallback, and the logo file from `skills/<brand skill>/refs/` on the cover (`<img class="logo" src="...">`) and/or `--header-logo`. Use the light logo on the dark cover. Don't invent colors when the brand page is empty.

## QA (required for every PDF you produce or change)

1. **Content:** `extract.py output/x.pdf` — all text present, nothing duplicated, numbers right; for merges/splits check the page count and order.
2. **Visual:** `render.py output/x.pdf --grid` and look at **every** page image (read the PNG files): text cut off at margins, tables running off the page or split badly, a heading alone at the bottom of a page, blank pages, overlapping header/footer, wrong page orientation, unreadable watermark contrast, Chinese shown as boxes (font without CJK glyphs).
3. `html_to_pdf.py` warnings (`overflow:`, `image not loaded:`, `blank pages:`, `font not installed`) must be fixed or explained.

Fix, re-render only the pages you changed, and stop when it is clean.

## Dependencies

`pymupdf`, `Pillow`, `playwright` (Chromium), `tesseract` (chi_sim, eng) — preinstalled in the sandbox. Nothing else is needed; don't `pip install` pypdf/reportlab.
