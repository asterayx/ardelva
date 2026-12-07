"""Page and document operations on PDFs with PyMuPDF (replaces pypdf / qpdf / pdftk).

    python scripts/pdf_tools.py merge out.pdf a.pdf b.pdf:1-3 c.pdf:5,7     # file[:pages]
    python scripts/pdf_tools.py split in.pdf outdir/ [--every 1 | --ranges 1-3,4-10]
    python scripts/pdf_tools.py select in.pdf out.pdf --pages 3,1,2,5-     # reorder / delete / extract
    python scripts/pdf_tools.py rotate in.pdf out.pdf --angle 90 [--pages 1,3]
    python scripts/pdf_tools.py watermark in.pdf out.pdf --text "内部资料" [--opacity 0.12 --angle 45 --size 60 --color 888888]
    python scripts/pdf_tools.py watermark in.pdf out.pdf --image logo.png --pos br [--width 80 --opacity 1]
    python scripts/pdf_tools.py watermark in.pdf out.pdf --pdf letterhead.pdf --under   # stamp page 1 of another PDF
    python scripts/pdf_tools.py number in.pdf out.pdf [--format "{n} / {total}" --pos bc --size 9 --skip 1]
    python scripts/pdf_tools.py encrypt in.pdf out.pdf --user-pw open123 [--owner-pw admin --no-print --no-copy --no-modify]
    python scripts/pdf_tools.py decrypt in.pdf out.pdf --password open123
    python scripts/pdf_tools.py meta in.pdf out.pdf --title "..." --author "..." [--subject --keywords]
    python scripts/pdf_tools.py ocr in.pdf out.pdf [--lang chi_sim+eng --dpi 300 --all]   # searchable PDF
    python scripts/pdf_tools.py compress in.pdf out.pdf [--dpi 150]                          # garbage-collect, deflate, downsample images

Pages are 1-based; ranges like 2-4, 5- (to the end), -3. The input file is never modified.

Part of the Ardelva pdf skill (Apache-2.0, see LICENSE.txt / NOTICE.txt).
"""

from __future__ import annotations

import argparse
import os
import sys

import pymupdf

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from extract import ocr_page, open_pdf, parse_ranges  # noqa: E402

CJK = None


def cjk_font():
    """Droid Sans Fallback (Latin + CJK), built into PyMuPDF: safe for Chinese text."""
    global CJK
    if CJK is None:
        CJK = pymupdf.Font("cjk")
    return CJK


def wrap(page):
    """Isolate the page's existing content in q/Q so a transform it leaves behind can't skew what we add."""
    if not page.is_wrapped:
        page.wrap_contents()
    return page


def hex_rgb(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) / 255 for i in (0, 2, 4))


def save(doc, out, **kw):
    doc.save(out, garbage=3, deflate=True, **kw)
    print(os.path.abspath(out), f"({doc.page_count if not doc.is_closed else '?'} pages)")


def place(page_rect, w, h, pos, margin=28):
    """Rect of size w x h at pos: tl tc tr ml c mr bl bc br (or center)."""
    pos = {"center": "c", "cc": "c"}.get(pos, pos)
    W, H = page_rect.width, page_rect.height
    x = {"l": margin, "c": (W - w) / 2, "r": W - margin - w}[pos[-1] if len(pos) == 2 else "c"]
    y = {"t": margin, "m": (H - h) / 2, "c": (H - h) / 2, "b": H - margin - h}[pos[0]]
    return pymupdf.Rect(x, y, x + w, y + h)


def cmd_merge(a):
    out = pymupdf.open()
    for spec in a.inputs:
        path, _, pages = spec.partition(":") if not os.path.exists(spec) else (spec, "", "")
        src = open_pdf(path, a.password)
        for p in parse_ranges(pages, src.page_count):
            out.insert_pdf(src, from_page=p - 1, to_page=p - 1)
    save(out, a.out)


def cmd_split(a):
    src = open_pdf(a.pdf, a.password)
    os.makedirs(a.outdir, exist_ok=True)
    stem = os.path.splitext(os.path.basename(a.pdf))[0]
    if a.ranges:
        groups = [parse_ranges(r, src.page_count) for r in a.ranges.split(",")]
    else:
        groups = [list(range(i, min(i + a.every, src.page_count + 1))) for i in range(1, src.page_count + 1, a.every)]
    for g in groups:
        if not g:
            continue
        out = pymupdf.open()
        for p in g:
            out.insert_pdf(src, from_page=p - 1, to_page=p - 1)
        name = f"{stem}-p{g[0]}" + (f"-{g[-1]}" if len(g) > 1 else "") + ".pdf"
        save(out, os.path.join(a.outdir, name))


