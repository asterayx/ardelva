---
name: pptx
description: "Use this skill any time a .pptx or .potx file is involved: creating slide decks, pitch decks or presentations; building a deck from a company template; reading or extracting text from a .pptx/.potx (even if the content will be used elsewhere); editing, restyling or updating existing presentations; combining or splitting slides; working with layouts, themes, speaker notes. Trigger when the user mentions a deck, slides, PPT, 幻灯片, 演示文稿 or a .pptx/.potx file."
license: Complete terms in LICENSE.txt (Apache-2.0). Modified from anthropics/skills, see NOTICE.txt.
---

# PPTX creation, editing and analysis (python-pptx)

Everything runs with `run_python` in the code sandbox: Python 3.12 with `python-pptx`, `lxml`, `Pillow`, `pymupdf` and Playwright's headless Chromium. There is **no Node.js and no LibreOffice**. This skill's files are under `skills/pptx/` (scripts in `skills/pptx/scripts/`). Put the deck you hand over in `output/`.

| Task | Approach |
|---|---|
| **Create** a new deck | python-pptx, built as a [structured deck](#structured-decks): theme → master styles → layouts → slides |
| **Use a company template** (.pptx / .potx) | `open_deck()` it, pick layouts with `print_layouts()` + `render.py --layouts`, add slides from those layouts, fill placeholders. See [Templates](#building-from-a-template) |
| **Edit** an existing deck | `open_deck()`, change runs (not `text_frame.text`), use the slide helpers to add / delete / move / duplicate |
| **Read** content | `python skills/pptx/scripts/slide_text.py deck.pptx` |
| **QA** | `slide_text.py` → `check_deck.py` → `render.py`, then look at the PNGs. See [QA](#qa-required) |

Legacy `.ppt` (and `.key`, `.odp`) cannot be opened here: ask the user to open it in PowerPoint / Keynote and save as `.pptx`.

## Scripts

Run them as `python skills/pptx/scripts/<script> ...` (paths relative to `/workspace`). For the Python helpers: `import sys; sys.path.insert(0, "skills/pptx/scripts")`.

| Script | What it does |
|---|---|
| `slide_text.py deck.pptx` | Every slide's title, text, tables, chart data, picture alt text and speaker notes as markdown under `<!-- Slide number: N -->`. Reads `.potx` too |
| `check_deck.py deck.pptx [--theme theme.json] [--slides 2,5-7]` | Deterministic lint: text overflowing its box (estimated with real font metrics), shapes off the slide, overlapping text, empty placeholders, leftover sample text, tiny fonts, colors outside the theme, missing alt text, missing titles. Exit code 1 when there are errors |
| `render.py deck.pptx [--slides 3,5] [--grid] [--boxes]` | Each slide to a PNG (`render-<deck>/slide-NN.png`, 1600 px wide) without PowerPoint; `--grid` adds a labeled contact sheet; `--boxes` outlines every shape's box (shows text spilling out). Prints the absolute paths |
| `render.py template.potx --layouts` | Every slide layout as an image with its placeholders outlined and labeled (`type idx=N · name`), plus a grid. This is how you browse a template |
| `apply_theme.py deck.pptx theme.json [out.pptx]` | Writes theme colors (dk1, lt1, dk2, lt2, accent1–6, hlink, folHlink), heading/body fonts (Latin and East Asian) and the theme name into the deck. Also importable: `from apply_theme import apply_theme` |
| `pptx_helpers.py` | `new_deck()`, `open_deck()`, `save_as_template()`, `print_layouts()`, `layout()`, `style_master()`, `fill_placeholder()`, `theme_color()`, `set_alt_text()`, `add_layout_picture()`, `delete_slide()`, `delete_all_slides()`, `move_slide()`, `duplicate_slide()`, `remove_empty_placeholders()`, `style_chart()`. Read the file's docstrings for details |
| `deckmodel.py` | Shared reader used by `check_deck.py` and `render.py` (inherited placeholders, theme colors, text metrics). Not called directly |

## Structured decks

A deck built on a theme, master text styles, layouts and placeholders can be restyled in one place and edited in PowerPoint without fighting it. Build every new deck this way unless the user asks for a quick throwaway.

```python
import sys; sys.path.insert(0, "skills/pptx/scripts")
from pptx_helpers import *
from apply_theme import apply_theme
from pptx.enum.shapes import MSO_SHAPE
from pptx.enum.text import PP_ALIGN, MSO_ANCHOR, MSO_AUTO_SIZE

THEME = {
    "name": "Harbor",
    "headFontFace": "Georgia", "bodyFontFace": "Calibri",
    "headFontEa": "Microsoft YaHei", "bodyFontEa": "Microsoft YaHei",   # Chinese text; omit for Latin-only decks
    "colors": {"dk1": "1B1F24", "lt1": "FFFFFF", "dk2": "0B3C5D", "lt2": "EEF3F7",
               "accent1": "0B3C5D", "accent2": "328CC1", "accent3": "D9B310", "accent4": "1D2731",
               "accent5": "6FA3C7", "accent6": "B85042", "hlink": "328CC1", "folHlink": "6D2E46"},
}
C = MSO_THEME_COLOR

prs = new_deck()                                    # 13.333" x 7.5", layouts rescaled to 16:9
style_master(prs, title_pt=36, body_pts=(18, 16, 14), title_bold=True)

s = prs.slides.add_slide(layout(prs, "Title Only"))
s.shapes.title.text = "Volume grew every quarter"   # title formatting comes from the master
tb = s.shapes.add_textbox(Inches(9), Inches(2), Inches(3.7), Inches(4))
tb.name = "Takeaway"
tf = tb.text_frame; tf.word_wrap = True; tf.auto_size = MSO_AUTO_SIZE.NONE
r = tf.paragraphs[0].add_run(); r.text = "Q4 jumped 18%"; r.font.size = Pt(24); r.font.bold = True
theme_color(r.font, C.ACCENT_1)                     # scheme color: follows the theme
s.notes_slide.notes_text_frame.text = "Rail slots opened in October."

prs.save("output/deck.pptx")
apply_theme("output/deck.pptx", THEME)              # always after the last save
```

1. **Theme first.** Decide the twelve theme colors and the two fonts before any slide. python-pptx cannot write them, so its decks keep Office blue/orange and Calibri until `apply_theme()` runs — run it after **every** `prs.save()` (saving with python-pptx does not undo it, but a deck rebuilt from scratch needs it again). For Chinese decks set `headFontEa` / `bodyFontEa` (Microsoft YaHei / 微软雅黑 or DengXian / 等线 ship with Office on Windows; PingFang SC on Mac) — otherwise PowerPoint picks its own CJK font.
2. **Colors are scheme colors.** `theme_color(run.font, C.ACCENT_2)`, `theme_color(shape.fill, C.BACKGROUND_2)`, `run.font.color.theme_color = C.TEXT_1`; `C.TEXT_1/TEXT_2` are dk1/dk2, `C.BACKGROUND_1/BACKGROUND_2` lt1/lt2. Use `RGBColor.from_string("RRGGBB")` (six hex digits, no `#`) only for a color that must not follow the theme; `check_deck.py` lists every such color.
3. **Fonts come from the theme.** Don't set `font.name` on runs: titles get the heading font, other text the body font. If you must name one, use `"+mj-lt"` (heading) or `"+mn-lt"` (body), which still follow the theme.
4. **Master text styles** (`style_master`) set title and body sizes, weight and bullet spacing once for every layout. Slide-level `font.size` is for exceptions (stat callouts, captions).
5. **Layouts are the frames.** `print_layouts(prs)` lists every layout and its placeholders (idx, type, name, position). The default deck has Title Slide, Title and Content, Section Header, Two Content, Comparison, Title Only, Blank, Content with Caption, Picture with Caption. Most composed slides (cards, stats, charts) sit on **Title Only**. python-pptx cannot create new layouts; adjust existing ones (move/resize placeholders on `layout.placeholders`, rename `layout.name`) or start from a template that has the layouts you need.
6. **Fill placeholders, don't draw over them.** `slide.shapes.title.text = ...`, `fill_placeholder(slide, idx, "text" | ["para", ("sub point", 1)])`, `slide.placeholders[idx].insert_picture("x.png")` (crops to fill), `.insert_chart(...)`, `.insert_table(...)`. Remove placeholders you don't use with `remove_empty_placeholders(slide)` — an empty one shows "Click to add text" in PowerPoint.
7. **Logo, footer and page number go on the layout or master, never on each slide.** `add_layout_picture(layout(prs, "Title Only"), "logo.png", left, top, height=Inches(0.4))` (repeat for each layout that should show it, or pass `prs.slide_master` for all).
8. **Name the shapes you compose** (`shape.name = "Stat 1"`) — QA reports refer to them, and the user sees the names in PowerPoint's selection pane.

### python-pptx gotchas

- **Size the slide first.** `Presentation()` is 4:3 (10" × 7.5"); use `new_deck()` for 16:9. Coordinates past the edge are written, not clamped.
- **Units are EMU.** Always `Inches()`, `Pt()`, `Emu()`; `Inches(1) == 914400`.
- **`text_frame.text = "..."` and `shape.text = ...` collapse the paragraph to one unstyled run**, dropping formatting. To keep formatting, set `run.text` on the existing runs (`fill_placeholder` does this) or build paragraphs/runs yourself.
- **New text boxes don't wrap and grow to fit** (`wrap="none"`, shape auto-fit). Set `tf.word_wrap = True`, and usually `tf.auto_size = MSO_AUTO_SIZE.NONE` so the box keeps the size you laid out. Text boxes have internal padding (0.1" left/right, 0.05" top/bottom): set `tf.margin_left = tf.margin_right = 0` when text must align with a shape edge.
- **Lists:** one paragraph per item; `p.level = 1` for sub-points. Body placeholders bring bullets from the master; text boxes have none — never type a literal `•`. Space items with `p.space_after = Pt(6)`, not blank paragraphs or `line_spacing`.
- **`add_picture` takes PNG/JPEG/GIF/BMP/TIFF, not SVG.** To use an SVG (icons, logos), rasterize it at ≥ 2× the displayed size with Playwright (`page.set_content(svg); page.locator("svg").screenshot(path=..., omit_background=True)`). Pass only width *or* height to keep the aspect ratio. Set alt text on every picture: `set_alt_text(pic, "...")`.
- **Charts stay native.** `slide.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, x, y, cx, cy, CategoryChartData())` — bar, column, line, pie, doughnut, area, scatter, bubble, radar, stacked and 100% variants. Default charts render bare and inconsistent: run `style_chart(chart, font_pt=12, data_labels=True, legend=len(series) > 1)` on every chart so all charts share fonts, gridlines and theme accent colors; set `chart.has_title`/`chart.chart_title.text_frame.text` or put the message in the slide title instead. One series → `legend=False`. Only chart types PowerPoint has no native form for (Sankey, network) go in as images (matplotlib, then `add_picture`).
- **Tables:** `slide.shapes.add_table(rows, cols, x, y, cx, cy).table`; set `table.columns[i].width`; style cells by runs (`cell.text_frame.paragraphs[0].runs[0].font.size = Pt(14)`); the default table style uses accent1 for the header row.
- **No sections API.** python-pptx cannot write slide sections; skip them.
- **Speaker notes:** `slide.notes_slide.notes_text_frame.text = "..."`, never a text box on the slide.
- **`prs.slide_layouts` is the first master only**; `layout(prs, name)` searches all masters.
- **Group shapes:** `slide.shapes.add_group_shape()` then add children to `group.shapes`.
- **Saving a template:** `prs.save("x.pptx")` always writes a presentation; `save_as_template(prs, "x.potx")` writes a real template.

## Building from a template

The user's template (`.potx` or `.pptx`, often attached to a brand guide page and found under `skills/<skill>/refs/`) defines theme, fonts, masters, layouts, logo and footer. Keep all of it — do **not** `apply_theme` over a company template unless asked.

```python
prs = open_deck("skills/品牌/refs/company.potx")   # .potx opens too (content type patched in memory)
print_layouts(prs)                                   # layouts and placeholder idx
```
```bash
python skills/pptx/scripts/render.py skills/品牌/refs/company.potx --layouts   # look at grid-1.png
python skills/pptx/scripts/slide_text.py skills/品牌/refs/company.potx          # sample slides, if any
```

- Map each content section onto a layout, and vary them — don't put every section on the same title-and-bullets layout.
- Templates often ship sample slides: `delete_all_slides(prs)` and build fresh from layouts, or keep the ones you reuse (`duplicate_slide`, `move_slide`, `delete_slide`) — do structural work (add / delete / reorder) before filling text.
- Fill by placeholder idx. **Template slots ≠ your items**: if a layout or sample slide has 4 cards and you have 3, delete the 4th card's whole group (shapes and text), not just its text.
- Match the template's sizes, fonts and colors; only add `font.size` where the content really needs it.
- `duplicate_slide` copies shapes, pictures and notes text but leaves charts / embedded objects *shared* with the source — rebuild a chart instead of editing a duplicated one.
- Save as `.pptx` (what the user presents). Only produce `.potx` when asked for a template.

## Editing existing decks

- `slide_text.py` and `render.py --grid` first, to know what's there.
- Change text through runs to keep formatting; when replacing a paragraph's text, keep its first run and delete the others.
- Leftover sample text, slide numbers and dates in templates: check with `slide_text.py ... | grep -iE "lorem|ipsum|xxx|click to|单击此处|\[insert"`.
- When deleting a shape that has an animation, also remove the slide's `<p:timing>` element (`slide._element.remove(t)`), or PowerPoint offers to repair the file.
- If you transform XML directly, use `lxml` through python-pptx's elements (`shape._element`) — never round-trip parts through `xml.etree`, which rewrites namespace prefixes.

## Deck content and flow

- **One message per slide.** The slide title states the message ("Volume grew every quarter"), not the topic ("Volume").
- **A common structure is the pyramid:** the main message up front, an executive summary that previews the sections, the sections themselves, then a conclusion, usually with next steps.
- **Match the structure to the size of the deck.** A short deck might not need an introduction and conclusion; a long deck might need dividers between topics.
- **Build toward what the deck is for:** a decision, consensus, a celebration, resolving a disagreement, or opening a discussion.
- **Build for how it will be used.** A live deck gets narration — few words, highly visual. A pre-read has to carry the narrative itself. Analytical reports lean on charts and tables.
- **Size a live deck to the talk:** about 1.5–2 minutes per slide.

## Design ideas

**Don't create boring slides.** Plain bullets on a white background won't impress anyone.

### Before starting

- **Pick a bold, content-informed color palette** (unless a brand guide or template sets it). If swapping your colors into a completely different presentation would still "work", the choices aren't specific enough.
- **Dominance over equality:** one color dominates (60–70% visual weight), 1–2 supporting tones, one sharp accent.
- **Dark/light contrast:** dark backgrounds for title and conclusion slides, light for content ("sandwich"), or dark throughout for a premium feel.
- **Commit to a visual motif:** one distinctive element repeated on every slide — rounded image frames, icons in colored circles. **Not** a color bar or accent stripe (see Avoid).

### Color palettes (inspiration)

| Theme | Primary | Secondary | Accent |
|-------|---------|-----------|--------|
| **Midnight Executive** | `1E2761` navy | `CADCFC` ice blue | `FFFFFF` white |
| **Forest & Moss** | `2C5F2D` forest | `97BC62` moss | `F5F5F5` cream |
| **Coral Energy** | `F96167` coral | `F9E795` gold | `2F3C7E` navy |
| **Warm Terracotta** | `B85042` terracotta | `E7E8D1` sand | `A7BEAE` sage |
| **Ocean Gradient** | `065A82` deep blue | `1C7293` teal | `21295C` midnight |
| **Charcoal Minimal** | `36454F` charcoal | `F2F2F2` off-white | `212121` black |
| **Teal Trust** | `028090` teal | `00A896` seafoam | `02C39A` mint |
| **Berry & Cream** | `6D2E46` berry | `A26769` dusty rose | `ECE2D0` cream |
| **Sage Calm** | `84B59F` sage | `69A297` eucalyptus | `50808E` slate |
| **Cherry Bold** | `990011` cherry | `FCF6F5` off-white | `2F3C7E` navy |

Map them onto theme slots: dark text/background → `dk1`/`dk2`, light → `lt1`/`lt2`, primary/secondary/accent → `accent1..3`, then three more accents that work in charts.

### For each slide

**Every slide needs a visual element** — image, chart, icon or shape.

- Layouts: two-column (text left, visual right); icon + text rows; 2×2 or 2×3 grid; half-bleed image with content overlay.
- Data: large stat callouts (60–72 pt numbers with small labels), comparison columns, timeline or process flow.
- Polish: icons in small colored circles next to section headers; italic accent text for key stats.

### Typography

Font names you write into the .pptx are rendered by the user's PowerPoint, not here. The sandbox has only Noto Sans/Serif CJK and DejaVu; `check_deck.py` and `render.py` stand in for other fonts with an installed one scaled to the same average width (and say so), so fit checks are close but approximate.

- **Safe Latin fonts** (ship with Office, widths known): Arial, Calibri, Cambria, Times New Roman, Georgia, Segoe UI, Courier New. Leave ~10% slack in boxes using any other font.
- **Chinese:** if Settings → Brand has fonts (the brand / 品牌 skill shows them), use exactly those for `*FontEa` and `*FontFace` — never swap them for YaHei. Otherwise Microsoft YaHei (微软雅黑) or DengXian (等线) as `*FontEa` — both ship with Office. Avoid SimSun (宋体) for slide text; it reads poorly when projected. Don't default to Aptos (missing from older Office installs).

| Element | Size |
|---------|------|
| Slide title | 36–44 pt bold |
| Section header | 20–24 pt bold |
| Body text | 14–18 pt |
| Captions | 10–12 pt muted |

### Spacing

- 0.5" minimum margins; 0.3–0.5" between content blocks, the same gap throughout.
- Leave breathing room — don't fill every inch.

### Avoid (common mistakes)

- **Don't repeat the same layout** — vary columns, cards and callouts across slides.
- **Don't end a slide title with a period.**
- **Don't let titles drift between slides of the same type** — same position, font, size and alignment (use the title placeholder; don't redraw titles as text boxes).
- **Don't change how chart labels look from chart to chart** — `style_chart` with the same arguments everywhere.
- **Don't center body text** — left-align paragraphs and lists; center only titles and stat callouts.
- **Don't skimp on size contrast** — titles 36 pt+ against 14–18 pt body.
- **Don't default to blue** — pick colors that reflect the topic (or the brand).
- **Don't style one slide and leave the rest plain.**
- **Don't create text-only slides.**
- **Don't forget text box padding** when aligning text with shapes.
- **Don't use low-contrast elements** — light text on light backgrounds, dark icons on dark backgrounds.
- **NEVER use accent lines under titles** — a hallmark of AI-generated slides; use whitespace or background color.
- **NEVER add decorative color bars or accent stripes** — header/footer bars spanning the slide, vertical sidebar stripes, thin stripes along one edge of a card, single-side borders. Use a subtle background tint, a shadow or an icon instead.
- **Don't default to cream/beige backgrounds** — use white or the brand palette.
- **Don't ship text that overflows its shape** — shorten, enlarge the container or split the slide. Don't go below 14 pt body / 10 pt captions in a deck you create; when editing a template, match its sizes.

## QA (required)

Your first build usually has a few real issues. Find and fix them, re-check only the slides you changed, and stop.

### 1. Content

```bash
python skills/pptx/scripts/slide_text.py output/deck.pptx
```
Missing content, typos, wrong order, leftover template text.

### 2. Lint

```bash
python skills/pptx/scripts/check_deck.py output/deck.pptx            # --theme theme.json to check the palette
```
Fix every `E` (overflow, off-slide, leftover text); look at every `W` on the rendered slide and fix the real ones. Overflow estimates are approximate when a font is not installed (reported under "Deck"): treat "tight" as a reason to look, not a verdict.

### 3. Visual

```bash
python skills/pptx/scripts/render.py output/deck.pptx --grid          # all slides + contact sheet
python skills/pptx/scripts/render.py output/deck.pptx --slides 4 --boxes   # after a fix; boxes show overflow
```
Look at **every** PNG (read the image files), fresh, as the audience would. Check:
- Text overflowing or cut off at a box or slide edge (first — most common)
- Overlapping elements; footers or sources colliding with content
- Elements too close (< 0.3") or cards nearly touching; uneven gaps
- Margins under 0.5" from the slide edge; misaligned columns
- Low-contrast text or icons
- Titles at different heights across slides of the same type; charts styled differently
- A word or number broken across lines ("26" / "M"); boxes too narrow causing excessive wrapping
- Leftover placeholder content; template decoration mispositioned after text replacement

**The renderer is an approximation** (HTML + headless Chromium, not PowerPoint). It draws backgrounds, theme colors, inherited placeholders and master/layout graphics, pictures (with cropping), tables (built-in table styles approximated), common preset shapes, and bar / column / line / pie / doughnut charts from their cached data. It does **not** draw SmartArt, embedded objects, video (grey labeled boxes), shadows/glow/3D effects, custom geometry (drawn as its bounding box), EMF/WMF pictures (grey box), or other chart types (a box with the chart title). Don't "fix" what is only a renderer limit; do tell the user if a slide relies on something the preview could not show.

## Dependencies

`python-pptx`, `lxml`, `Pillow`, `playwright` (Chromium) — preinstalled in the sandbox. `fc-list` (fontconfig) is used to find fonts when present.
