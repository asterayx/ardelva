---
name: docx
description: "Use this skill whenever the user wants to create, read, edit or manipulate Word documents (.docx) or Word templates (.dotx): reports, memos, letters, contracts, proposals with tables of contents, headings, page numbers, letterheads; building from a company template; extracting or reorganizing content from a .docx; inserting or replacing images; find-and-replace; tracked changes (redlining) or comments; converting content into a polished Word document. Trigger when the user mentions Word, 文档, .docx/.dotx, 修订, 批注. Do NOT use for PDFs, spreadsheets or Google Docs."
license: Complete terms in LICENSE.txt (Apache-2.0). Modified from anthropics/skills, see NOTICE.txt.
---

# DOCX creation, editing and analysis (python-docx)

Everything runs with `run_python` in the code sandbox: Python 3.12 with `python-docx`, `lxml`, `Pillow`, `pymupdf` and Playwright's headless Chromium. There is **no Node.js, no LibreOffice and no pandoc**. This skill's files are under `skills/docx/` (scripts in `skills/docx/scripts/`). Put the document you hand over in `output/`.

| Task | Approach |
|---|---|
| **Create** a new document | python-docx: styles first, then content. See [Creating](#creating-with-python-docx) |
| **Use a company template** (.dotx / .docx) | `open_docx()` it, `clear_body()`, write with the template's styles. See [Templates](#templates) |
| **Edit** text / formatting in an existing document | python-docx for simple changes; unpack → edit `word/document.xml` → pack for anything python-docx can't reach. See [Editing](#editing-existing-documents) |
| **Redline** (tracked changes) or **comments** | XML editing with `<w:ins>`/`<w:del>`, checked with `changes.py check`. See [Tracked changes](#tracked-changes) |
| **Read** content | `python skills/docx/scripts/docx_text.py file.docx` |
| **QA** | `docx_text.py` → `ooxml.py check` → `render.py`, then look at the PNGs. See [QA](#qa-required) |

Legacy `.doc` (and `.wps`, `.odt`, `.pages`) cannot be opened here: ask the user to open it in Word / WPS and save it as `.docx`.

## Scripts

Run them as `python skills/docx/scripts/<script> ...` (paths relative to `/workspace`). For the Python helpers: `import sys; sys.path.insert(0, "skills/docx/scripts")`.

| Script | What it does |
|---|---|
| `docx_text.py file.docx [--final \| --original] [--styles] [--headers]` | Markdown-like text: headings as `#`, list labels as Word shows them (`1.`, `(a)`, `一、`, `•`), tables, pictures with alt text, comments, footnotes, section breaks, tracked changes as `{+inserted+}` / `{-deleted-}` |
| `render.py file.docx [--pages 1-3] [--grid] [--final] [--no-comments]` | Pages to PNG (`render-<name>/page-NN.png`) and an approximate PDF without Word. Prints the absolute paths. See [limits](#what-renderpy-shows) |
| `docx_helpers.py` | `open_docx()`, `new_document()`, `clear_body()`, `set_page()`, `add_section()`, `style_fonts()`, `style_headings()`, `set_run_font()`, `add_toc()`, `add_field()`, `add_page_number()`, `update_fields_on_open()`, `add_list()`, `restart_numbering()`, `add_table()`, `set_cell_fill()`, `set_cell_borders()`, `set_repeat_header()`, `set_col_widths()`, `add_picture()`, `add_caption()`, `add_hyperlink()`, `add_comment()`, `page_break()`, `keep_with_next()`, `set_alt_text()`. Read the docstrings |
| `ooxml.py unpack file.docx dir/` / `pack dir/ out.docx` / `check out.docx` | Safe unpack; pack refuses malformed XML and writes no folder entries; check finds broken relationships, missing content types and invalid tracked-change markup |
| `merge_runs.py dir/` (or `file.docx -o out.docx`) | Joins adjacent runs with identical formatting so a phrase you see is one string in the XML |
| `comment.py dir/ "text" [--parent N] [--author A]` | Adds a comment with all six cross-linked parts and prints the anchor markup to paste into `document.xml` |
| `changes.py list \| accept \| reject \| check` | List tracked changes; accept / reject all (or `--author`); `check --original` proves every edit is tracked |
| `docxmodel.py` | Shared reader for `render.py` and `docx_text.py` (style inheritance, numbering, theme, sections). Not called directly |

## Creating with python-docx

Set up **styles first**, then write content that only names styles. A document whose look lives in its styles can be restyled in one place, gets a working table of contents and navigation pane, and doesn't fight the user when they edit it in Word.

```python
import sys; sys.path.insert(0, "skills/docx/scripts")
from docx_helpers import *

doc = new_document(page="A4", margins_cm=(2.5, 2.2, 2.5, 2.2))           # top, right, bottom, left
style_fonts(doc, latin="Calibri", ea="Noto Sans CJK SC", size=11, color="1F2328")    # Normal + docDefaults (Latin AND East Asian font); fonts from Settings → Brand
style_headings(doc, latin="Georgia", ea="Noto Sans CJK SC", color="1E3A5F", sizes=(16, 14, 12))

doc.add_paragraph("2025 年度经营报告", style="Title")
add_toc(doc, levels="1-3")            # TOC field: Word fills it when the user opens the file (asks to update fields)
page_break(doc)
doc.add_heading("一、总体情况", 1)
doc.add_paragraph("2025 年公司实现营业收入 6.5 亿元，同比增长 23.4%。")
add_list(doc, ["华东地区新客户", ("其中制造业占 60%", 1), "海外业务首次盈利"])               # bullets
add_list(doc, ["扩大销售团队", "推出企业版"], numbered=True)                           # 1. 2. (restarts at 1)
add_table(doc, [["季度", "收入（万元）", "同比"], ["一季度", "12,000", "18.2%"]],
          widths_cm=[4, 4, 3], header_fill="1E3A5F", header_color="FFFFFF")          # header row repeats on each page
add_picture(doc, "output/chart.png", width_cm=15, alt="各季度收入柱状图", caption="图 1  各季度收入")
add_page_number(doc.sections[0], "第 {PAGE} 页 / 共 {NUMPAGES} 页")
doc.sections[0].header.paragraphs[0].text = "示例科技 · 年度报告"
wide = add_section(doc, landscape=True)   # a landscape section for a wide table; headers continue
doc.save("output/report.docx")
```

Gotchas (python-docx and Word):

- **Fonts come from Settings → Brand** (the brand / 品牌 skill lists them; never empty). Default spec, used unless the user changed it: headings Georgia + Noto Sans CJK SC, body Calibri + Noto Sans CJK SC. Pass exactly those as `latin` / `ea`; don't substitute 微软雅黑 / 等线.
- **Chinese fonts need `w:eastAsia`.** `run.font.name = "Noto Sans CJK SC"` only sets the Latin font; Chinese text keeps the default. Use `style_fonts` / `style_headings` / `set_run_font(run, latin=..., ea=...)`, which set both.
- **Built-in heading styles have no Chinese font and a theme colour.** Always call `style_headings` (or set every level you use yourself); levels you don't style look like the Normal template's blue Calibri.
- **Don't format paragraph by paragraph.** Change the style (`doc.styles["Normal"]`, `"Heading 1"`, `"List Bullet"`, `"Caption"`, `"Table Grid"`), not each run. Use direct formatting only for one-off emphasis (bold, a colour).
- **Lists: never type `•`, `-` or `1.`** Use the `List Bullet` / `List Number` styles (levels 2–3: `List Bullet 2`…), via `add_list`. Each numbered list restarts at 1 only with `restart_numbering` (`add_list` does it).
- **No `\n` for new paragraphs and no empty paragraphs for spacing.** One `add_paragraph` per paragraph; spacing comes from `space_before` / `space_after` in the style. A line break inside a paragraph is `run.add_break()`; a page break is `page_break(doc)` (or `paragraph_format.page_break_before = True` on the heading).
- **Tables:** set column widths on every cell (`set_col_widths`; python-docx's `column.width` alone is ignored by Word), shade cells with `set_cell_fill` (pattern `clear`, never `solid`, which renders black), repeat the header row with `set_repeat_header`, right-align numbers. Don't use a table as a horizontal rule: use a paragraph bottom border.
- **Pictures:** give a width (`width_cm`) that fits the text column (A4 with 2.5 cm margins ≈ 16 cm) and alt text. Render charts at 200 dpi or more.
- **Fields** (TOC, PAGE, NUMPAGES, SEQ captions, cross-references) store their last result; Word recalculates them on open because `add_toc` / `add_page_number` call `update_fields_on_open`. The TOC shows a placeholder until then — that is expected, don't fake it with typed text and page numbers.
- **Headings must be real heading styles** (or have an outline level) to appear in the TOC and the navigation pane. Keep them with the next paragraph (`style_headings` does).
- **Page setup per section:** size, orientation, margins, header/footer distance (`set_page`), different first page (`section.different_first_page_header_footer = True`), page numbering restart (XML: `<w:pgNumType w:start="1"/>` in the section's `w:sectPr`). A new section inherits headers/footers unless you unlink them (`section.header.is_linked_to_previous = False`).
- **Hyperlinks** need a relationship: `add_hyperlink(paragraph, url, text)`. **Comments:** `add_comment(doc, runs, "text", author="Claude")` (python-docx ≥ 1.2).
- **Footnotes, text boxes, equations, content controls, charts:** python-docx has no API; write the XML (see [Editing](#editing-existing-documents)) or avoid them. A native Word chart is rarely needed: insert a matplotlib PNG.
- Save as `.docx` even when starting from a `.dotx`.

## Templates

A company template carries the styles, page setup, headers/footers and logo. Build on it instead of recreating its look:

```python
doc = open_docx("skills/品牌/refs/公司模板.dotx")   # .dotx/.dotm are patched to open as a document
print([s.name for s in doc.styles if s.type == 1])  # paragraph styles the template offers
clear_body(doc)                                      # remove sample content, keep sections, headers, footers
doc.add_heading("标题", 1); doc.add_paragraph("正文", style="Body Text")   # only the template's styles
doc.save("output/报告.docx")
```

Render the template first (`render.py template.dotx`) to see its cover, header and styles. Don't restyle a template's styles, don't add a second logo, and use its custom styles (e.g. `正文`, `标题 1`, `表格文字`) when they exist; `docx_text.py template.dotx --styles` shows which style each sample paragraph uses.

## Editing existing documents

**Small changes** (replace text in a paragraph, add a paragraph or a row, change a style): python-docx. Replace text at the run level so formatting stays:

```python
from docx import Document
doc = Document("input.docx")
for p in doc.paragraphs:
    for r in p.runs:
        if "2024" in r.text:
            r.text = r.text.replace("2024", "2025")
doc.save("output/edited.docx")
```

Word splits text across runs (spell-check, revision ids), so a phrase can span several runs: run `merge_runs.py` first if a search finds nothing, and never assign `paragraph.text` (it drops all run formatting, images and fields in the paragraph).

**Anything else** (tracked changes, footnotes, content controls, fields, numbering definitions, header pictures): edit the XML.

```bash
python skills/docx/scripts/ooxml.py unpack input.docx work/        # safe extract; never `unzip` untrusted files
python skills/docx/scripts/merge_runs.py work/                      # coalesce fragmented runs so text is findable
# edit work/word/document.xml with Python string or lxml edits - do NOT pretty-print or reformat the file
python skills/docx/scripts/ooxml.py pack work/ output/edited.docx   # refuses to pack malformed XML
python skills/docx/scripts/ooxml.py check output/edited.docx
```

Rules for XML edits: keep the element order the schema requires (`w:pPr` first in `w:p`, `w:rPr` first in `w:r`, `w:sectPr` last in `w:body`); text with leading/trailing spaces needs `<w:t xml:space="preserve">`; escape `&`, `<`, `>`; every `r:id` you add needs a relationship in `word/_rels/document.xml.rels`, and every new part a content type in `[Content_Types].xml`.

## Tracked changes

When the user wants to see what you changed (contracts, reviews, "修订模式"), make every edit a tracked change under one author name (default `Claude`, or what the user asks for):

- **Insert:** `<w:ins w:id="901" w:author="Claude" w:date="2026-01-01T00:00:00Z"><w:r><w:rPr>…copied from the neighbouring run…</w:rPr><w:t>new text</w:t></w:r></w:ins>`
- **Delete:** wrap the existing runs in `<w:del w:id=".." w:author=".." w:date="..">` and change their `<w:t>` to `<w:delText>` (keep `xml:space="preserve"`).
- **Replace:** split the run so only the changed words are inside a `<w:del>` followed by a `<w:ins>`. Change the minimum: `营业收入 <del>6.5</del><ins>6.8</ins> 亿元`, not the whole sentence.
- **Delete a whole paragraph:** wrap all its runs in `<w:del>` **and** mark the paragraph mark deleted: `<w:pPr>…<w:rPr><w:del w:id=".." w:author=".." w:date=".."/>…</w:rPr></w:pPr>` (the `<w:del/>` comes first in that `w:rPr`). Without the mark, accepting leaves an empty paragraph (an empty bullet in a list).
- **Insert a paragraph:** a new `<w:p>` whose runs are in `<w:ins>` and whose mark is `<w:rPr><w:ins …/></w:rPr>` in its `w:pPr`.
- **Formatting change:** add the new property and record the old one, e.g. `<w:rPr><w:b/><w:rPrChange w:id=".." w:author=".." w:date=".."><w:rPr/></w:rPrChange></w:rPr>`.
- `w:id` must be unique across all tracked changes and comments in the part. Don't touch other authors' existing changes unless asked.

Then prove it — this is required after any redline:

```bash
python skills/docx/scripts/changes.py check output/redlined.docx --original input.docx --author Claude
python skills/docx/scripts/docx_text.py output/redlined.docx          # read the {+…+} {-…-} markup
python skills/docx/scripts/render.py output/redlined.docx             # red strike-through / green underline
```

`check` rejects every change in your file and compares the text with the original: any difference is an edit you made without tracking it, which is invisible in Word's Simple Markup view. `changes.py accept in.docx clean.docx` makes a clean copy (deleted paragraph marks join paragraphs the way Word does); `reject` restores the original.

## Comments

Short way (python-docx): `add_comment(doc, paragraph.runs[0], "请核对这个数字", author="Claude")`.

In an unpacked document (or a `.docx` directly with `-o`):

```bash
python skills/docx/scripts/comment.py work/ "这里的上限偏低" --author Claude
python skills/docx/scripts/comment.py work/ "同意" --parent 0          # a reply
```

The script writes `comments.xml`, `commentsExtended.xml`, `commentsIds.xml`, `commentsExtensible.xml`, `people.xml`, the relationships and content types, then prints the `<w:commentRangeStart>` / `<w:commentRangeEnd>` / `<w:commentReference>` markup: put it in `document.xml` around the text (as children of `w:p`, never inside `w:r`). Until you do, the comment exists but isn't anchored or visible.

## QA (required)

1. `docx_text.py output/x.docx` — everything there, in order, headings marked `#`, lists numbered, no leftover template sample text, no `{+ +}` left unintentionally.
2. `ooxml.py check output/x.docx` — must print OK (after XML edits always; after python-docx it is quick insurance).
3. `render.py output/x.docx --grid` — then **look at every page**: fonts (Chinese text not in a fallback serif), heading hierarchy, list indents, table widths inside the margins, header row shading, pictures not cropped, headers/footers and page numbers, landscape sections, no near-empty pages from stray page breaks.
4. After redlining: `changes.py check … --original … --author …` must print OK.

Fix and re-render until it's clean. Tell the user that the TOC and page numbers update when they open the file in Word (it may ask to update fields — answer yes).

### What render.py shows

An approximate preview through HTML and Chromium, meant to catch layout mistakes, not to proof print output:

- Drawn: paragraph and character styles with inheritance, theme fonts and colours, list numbering, tabs with leaders, tables (merged cells, borders, shading, table-style header / banded rows, repeated header rows), pictures, text boxes (as boxes), hyperlinks, field results, footnotes and comments (listed at the end), tracked changes, sections (page size, orientation, margins, columns), headers and footers with first/even pages and PAGE / NUMPAGES.
- Approximate: line and page breaks (Word's typesetting differs, page counts can be off by a little), fonts that aren't installed (Latin fonts are replaced by DejaVu scaled to similar width, Chinese fonts by Noto Sans / Serif CJK; it prints which), floating pictures (floated left/right, not exact wrapping).
- Not drawn: charts, SmartArt and EMF/WMF pictures (grey labelled boxes), equations (plain text), shapes and WordArt, header watermarks, page borders, line numbers, vertical text. Fields are not recalculated: an un-updated TOC shows its placeholder.

## Brand

If the `brand` / `品牌` skill is available, or the user asks for company style, load it and follow its Word section: **a `.dotx` / `.docx` template in the brand skill's `refs/` wins** — start from it with `open_docx` + `clear_body` and use its styles, header, footer and logo as they are. Without a template: brand fonts in `style_fonts` / `style_headings` (Latin and East Asian), heading colour = the brand's dk2 or accent1, table header fill = accent1 with lt1 text (`add_table(header_fill=..., header_color=...)`), the logo in the header (`section.header.paragraphs[0].add_run().add_picture("skills/<brand skill>/refs/logo.png", height=Cm(1))`), never in the body. Don't invent brand colours when the brand page is empty.

## Dependencies

All preinstalled in the sandbox: `python-docx`, `lxml`, `Pillow`, `pymupdf`, `playwright` (Chromium), Noto CJK and DejaVu fonts.