def cmd_select(a):
    doc = open_pdf(a.pdf, a.password)
    doc.select([p - 1 for p in parse_ranges(a.pages, doc.page_count)])
    save(doc, a.out)


def cmd_rotate(a):
    doc = open_pdf(a.pdf, a.password)
    for p in parse_ranges(a.pages, doc.page_count):
        page = doc[p - 1]
        page.set_rotation((page.rotation + a.angle) % 360)
    save(doc, a.out)


def cmd_watermark(a):
    doc = open_pdf(a.pdf, a.password)
    stamp = open_pdf(a.pdf_stamp) if a.pdf_stamp else None
    for p in parse_ranges(a.pages, doc.page_count):
        page = wrap(doc[p - 1])
        r = page.rect
        if a.text:
            font = cjk_font()
            tw = pymupdf.TextWriter(r, opacity=a.opacity or 0.12, color=hex_rgb(a.color))
            width = font.text_length(a.text, a.size)
            # rotate around the page centre; text centred on it
            c = pymupdf.Point(r.width / 2, r.height / 2)
            tw.append(pymupdf.Point(c.x - width / 2, c.y + a.size * 0.35), a.text, font=font, fontsize=a.size)
            tw.write_text(page, morph=(c, pymupdf.Matrix(a.angle)), overlay=not a.under)
        elif a.image:
            from PIL import Image
            with Image.open(a.image) as im:
                iw, ih = im.size
            w = a.width or min(r.width * 0.5, 160)
            h = w * ih / iw
            rect = place(r, w, h, a.pos)
            page.insert_image(rect, filename=a.image, overlay=not a.under, keep_proportion=True)
        elif stamp:
            page.show_pdf_page(r, stamp, 0, overlay=not a.under, keep_proportion=True)
    if a.image and a.opacity:
        print("note: --opacity applies to text watermarks; use a semi-transparent PNG for faded images", file=sys.stderr)
    save(doc, a.out)


def cmd_number(a):
    doc = open_pdf(a.pdf, a.password)
    font = cjk_font()
    total = doc.page_count - a.skip
    for i, page in enumerate(doc):
        if i < a.skip:
            continue
        wrap(page)
        text = a.format.format(n=i + 1 - a.skip + a.start - 1, total=total)
        w = font.text_length(text, a.size)
        rect = place(page.rect, w, a.size, a.pos, margin=a.margin)
        tw = pymupdf.TextWriter(page.rect, color=hex_rgb(a.color))
        tw.append(pymupdf.Point(rect.x0, rect.y1 - a.size * 0.15), text, font=font, fontsize=a.size)
        tw.write_text(page)
    save(doc, a.out)


def cmd_encrypt(a):
    doc = open_pdf(a.pdf, a.password)
    perm = pymupdf.PDF_PERM_ACCESSIBILITY
    if not a.no_print:
        perm |= pymupdf.PDF_PERM_PRINT | pymupdf.PDF_PERM_PRINT_HQ
    if not a.no_copy:
        perm |= pymupdf.PDF_PERM_COPY
    if not a.no_modify:
        perm |= pymupdf.PDF_PERM_MODIFY | pymupdf.PDF_PERM_ANNOTATE | pymupdf.PDF_PERM_FORM | pymupdf.PDF_PERM_ASSEMBLE
    save(doc, a.out, encryption=pymupdf.PDF_ENCRYPT_AES_256, user_pw=a.user_pw or "",
         owner_pw=a.owner_pw or a.user_pw or "", permissions=perm)


def cmd_decrypt(a):
    doc = open_pdf(a.pdf, a.password)
    save(doc, a.out, encryption=pymupdf.PDF_ENCRYPT_NONE)


def cmd_meta(a):
    doc = open_pdf(a.pdf, a.password)
    m = dict(doc.metadata or {})
    for k in ("title", "author", "subject", "keywords", "creator"):
        v = getattr(a, k)
        if v is not None:
            m[k] = v
    doc.set_metadata(m)
    save(doc, a.out)


def cmd_ocr(a):
    """Add an invisible text layer to pages without text, so the PDF is searchable and copyable."""
    doc = open_pdf(a.pdf, a.password)
    font = cjk_font()
    done = 0
    for page in doc:
        if not a.all and page.get_text().strip():
            continue
        _, words = ocr_page(page, a.lang, a.dpi)
        if not words:
            continue
        wrap(page)
        tw = pymupdf.TextWriter(page.rect)
        for x0, y0, x1, y1, w in words:
            h = max(y1 - y0, 1)
            size = h * 0.9
            length = font.text_length(w, size) or 1
            size = max(1.0, min(size, size * (x1 - x0) / length))  # keep the selection box on the word
            tw.append(pymupdf.Point(x0, y1 - h * 0.15), w, font=font, fontsize=size)
        tw.write_text(page, render_mode=3)  # 3 = invisible
        done += 1
    print(f"OCR text layer added to {done} page(s)", file=sys.stderr)
    doc.subset_fonts()
    save(doc, a.out)


