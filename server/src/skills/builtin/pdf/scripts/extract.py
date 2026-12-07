"""Read a PDF: overview, text, tables, images, OCR for scanned pages. Uses PyMuPDF only.

    python scripts/extract.py doc.pdf                  # overview + text of every page (markdown, page markers)
    python scripts/extract.py doc.pdf --info           # overview only: pages, sizes, metadata, fields, scanned pages
    python scripts/extract.py doc.pdf --pages 2,5-7    # only these pages
    python scripts/extract.py doc.pdf --tables         # tables as markdown under each page's text
    python scripts/extract.py doc.pdf --tables --csv tables/   # also one CSV per table
    python scripts/extract.py doc.pdf --images imgs/   # save embedded images (original bytes where possible)
    python scripts/extract.py doc.pdf --ocr            # OCR pages that have no text layer (tesseract, chi_sim+eng)
    python scripts/extract.py doc.pdf --ocr all --lang eng
    python scripts/extract.py doc.pdf --words          # words with boxes (x0 top x1 bottom, points, origin top-left)

Text is in reading order (blocks sorted top-to-bottom, left-to-right). Coordinates everywhere in
this skill are PDF points (1/72 inch) with the origin at the TOP-LEFT of the page (PyMuPDF's
convention), so they match the rendered PNGs after scaling by dpi/72.

Part of the Ardelva pdf skill (Apache-2.0, see LICENSE.txt / NOTICE.txt).
"""

from __future__ import annotations

import argparse
import csv
import os
import shutil
import subprocess
import sys
import tempfile

import pymupdf


def parse_ranges(spec, n):
    if not spec:
        return list(range(1, n + 1))
    out = []
    for part in spec.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            a, b = part.split("-", 1)
            out += list(range(int(a or 1), int(b or n) + 1))
        else:
            out.append(int(part))
    return [i for i in out if 1 <= i <= n]


def open_pdf(path, password=None):
    doc = pymupdf.open(path)
    if doc.needs_pass:
        if not password or not doc.authenticate(password):
            sys.exit(f"{path} is encrypted: pass --password (ask the user for it)")
    return doc


def tessdata():
    try:
        return pymupdf.get_tessdata()
    except Exception:
        for p in ("/usr/share/tesseract-ocr/5/tessdata", "/usr/share/tesseract-ocr/4.00/tessdata", "/usr/share/tessdata"):
            if os.path.isdir(p):
                return p
    return None


def ocr_page(page, lang="chi_sim+eng", dpi=300):
    """OCR one page. Returns (text, words) where words are (x0, y0, x1, y1, word) in page points."""
    td = tessdata()
    try:
        tp = page.get_textpage_ocr(language=lang, dpi=dpi, full=True, tessdata=td)
        words = [w[:5] for w in page.get_text("words", textpage=tp, sort=True)]
        blocks = page.get_text("blocks", textpage=tp, sort=True)
        return "\n".join(b[4].strip() for b in blocks if b[6] == 0 and b[4].strip()), words
    except Exception as e:  # MuPDF built without OCR, or tessdata missing: use the tesseract CLI
        if not shutil.which("tesseract"):
            raise RuntimeError(f"OCR unavailable ({e}) and no tesseract command") from e
        with tempfile.TemporaryDirectory() as tmp:
            png = os.path.join(tmp, "p.png")
            page.get_pixmap(dpi=dpi).save(png)
            r = subprocess.run(["tesseract", png, "stdout", "-l", lang, "tsv"], capture_output=True, text=True)
            if r.returncode:
                raise RuntimeError(r.stderr.strip()) from e
        k = 72 / dpi
        words, lines, cur = [], [], None
        for row in r.stdout.splitlines()[1:]:
            f = row.split("\t")
            if len(f) < 12 or not f[11].strip():
                continue
            x, y, w, h = (int(v) for v in f[6:10])
            words.append((x * k, y * k, (x + w) * k, (y + h) * k, f[11]))
            key = tuple(f[1:5])
            if key != cur:
                lines.append([])
                cur = key
            lines[-1].append(f[11])
        join = lambda ws: "".join(ws) if lang.startswith("chi") else " ".join(ws)  # noqa: E731
        return "\n".join(join(l) for l in lines), words


