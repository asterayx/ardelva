"""Deterministic lint for a .pptx: the checks that do not need eyes. Run it before render.py.

    python scripts/check_deck.py deck.pptx                    # all slides
    python scripts/check_deck.py deck.pptx --theme theme.json # also flag colors outside this palette
    options: --slides 2,5-7  --min-size 10  --json

Checks (E = must fix, W = look at it, I = for your information):
  off-slide      E shape entirely off the slide; W partly off (bleeds past an edge)
  overflow       E text estimated taller than its box (or past the slide bottom for auto-growing boxes);
                 W within 5% of the box height, or one line wider than a no-wrap box
  overlap        W two text shapes overlap; W text partly covering a picture, chart or table
  empty          W empty placeholder (PowerPoint shows "Click to add text" while editing)
  leftover       E placeholder / sample text left in (lorem ipsum, xxxx, "Click to add", [insert ...], TODO)
  font-size      W text smaller than --min-size pt (default 10)
  color          W hard-coded color that is not in the theme palette (--theme, else the deck's own theme)
  alt-text       W picture or chart without alt text
  no-title       I slide without a title (screen readers and the outline use it)
  font           I font that is not installed here: sizes are estimated from an installed font of
                 the same average width, so treat close overflow calls with ~10% slack

Text height is estimated with PIL font metrics and the same line breaking rules (spaces for Latin,
any character for CJK), 1.2 x font size per line. Close calls are approximate; render.py shows them.

Part of the Ardelva pptx skill (Apache-2.0, see LICENSE.txt / NOTICE.txt).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from deckmodel import A, EMU_PER_INCH, Deck, SCHEME_SLOTS, font_index, text_height  # noqa: E402
from render import parse_ranges  # noqa: E402

LEFTOVER = re.compile(r"lorem|ipsum|\bx{3,}\b|click to (add|edit)|单击此处|点击此处|\[insert|\binsert (text|title|here)\b|\bTODO\b|\bTBD\b|占位", re.I)
TOL = 0.02 * EMU_PER_INCH  # 0.02" tolerance for edges


def inch(v):
    return f"{v / EMU_PER_INCH:.2f}\""


def short(t, n=40):
    t = " ".join(t.split())
    return t if len(t) <= n else t[: n - 1] + "…"


def label(it):
    txt = it.text.text if it.text is not None and it.text.has_text() else ""
    return f"\"{it.name}\"" + (f" ({short(txt)})" if txt else "")


def palette(theme_json, view):
    if theme_json:
        t = json.load(open(theme_json, encoding="utf-8")) if not theme_json.lstrip().startswith("{") else json.loads(theme_json)
        cols = t.get("colors") or t
        return {str(cols[k]).upper() for k in SCHEME_SLOTS if k in cols}
    return {v.upper() for v in view.theme.colors.values()}


def overlap(a, b):
    x0, y0 = max(a[0], b[0]), max(a[1], b[1])
    x1, y1 = min(a[2], b[2]), min(a[3], b[3])
    return max(0, x1 - x0) * max(0, y1 - y0)


def area(r):
    return max(0, r[2] - r[0]) * max(0, r[3] - r[1])


def text_extent(it):
    """Rect of the text actually laid out (for top-anchored boxes the text may end well above the bottom)."""
    need, widest, _ = text_height(it.text, it.w)
    h = min(need, it.h) if it.text.autofit != "shape" else need
    if it.text.anchor == "ctr":
        y0 = it.y + (it.h - h) / 2
    elif it.text.anchor == "b":
        y0 = it.y + it.h - h
    else:
        y0 = it.y
    return (it.x, y0, it.x + it.w, y0 + h)


def check(deck, picks, min_size, theme_json):
    issues = []  # (slide, level, kind, message)
    fi = font_index()
    missing_fonts = set()
    for view in deck.slides():
        n = view.number
        if n not in picks:
            continue
        pal = palette(theme_json, view)
        pal |= {"FFFFFF", "000000"}
        items = view.items(inherited=False)
        add = lambda lvl, kind, msg: issues.append((n, lvl, kind, msg))
        has_title = False
        for it in items:
            r = it.rect
            # off-slide
            if it.w and it.h:
                inside = overlap(r, (0, 0, deck.width, deck.height))
                if inside == 0:
                    add("E", "off-slide", f"{label(it)} is entirely off the slide (at {inch(it.x)}, {inch(it.y)})")
                elif r[0] < -TOL or r[1] < -TOL or r[2] > deck.width + TOL or r[3] > deck.height + TOL:
                    sides = [s for s, bad in (("left", r[0] < -TOL), ("top", r[1] < -TOL), ("right", r[2] > deck.width + TOL), ("bottom", r[3] > deck.height + TOL)) if bad]
                    add("W", "off-slide", f"{label(it)} runs past the {'/'.join(sides)} edge of the slide")
            if it.ph_type in ("title", "ctrTitle") and it.text is not None and it.text.has_text():
                has_title = True
            # empty placeholders
            if it.ph_type and it.ph_type not in ("dt", "ftr", "sldNum", "hdr") and it.kind in ("text", "shape") and not (it.text and it.text.has_text()):
                add("W", "empty", f"empty placeholder \"{it.name}\" ({it.ph_type}, idx {it.ph_idx}): fill it or delete it")
            # alt text
            if it.kind == "pic" and not it.descr.strip():
                add("W", "alt-text", f"picture \"{it.name}\" has no alt text (set_alt_text(shape, '...'))")
            if it.kind == "chart" and not it.descr.strip():
                add("W", "alt-text", f"chart \"{it.name}\" has no alt text")
            # colors written on shapes and runs
            el = it.el
            bad = set()
            for c in el.iter(f"{A}srgbClr"):
                v = (c.get("val") or "").upper()
                if v and v not in pal:
                    bad.add(v)
            if bad:
                add("W", "color", f"{label(it)} uses colors outside the theme palette: {', '.join(sorted(bad)[:6])}")
            # text
            tb = it.text
            if tb is None or not tb.has_text() or it.kind == "line":
                continue
            for p in tb.paras:
                for run in p.runs:
                    if run.is_break or not run.text.strip():
                        continue
                    for fam in (run.font, run.font_ea if re.search(r"[⺀-鿿가-힯]", run.text) else ""):
                        if fam and not fi.resolve(fam)[2]:
                            missing_fonts.add(fam)
                    if LEFTOVER.search(run.text):
                        add("E", "leftover", f"{label(it)} looks like leftover placeholder text: \"{short(run.text)}\"")
            sizes = [r.size * tb.font_scale for p in tb.paras for r in p.runs if r.text.strip()]
            if sizes and min(sizes) < min_size - 0.01:
                add("W", "font-size", f"{label(it)} has {min(sizes):g}pt text (below {min_size:g}pt)")
            if not it.w or not it.h:
                continue
            need, widest, lines = text_height(tb, it.w)
            if tb.autofit == "shape":
                bottom = it.y + max(need, it.h)
                if bottom > deck.height + TOL:
                    add("E", "overflow", f"{label(it)} grows to fit its text and then runs past the slide bottom by {inch(bottom - deck.height)}")
            elif tb.wrap is False and widest > it.w * 1.02:
                add("W", "overflow", f"{label(it)} does not wrap and its longest line is {inch(widest)} wide in a {inch(it.w)} box")
            elif need > it.h * 1.05:
                fix = "PowerPoint will shrink it (autofit), but check it" if tb.autofit == "norm" and tb.font_scale >= 0.999 else "shorten it, enlarge the box or split the slide"
                add("E" if tb.autofit != "norm" else "W", "overflow",
                    f"{label(it)} needs ~{inch(need)} of height but the box is {inch(it.h)} ({lines} lines): {fix}")
            elif need > it.h * 0.95 and need > it.h - 0.15 * EMU_PER_INCH:
                add("W", "overflow", f"{label(it)} is tight: needs ~{inch(need)} of {inch(it.h)}")
        # overlaps
        texts = [it for it in items if it.kind == "text" and it.text is not None and it.text.has_text()]
        solids = [it for it in items if it.kind in ("pic", "chart", "table", "graphic")]
        for i, a in enumerate(texts):
            ra = text_extent(a)
            for b in texts[i + 1:]:
                rb = text_extent(b)
                o = overlap(ra, rb)
                if o > 0.05 * min(area(ra), area(rb)) and o > (0.05 * EMU_PER_INCH) ** 2:
                    add("W", "overlap", f"{label(a)} and {label(b)} overlap")
            for s in solids:
                o = overlap(ra, s.rect)
                if o > 0.05 * area(ra) and o < 0.95 * area(ra):
                    add("W", "overlap", f"{label(a)} partly covers {s.kind} \"{s.name}\"")
        if not has_title:
            add("I", "no-title", "no title placeholder with text")
    if missing_fonts:
        notes = []
        for f in sorted(missing_fonts):
            real, scale, _ = fi.resolve(f)
            notes.append(f"{f} (measured with {real}" + (f" x{scale:.2f})" if abs(scale - 1) > 0.01 else ")"))
        issues.append((0, "I", "font", "not installed here, sizes estimated: " + "; ".join(notes)))
    return issues


def main():
    ap = argparse.ArgumentParser(description="Lint a .pptx (see the module docstring)")
    ap.add_argument("deck")
    ap.add_argument("--slides")
    ap.add_argument("--min-size", type=float, default=10.0)
    ap.add_argument("--theme", help="theme.json (or inline JSON) whose colors are allowed")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    deck = Deck(a.deck)
    n = len(deck.prs.slides)
    picks = set(parse_ranges(a.slides, n))
    issues = check(deck, picks, a.min_size, a.theme)
    if a.json:
        print(json.dumps([{"slide": s, "level": l, "kind": k, "message": m} for s, l, k, m in issues], ensure_ascii=False, indent=1))
        return
    errs = sum(1 for i in issues if i[1] == "E")
    warns = sum(1 for i in issues if i[1] == "W")
    print(f"{os.path.basename(a.deck)}: {n} slides, {deck.width / EMU_PER_INCH:.2f}\" x {deck.height / EMU_PER_INCH:.2f}\" — {errs} errors, {warns} warnings")
    cur = None
    for s, lvl, kind, msg in sorted(issues, key=lambda i: (i[0] or 10 ** 6, "EWI".index(i[1]))):
        if s != cur:
            cur = s
            print(f"\nSlide {s}" if s else "\nDeck")
        print(f"  {lvl} {kind:<10} {msg}")
    if not issues:
        print("No issues found.")
    sys.exit(1 if errs else 0)


if __name__ == "__main__":
    main()
