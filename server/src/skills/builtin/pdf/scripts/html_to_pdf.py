"""Create a PDF from HTML + CSS with headless Chromium (Playwright). Best typography, Chinese included.

    python scripts/html_to_pdf.py report.html output/report.pdf
    python scripts/html_to_pdf.py report.html out.pdf --footer "{page} / {pages}" --header "季度经营报告"
    python scripts/html_to_pdf.py report.html out.pdf --header-logo skills/品牌/refs/logo.png --footer "{page}"
    python scripts/html_to_pdf.py report.html out.pdf --format Letter --landscape --margin 15mm,18mm
    python scripts/html_to_pdf.py report.html out.pdf --header-html header.html --footer-html footer.html
    options: --css extra.css (appended last)  --wait 500 (ms, for JS charts)  --no-outline  --scale 1.0

Page size and margins: an @page rule in the HTML/CSS wins (see assets/report.css); otherwise
--format (default A4) and --margin (default 18mm, or 22mm top/bottom when a header/footer is given).
Header/footer text: {page} {pages} {title} {date}; they are drawn in the top/bottom margin, so keep
those margins >= 14mm. Relative paths (images, CSS) resolve against the HTML file's folder.

After printing it reports: page count, fonts actually embedded (a brand font that is missing from
the sandbox shows up as its fallback here), and elements wider than the page (overflow). Then render
the PDF with scripts/render.py and look at the pages.

Part of the Ardelva pdf skill (Apache-2.0, see LICENSE.txt / NOTICE.txt).
"""

from __future__ import annotations

import argparse
import base64
import html
import mimetypes
import os
import sys

FONT_STACK = "'Noto Sans CJK SC','Source Han Sans SC','Microsoft YaHei','PingFang SC','DejaVu Sans',sans-serif"


if os.path.isdir("/opt/pw-browsers"):
    os.environ.setdefault("PLAYWRIGHT_BROWSERS_PATH", "/opt/pw-browsers")


def launch(p):
    # 容器里：不用 Chromium 自己的沙盒，/dev/shm 很小时用磁盘
    args = ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"]
    try:
        return p.chromium.launch(args=args)
    except Exception as first:
        # 浏览器装在别处（环境变量没传进来）：按文件名找。只装了 headless shell 时可执行文件叫 chrome-headless-shell
        for cand in ("/opt/pw-browsers", os.environ.get("PLAYWRIGHT_BROWSERS_PATH", ""), os.path.expanduser("~/.cache/ms-playwright")):
            if not cand or not os.path.isdir(cand):
                continue
            for root, _, files in os.walk(cand):
                for exe in ("chrome-headless-shell", "headless_shell", "chrome", "chromium"):
                    if exe in files:
                        try:
                            return p.chromium.launch(executable_path=os.path.join(root, exe), args=args)
                        except Exception:
                            pass
        raise first


def band(text, logo, align, size=8.5):
    """A header/footer template. Chromium fills the span classes pageNumber, totalPages, title, date."""
    parts = []
    if logo:
        mime = mimetypes.guess_type(logo)[0] or "image/png"
        data = base64.b64encode(open(logo, "rb").read()).decode()
        parts.append(f'<img src="data:{mime};base64,{data}" style="height:7mm;vertical-align:middle">')
    if text:
        t = html.escape(text)
        for k, cls in (("{page}", "pageNumber"), ("{pages}", "totalPages"), ("{title}", "title"), ("{date}", "date")):
            t = t.replace(k, f'<span class="{cls}"></span>')
        parts.append(f"<span>{t}</span>")
    if not parts:
        return "<span></span>"
    just = "space-between" if logo and text else {"left": "flex-start", "right": "flex-end"}.get(align, "center")
    return (f'<div style="width:100%;margin:0 14mm;display:flex;justify-content:{just};align-items:center;'
            f'font-family:{FONT_STACK};font-size:{size}pt;color:#666;-webkit-print-color-adjust:exact">' + "".join(parts) + "</div>")


def margins(spec, header, footer):
    if not spec:
        v = "18mm"
        return {"top": "22mm" if header else v, "right": v, "bottom": "22mm" if footer else v, "left": v}
    p = [s.strip() for s in spec.split(",")]
    if len(p) == 1:
        p = p * 4
    elif len(p) == 2:
        p = [p[0], p[1], p[0], p[1]]
    elif len(p) == 3:
        p = [p[0], p[1], p[2], p[1]]
    return dict(zip(("top", "right", "bottom", "left"), p))


CHECK_JS = """() => {
  const W = document.documentElement.clientWidth, out = [];
  for (const el of document.body.querySelectorAll('*')) {
    const r = el.getBoundingClientRect();
    if (r.width && (r.right > W + 1 || r.left < -1) && getComputedStyle(el).position !== 'fixed') {
      const p = el.parentElement && el.parentElement.getBoundingClientRect();
      if (p && (p.right > W + 1 || p.left < -1)) continue;   // report the outermost only
      out.push(`${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${el.className && typeof el.className === 'string' ? '.' + el.className.split(' ')[0] : ''}: ${Math.round(r.width)}px wide, page ${W}px — "${(el.innerText || '').slice(0, 40).replace(/\\s+/g, ' ')}"`);
    }
    if (out.length > 10) break;
  }
  const imgs = [...document.images].filter(i => !i.complete || !i.naturalWidth).map(i => i.getAttribute('src'));
  const fams = new Set();
  for (const el of document.body.querySelectorAll('*')) {
    if ([...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) fams.add(getComputedStyle(el).fontFamily);
  }
  return {overflow: out, brokenImages: imgs, families: [...fams]};
}"""