def page_text(page):
    """Text in reading order: text blocks sorted top-to-bottom, left-to-right, one per paragraph."""
    blocks = page.get_text("blocks", sort=True)
    return "\n".join(b[4].strip() for b in blocks if b[6] == 0 and b[4].strip())


def table_markdown(rows):
    rows = [[("" if c is None else str(c)).replace("\n", " ").replace("|", "\\|").strip() for c in r] for r in rows if r]
    if not rows:
        return ""
    n = max(len(r) for r in rows)
    rows = [r + [""] * (n - len(r)) for r in rows]
    out = ["| " + " | ".join(rows[0]) + " |", "|" + "---|" * n]
    out += ["| " + " | ".join(r) + " |" for r in rows[1:]]
    return "\n".join(out)


def info(doc, path):
    lines = [f"# {os.path.basename(path)}", ""]
    lines.append(f"- pages: {doc.page_count}")
    sizes = {}
    for p in doc:
        key = (round(p.rect.width), round(p.rect.height), p.rotation)
        sizes.setdefault(key, []).append(p.number + 1)
    for (w, h, rot), pages in sizes.items():
        name = {(595, 842): "A4", (612, 792): "Letter", (842, 595): "A4 landscape", (792, 612): "Letter landscape"}.get((w, h), "")
        lines.append(f"- page size {w} x {h} pt {name}{' rotated %d' % rot if rot else ''}: pages {compact(pages)}")
    meta = {k: v for k, v in (doc.metadata or {}).items() if v}
    if meta:
        lines.append("- metadata: " + "; ".join(f"{k}={v}" for k, v in meta.items()))
    lines.append(f"- encrypted: {'yes' if doc.is_encrypted or doc.needs_pass else 'no'}")
    if doc.is_form_pdf:
        n = sum(1 for p in doc for _ in p.widgets())
        lines.append(f"- fillable form: yes, {n} widgets (python scripts/form_fields.py)")
    else:
        lines.append("- fillable form: no")
    toc = doc.get_toc()
    if toc:
        lines.append(f"- outline: {len(toc)} entries, top level: " + "; ".join(t[1] for t in toc if t[0] == 1)[:300])
    scanned, imgs = [], 0
    for p in doc:
        n_img = len(p.get_images(full=True))
        imgs += n_img
        if not p.get_text().strip() and (n_img or p.get_drawings()):
            scanned.append(p.number + 1)
    lines.append(f"- embedded images: {imgs}")
    if scanned:
        lines.append(f"- pages without a text layer (scanned? use --ocr): {compact(scanned)}")
    fonts = sorted({f[3].split("+")[-1] for p in doc for f in p.get_fonts() if f[3]})
    type3 = len({f[0] for p in doc for f in p.get_fonts() if f[2] == "Type3"})
    if fonts or type3:
        lines.append("- fonts: " + ", ".join(fonts[:20]) + (" ..." if len(fonts) > 20 else "")
                     + (f"{' + ' if fonts else ''}{type3} unnamed Type3 fonts" if type3 else ""))
    return "\n".join(lines)


def compact(nums):
    out, start, prev = [], None, None
    for n in nums:
        if start is None:
            start = prev = n
        elif n == prev + 1:
            prev = n
        else:
            out.append(f"{start}-{prev}" if prev != start else str(start))
            start = prev = n
    if start is not None:
        out.append(f"{start}-{prev}" if prev != start else str(start))
    return ",".join(out)