def cmd_compress(a):
    doc = open_pdf(a.pdf, a.password)
    before = os.path.getsize(a.pdf)
    if a.dpi:
        try:
            doc.rewrite_images(dpi_threshold=a.dpi + 10, dpi_target=a.dpi, quality=80)
        except Exception as e:  # older PyMuPDF
            print(f"image downsampling skipped: {e}", file=sys.stderr)
    try:
        doc.subset_fonts()
    except Exception:
        pass
    doc.save(a.out, garbage=4, deflate=True, deflate_images=True, deflate_fonts=True, clean=True)
    after = os.path.getsize(a.out)
    print(os.path.abspath(a.out), f"{before // 1024} KB -> {after // 1024} KB")


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--password", help="password of the input PDF(s)")
    sub = ap.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("merge", parents=[common]); s.add_argument("out"); s.add_argument("inputs", nargs="+")
    s.set_defaults(f=cmd_merge)
    s = sub.add_parser("split", parents=[common]); s.add_argument("pdf"); s.add_argument("outdir")
    s.add_argument("--every", type=int, default=1); s.add_argument("--ranges"); s.set_defaults(f=cmd_split)
    s = sub.add_parser("select", parents=[common]); s.add_argument("pdf"); s.add_argument("out"); s.add_argument("--pages", required=True)
    s.set_defaults(f=cmd_select)
    s = sub.add_parser("rotate", parents=[common]); s.add_argument("pdf"); s.add_argument("out")
    s.add_argument("--angle", type=int, default=90, choices=[90, 180, 270, -90]); s.add_argument("--pages"); s.set_defaults(f=cmd_rotate)
    s = sub.add_parser("watermark", parents=[common]); s.add_argument("pdf"); s.add_argument("out")
    s.add_argument("--text"); s.add_argument("--image"); s.add_argument("--pdf", dest="pdf_stamp")
    s.add_argument("--opacity", type=float, help="text watermark opacity (default 0.12)"); s.add_argument("--angle", type=float, default=45)
    s.add_argument("--size", type=float, default=60); s.add_argument("--color", default="888888")
    s.add_argument("--pos", default="c", help="image position: tl tc tr ml c mr bl bc br")
    s.add_argument("--width", type=float, help="image width in points")
    s.add_argument("--under", action="store_true", help="put it behind the page content")
    s.add_argument("--pages"); s.set_defaults(f=cmd_watermark)
    s = sub.add_parser("number", parents=[common]); s.add_argument("pdf"); s.add_argument("out")
    s.add_argument("--format", default="{n} / {total}"); s.add_argument("--pos", default="bc")
    s.add_argument("--size", type=float, default=9); s.add_argument("--color", default="666666")
    s.add_argument("--margin", type=float, default=24); s.add_argument("--skip", type=int, default=0, help="leave the first N pages (cover) unnumbered")
    s.add_argument("--start", type=int, default=1); s.set_defaults(f=cmd_number)
    s = sub.add_parser("encrypt", parents=[common]); s.add_argument("pdf"); s.add_argument("out")
    s.add_argument("--user-pw"); s.add_argument("--owner-pw")
    s.add_argument("--no-print", action="store_true"); s.add_argument("--no-copy", action="store_true")
    s.add_argument("--no-modify", action="store_true"); s.set_defaults(f=cmd_encrypt)
    s = sub.add_parser("decrypt", parents=[common]); s.add_argument("pdf"); s.add_argument("out"); s.set_defaults(f=cmd_decrypt)
    s = sub.add_parser("meta", parents=[common]); s.add_argument("pdf"); s.add_argument("out")
    for k in ("title", "author", "subject", "keywords", "creator"):
        s.add_argument("--" + k)
    s.set_defaults(f=cmd_meta)
    s = sub.add_parser("ocr", parents=[common]); s.add_argument("pdf"); s.add_argument("out")
    s.add_argument("--lang", default="chi_sim+eng"); s.add_argument("--dpi", type=int, default=300)
    s.add_argument("--all", action="store_true", help="also pages that already have text"); s.set_defaults(f=cmd_ocr)
    s = sub.add_parser("compress", parents=[common]); s.add_argument("pdf"); s.add_argument("out")
    s.add_argument("--dpi", type=int, help="downsample images above this resolution"); s.set_defaults(f=cmd_compress)
    a = ap.parse_args()
    a.f(a)


if __name__ == "__main__":
    main()
