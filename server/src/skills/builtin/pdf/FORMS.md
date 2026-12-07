# Filling PDF forms

**Complete these steps in order. Do not skip ahead to writing code.** Scripts are in `skills/pdf/scripts/`; run them from `/workspace`.

First find out whether the PDF has fillable fields:

```bash
python skills/pdf/scripts/forms.py fields input/form.pdf field_info.json
```

It either lists the fields (go to **Fillable fields**) or says the PDF has none (go to **Non-fillable fields**).

Coordinates in this workflow are PDF points with the origin at the **top-left** of the page: a box is `[x0, top, x1, bottom]`.

# Fillable fields

1. `field_info.json` (written by the command above) lists every field:
   ```
   [
     {"field_id": "name", "type": "text", "page": 1, "rect": [x0, top, x1, bottom], "max_length": 20},
     {"field_id": "fulltime", "type": "checkbox", "page": 1, "rect": [...], "checked_value": "Yes", "unchecked_value": "Off"},
     {"field_id": "gender", "type": "radio_group", "page": 1, "radio_options": [{"value": "M", "rect": [...]}, {"value": "F", "rect": [...]}]},
     {"field_id": "dept", "type": "choice", "page": 1, "rect": [...], "choice_options": [{"value": "财务部", "text": "财务部"}, ...]}
   ]
   ```
   Fields that already hold something carry `current_value`; `tooltip` is the field's description when the form has one; `read_only` fields can't be changed.
2. Field names are often meaningless (`Text12`). Render the pages with the fields outlined and labeled, and look at them to work out what each field is for:
   ```bash
   python skills/pdf/scripts/render.py input/form.pdf --fields
   ```
3. Write `field_values.json` with a value for each field you fill:
   ```
   [
     {"field_id": "name", "description": "申请人姓名", "page": 1, "value": "张三"},
     {"field_id": "fulltime", "description": "是否全职", "page": 1, "value": "Yes"},
     {"field_id": "gender", "description": "性别", "page": 1, "value": "F"},
     {"field_id": "dept", "description": "部门", "page": 1, "value": "研发部"}
   ]
   ```
   Checkbox: its `checked_value` to check, `"Off"` to clear. Radio group: one of the option `value`s. Choice: one of the option values. Dates and amounts in the format the form shows.
4. Fill:
   ```bash
   python skills/pdf/scripts/forms.py fill input/form.pdf field_values.json output/form-filled.pdf
   ```
   It validates every id, page and value first and prints `ERROR:` lines instead of writing when something is wrong — fix `field_values.json` and run it again. Chinese text gets its own appearance stream so it shows in every viewer.
5. Verify: `python skills/pdf/scripts/render.py output/form-filled.pdf` and look at each page — every value in the right box, nothing cut off, the right boxes checked. `forms.py fields output/form-filled.pdf` shows the stored values.

Signature fields can't be filled with text; tell the user to sign in a PDF app. Don't flatten the form unless asked.

# Non-fillable fields

The text goes onto the page itself, inside "entry boxes" you determine. Try the PDF structure first (precise), fall back to estimating from the image.

## Step 1: Extract the structure

```bash
python skills/pdf/scripts/forms.py structure input/form.pdf form_structure.json
```

`form_structure.json` contains:
- **labels**: every word with its box (`x0`, `top`, `x1`, `bottom`). Chinese labels like `申请人：` come out as one word.
- **lines**: horizontal rules (the lines you write on)
- **checkboxes**: small squares, with their centres
- **row_boundaries**: rows between consecutive horizontal lines

If it has meaningful labels, use **Approach A**. If the PDF is a scan (no labels), use **Approach B**. If some elements are missing (round checkboxes, light grey boxes), combine them (**Hybrid**).

## Approach A: structure-based coordinates (preferred)

1. Group the labels into rows (similar `top`) and find where each entry area is: it starts after the label (`x0 = label.x1 + 4`), ends at the next label or the rule's end, and sits on the rule below the label (`bottom` = line `y` − 1).
2. Checkboxes: use the checkbox box directly as the entry box.
3. Write `fields.json` with `pdf_width` / `pdf_height` (meaning: coordinates are PDF points):
   ```json
   {
     "pages": [{"page_number": 1, "pdf_width": 595, "pdf_height": 842}],
     "form_fields": [
       {"page_number": 1, "description": "申请人", "field_label": "申请人",
        "label_bounding_box": [51, 109.4, 95, 123.8], "entry_bounding_box": [155, 110, 540, 127],
        "entry_text": {"text": "李四", "font_size": 11}},
       {"page_number": 1, "description": "已附发票", "field_label": "已附发票",
        "label_bounding_box": [65, 236.6, 105, 249.6], "entry_bounding_box": [50, 240, 60, 250],
        "entry_text": {"text": "X", "font_size": 9}}
     ]
   }
   ```
   `entry_text` may also have `font_color` (hex, default `000000`). Use `\n` for line breaks in tall boxes.

## Approach B: visual estimation (scanned forms)

1. `python skills/pdf/scripts/render.py input/form.pdf --dpi 150` — note the printed pixel size of each page.
2. Look at each page and estimate every entry area roughly.
3. **Zoom in to refine** — crop around each field with Pillow and look at the crop:
   ```python
   from PIL import Image
   im = Image.open("render-form/page-01.png")
   im.crop((x - 50, y - 30, x + 350, y + 60)).save("crop-name.png")   # then read crop-name.png
   ```
   Find the exact pixel where the entry area begins and ends, and its top and bottom; add the crop offset back (`full_x = crop_x + offset_x`).
4. Write `fields.json` with `image_width` / `image_height` (the rendered PNG's size) instead of `pdf_width` / `pdf_height`, and pixel boxes. The scripts convert them.

## Hybrid

Use Approach A for the fields the structure found, Approach B for the rest, and convert the pixel boxes to points (`pdf_x = image_x * pdf_width / image_width`, same for y) so `fields.json` uses one coordinate system (`pdf_width` / `pdf_height`).

## Step 2: Validate the boxes

```bash
python skills/pdf/scripts/check_bounding_boxes.py fields.json
python skills/pdf/scripts/render.py input/form.pdf --boxes fields.json     # labels blue, entries red
```
The check reports overlapping boxes and entry boxes too short for the font size. Look at the overlay: every red box must sit on the blank area it belongs to. Fix and repeat.

## Step 3: Fill

```bash
python skills/pdf/scripts/forms.py annotate input/form.pdf fields.json output/form-filled.pdf
```
Text is written into the page (with Chinese fonts), wrapped inside each entry box, shrunk down to 60% if needed — the script warns when it shrank or still didn't fit; shorten the text or enlarge the box.

## Step 4: Verify

`python skills/pdf/scripts/render.py output/form-filled.pdf` and look at every page. If text is misplaced: Approach A — check you used the structure's point coordinates with `pdf_width`/`pdf_height`; Approach B — check the image size in `fields.json` matches the PNG you measured on.