def save_images(doc, pages, outdir):
    os.makedirs(outdir, exist_ok=True)
    seen, paths = set(), []
    for i in pages:
        page = doc[i - 1]
        for k, img in enumerate(page.get_images(full=True), 1):
            xref = img[0]
            if xref in seen:
                continue
            seen.add(xref)
            try:
                info_ = doc.extract_image(xref)
            except Exception:
                info_ = None
            name = os.path.join(outdir, f"page{i:03d}-img{k:02d}")
            smask = img[1]
            if info_ and not smask and info_.get("ext") in ("png", "jpeg", "jpg", "jpx", "tiff", "bmp", "gif"):
                path = f"{name}.{info_['ext']}"
                with open(path, "wb") as f:
                    f.write(info_["image"])
            else:  # masks, CMYK, odd filters: re-encode as PNG
                pix = pymupdf.Pixmap(doc, xref)
                if smask:
                    pix = pymupdf.Pixmap(pix, pymupdf.Pixmap(doc, smask))
                if pix.colorspace and pix.colorspace.n > 3:
                    pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
                path = f"{name}.png"
                pix.save(path)
            paths.append(os.path.abspath(path))
    return paths


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("pdf")
    ap.add_argument("--pages", help="e.g. 1,3,5-7 (default all)")
    ap.add_argument("--password")
    ap.add_argument("--info", action="store_true", help="overview only")
    ap.add_argument("--tables", action="store_true", help="detect tables (page.find_tables) and print them as markdown")
    ap.add_argument("--strategy", default="lines", help="table detection: lines (ruled tables, default), lines_strict, text (unruled)")
    ap.add_argument("--csv", help="with --tables: also write each table to this folder as CSV")
    ap.add_argument("--images", metavar="DIR", help="save embedded images to DIR")
    ap.add_argument("--ocr", nargs="?", const="auto", choices=["auto", "all"], help="OCR pages without text (auto) or every page (all)")
    ap.add_argument("--lang", default="chi_sim+eng", help="tesseract languages (default chi_sim+eng)")
    ap.add_argument("--words", action="store_true", help="print words with their boxes instead of plain text")
    a = ap.parse_args()

    doc = open_pdf(a.pdf, a.password)
    pages = parse_ranges(a.pages, doc.page_count)
    print(info(doc, a.pdf))
    if a.info:
        return
    if a.images:
        paths = save_images(doc, pages, a.images)
        print(f"\n{len(paths)} images saved:")
        print("\n".join(paths))
        return
    n_tables = 0
    for i in pages:
        page = doc[i - 1]
        print(f"\n<!-- Page {i} -->")
        text = page_text(page)
        words = None
        if a.ocr == "all" or (a.ocr == "auto" and not text.strip()):
            try:
                text, words = ocr_page(page, a.lang)
                print("<!-- OCR text (check numbers and names against the page image) -->")
            except Exception as e:
                print(f"<!-- OCR failed: {e} -->")
        elif not text.strip():
            print("<!-- no text layer: scanned page? rerun with --ocr -->")
        if a.words:
            for w in words or page.get_text("words", sort=True):
                print(f"{w[0]:.1f} {w[1]:.1f} {w[2]:.1f} {w[3]:.1f}\t{w[4]}")
        else:
            print(text.strip())
        if a.tables:
            try:
                found = page.find_tables(strategy=a.strategy).tables
            except Exception as e:
                print(f"<!-- table detection failed: {e} -->")
                found = []
            for k, t in enumerate(found, 1):
                rows = t.extract()
                n_tables += 1
                x0, y0, x1, y1 = t.bbox
                print(f"\n<!-- Table {k} on page {i}: {t.row_count} rows x {t.col_count} cols, box {x0:.0f},{y0:.0f},{x1:.0f},{y1:.0f} -->")
                print(table_markdown(rows))
                if a.csv:
                    os.makedirs(a.csv, exist_ok=True)
                    path = os.path.join(a.csv, f"page{i:03d}-table{k}.csv")
                    with open(path, "w", newline="", encoding="utf-8-sig") as f:
                        csv.writer(f).writerows([["" if c is None else c for c in r] for r in rows])
                    print(f"<!-- saved {os.path.abspath(path)} -->")
    if a.tables and not n_tables and a.strategy != "text":
        print("\n<!-- no tables found; for tables without ruling lines try --strategy text -->")


if __name__ == "__main__":
    main()
