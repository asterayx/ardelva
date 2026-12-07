"""Render PDF pages to PNG for visual QA (PyMuPDF; replaces pdftoppm / pdf2image).

    python scripts/render.py doc.pdf                    # every page -> render-doc/page-01.png ... (110 dpi)
    python scripts/render.py doc.pdf --pages 1,4-5 --dpi 150
    python scripts/render.py doc.pdf --grid             # also contact sheets (grid-1.png, 12 pages per sheet)
    python scripts/render.py form.pdf --fields          # outline form widgets / boxes with their names (forms QA)
    python scripts/render.py form.pdf --boxes fields.json   # outline the entry/label boxes of a fields.json (FORMS.md)
    options: -o OUTDIR  --password PW

Prints the absolute PNG paths (and the pixel size, which you need to convert image coordinates
back to PDF points: x_pt = x_px * 72 / dpi). Look at every image.

Part of the Ardelva pdf skill (Apache-2.0, see LICENSE.txt / NOTICE.txt).
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from extract import open_pdf, parse_ranges  # noqa: E402


def label_font(size):
    from PIL import ImageFont
    for p in ("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"):
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()


def make_grid(paths, labels, out_prefix, cols=4, per_sheet=12, tile_w=360):
    from PIL import Image, ImageDraw
    font = label_font(16)
    sheets = []
    for s in range(0, len(paths), per_sheet):
        chunk = list(zip(paths[s:s + per_sheet], labels[s:s + per_sheet]))
        thumbs = []
        for p, lab in chunk:
            im = Image.open(p).convert("RGB")
            thumbs.append((im.resize((tile_w, round(im.height * tile_w / im.width))), lab))
        th = max(t.height for t, _ in thumbs)
        c = min(cols, len(thumbs))
        rows = math.ceil(len(thumbs) / c)
        pad, lab_h = 16, 28
        sheet = Image.new("RGB", (c * (tile_w + pad) + pad, rows * (th + lab_h + pad) + pad), "white")
        d = ImageDraw.Draw(sheet)
        for i, (im, lab) in enumerate(thumbs):
            x = pad + (i % c) * (tile_w + pad)
            y = pad + (i // c) * (th + lab_h + pad)
            sheet.paste(im, (x, y + lab_h))
            d.rectangle([x - 1, y + lab_h - 1, x + tile_w, y + lab_h + im.height], outline="#999")
            d.text((x, y + 4), lab[:48], fill="black", font=font)
        name = f"{out_prefix}-{len(sheets) + 1}.png"
        sheet.save(name)
        sheets.append(os.path.abspath(name))
    return sheets


def overlay(path, k, boxes):
    """boxes: [(x0, y0, x1, y1, label, color)] in points; drawn on the PNG at path."""
    from PIL import Image, ImageDraw
    im = Image.open(path).convert("RGB")
    d = ImageDraw.Draw(im)
    font = label_font(12)
    for x0, y0, x1, y1, lab, col in boxes:
        d.rectangle([x0 * k, y0 * k, x1 * k, y1 * k], outline=col, width=2)
        if lab:
            d.text((x0 * k + 2, max(0, y0 * k - 14)), lab[:40], fill=col, font=font)
    im.save(path)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("pdf")
    ap.add_argument("-o", "--out", help="output folder (default render-<name>)")
    ap.add_argument("--pages", help="e.g. 1,3,5-7 (default all)")
    ap.add_argument("--dpi", type=int, default=110)
    ap.add_argument("--grid", action="store_true")
    ap.add_argument("--fields", action="store_true", help="outline form widgets with their field names")
    ap.add_argument("--boxes", metavar="FIELDS_JSON", help="outline label (blue) and entry (red) boxes from a fields.json")
    ap.add_argument("--password")
    a = ap.parse_args()

    doc = open_pdf(a.pdf, a.password)
    stem = os.path.splitext(os.path.basename(a.pdf))[0]
    out = a.out or f"render-{stem}"
    os.makedirs(out, exist_ok=True)
    pages = parse_ranges(a.pages, doc.page_count)
    digits = max(2, len(str(doc.page_count)))
    k = a.dpi / 72
    spec = json.load(open(a.boxes, encoding="utf-8")) if a.boxes else None
    paths = []
    for i in pages:
        page = doc[i - 1]
        pix = page.get_pixmap(dpi=a.dpi, annots=True)
        path = os.path.abspath(os.path.join(out, f"page-{i:0{digits}d}.png"))
        pix.save(path)
        boxes = []
        if a.fields:
            for w in page.widgets():
                r = w.rect
                boxes.append((r.x0, r.y0, r.x1, r.y1, f"{w.field_name} [{w.field_type_string}]", "#d6336c"))
        if spec:
            info = next((p for p in spec.get("pages", []) if p.get("page_number") == i), {})
            sx = sy = 1.0
            if "image_width" in info:  # image coordinates -> points
                sx, sy = page.rect.width / info["image_width"], page.rect.height / info["image_height"]
            for f in spec.get("form_fields", []):
                if f.get("page_number") != i:
                    continue
                for key, col in (("label_bounding_box", "#1c7ed6"), ("entry_bounding_box", "#e03131")):
                    b = f.get(key)
                    if b:
                        boxes.append((b[0] * sx, b[1] * sy, b[2] * sx, b[3] * sy,
                                      f.get("field_label", "") if key.startswith("entry") else "", col))
        if boxes:
            overlay(path, k, boxes)
        paths.append(path)
        print(f"{path}  ({pix.width}x{pix.height} px, page {page.rect.width:.0f}x{page.rect.height:.0f} pt)")
    if a.grid and paths:
        for g in make_grid(paths, [f"page {i}" for i in pages], os.path.join(out, "grid")):
            print(g)


if __name__ == "__main__":
    main()