def installed_families():
    import subprocess
    try:
        out = subprocess.run(["fc-list", ":", "family"], capture_output=True, text=True).stdout
    except FileNotFoundError:
        return None
    return {f.strip().lower() for line in out.splitlines() for f in line.split(",")}


GENERIC = {"serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui", "ui-sans-serif", "ui-serif", "inherit", "initial"}


def missing_fonts(families):
    """For each CSS font-family list in use: the first family when it is not installed, and what replaces it."""
    have = installed_families()
    if not have:
        return []
    out, seen = [], set()
    for stack in families:
        names = [n.strip().strip("'\"") for n in stack.split(",")]
        if not names or names[0].lower() in GENERIC or names[0].lower() in have or names[0] in seen:
            continue
        seen.add(names[0])
        fallback = next((n for n in names[1:] if n.lower() in have), "a default font")
        out.append((names[0], fallback))
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("html")
    ap.add_argument("out")
    ap.add_argument("--format", default="A4", help="A4 (default), A3, A5, Letter, Legal")
    ap.add_argument("--landscape", action="store_true")
    ap.add_argument("--margin", help="e.g. 18mm or 20mm,15mm (top/bottom,left/right) or t,r,b,l")
    ap.add_argument("--header", help="header text; {page} {pages} {title} {date}")
    ap.add_argument("--footer", help="footer text, e.g. '{page} / {pages}'")
    ap.add_argument("--header-logo", help="image placed in the header (left; text goes right)")
    ap.add_argument("--header-html", help="file with a custom header template (inline styles only)")
    ap.add_argument("--footer-html", help="file with a custom footer template")
    ap.add_argument("--align", default="center", choices=["left", "center", "right"], help="header/footer alignment")
    ap.add_argument("--css", action="append", default=[], help="extra stylesheet(s), applied last")
    ap.add_argument("--wait", type=int, default=0, help="extra ms to wait (JS-drawn charts)")
    ap.add_argument("--scale", type=float, default=1.0)
    ap.add_argument("--no-outline", action="store_true", help="don't build PDF bookmarks from headings")
    a = ap.parse_args()

    src = os.path.abspath(a.html)
    if not os.path.exists(src):
        sys.exit(f"not found: {a.html}")
    header = open(a.header_html, encoding="utf-8").read() if a.header_html else (
        band(a.header, a.header_logo, a.align) if (a.header or a.header_logo) else None)
    footer = open(a.footer_html, encoding="utf-8").read() if a.footer_html else (
        band(a.footer, None, a.align) if a.footer else None)

    from playwright.sync_api import sync_playwright

    os.makedirs(os.path.dirname(os.path.abspath(a.out)) or ".", exist_ok=True)
    with sync_playwright() as p:
        b = launch(p)
        pg = b.new_page()
        pg.goto("file://" + src, wait_until="networkidle")
        for css in a.css:
            pg.add_style_tag(content=open(css, encoding="utf-8").read())
        pg.evaluate("document.fonts.ready")
        if a.wait:
            pg.wait_for_timeout(a.wait)
        pg.emulate_media(media="print")
        check = pg.evaluate(CHECK_JS)
        opts = dict(path=a.out, format=a.format, landscape=a.landscape, print_background=True,
                    prefer_css_page_size=True, margin=margins(a.margin, header, footer), scale=a.scale)
        if header or footer:
            opts.update(display_header_footer=True, header_template=header or "<span></span>",
                        footer_template=footer or "<span></span>")
        if not a.no_outline:
            opts.update(outline=True, tagged=True)
        try:
            pg.pdf(**opts)
        except TypeError:  # older Playwright without outline/tagged
            opts.pop("outline", None), opts.pop("tagged", None)
            pg.pdf(**opts)
        b.close()

    import pymupdf
    doc = pymupdf.open(a.out)
    fonts = sorted({f[3].split("+")[-1] for pg_ in doc for f in pg_.get_fonts() if f[3]})
    type3 = len({f[0] for pg_ in doc for f in pg_.get_fonts() if f[2] == "Type3"})
    r = doc[0].rect
    print(f"{os.path.abspath(a.out)}: {doc.page_count} pages, {r.width:.0f}x{r.height:.0f} pt")
    print("fonts embedded:", ", ".join(fonts) or "(none by name)",
          f"+ {type3} Type3 fonts (Chromium embeds OpenType/CFF fonts such as Noto CJK this way; text stays selectable)" if type3 else "")
    for fam, fallback in missing_fonts(check["families"]):
        print(f"font not installed in the sandbox: {fam!r} -> the PDF uses {fallback!r} instead (fonts are embedded, so this is final)")
    for o in check["overflow"]:
        print("overflow:", o)
    for i in check["brokenImages"]:
        print("image not loaded:", i)
    blank = [i + 1 for i, pg_ in enumerate(doc) if not pg_.get_text().strip() and not pg_.get_images() and not pg_.get_drawings()]
    if blank:
        print("blank pages:", ", ".join(map(str, blank)))
    print("next: python skills/pdf/scripts/render.py", a.out, "--grid   (look at the pages)")


if __name__ == "__main__":
    main()
