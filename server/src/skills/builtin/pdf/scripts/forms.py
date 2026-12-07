"""PDF forms with PyMuPDF: list and fill fillable fields, or write onto forms that have none.
Follow FORMS.md step by step.

    python scripts/forms.py fields form.pdf [field_info.json]           # fillable fields -> JSON (and a summary)
    python scripts/forms.py fill form.pdf field_values.json out.pdf     # validate values, fill widgets
    python scripts/forms.py structure form.pdf form_structure.json      # non-fillable: labels, lines, checkboxes
    python scripts/forms.py annotate form.pdf fields.json out.pdf       # non-fillable: write text into entry boxes

Coordinates are PDF points with the origin at the TOP-LEFT of the page: rect = [x0, top, x1, bottom].
fields.json for `annotate` may instead use image pixels (pages[].image_width/image_height), as in FORMS.md.

Part of the Ardelva pdf skill (Apache-2.0, see LICENSE.txt / NOTICE.txt). The JSON formats and the
workflow follow the upstream anthropics/skills pdf skill.
"""

from __future__ import annotations

import argparse
import html
import json
import os
import sys

import pymupdf

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from extract import open_pdf  # noqa: E402

TYPES = {
    pymupdf.PDF_WIDGET_TYPE_TEXT: "text",
    pymupdf.PDF_WIDGET_TYPE_CHECKBOX: "checkbox",
    pymupdf.PDF_WIDGET_TYPE_RADIOBUTTON: "radio_group",
    pymupdf.PDF_WIDGET_TYPE_COMBOBOX: "choice",
    pymupdf.PDF_WIDGET_TYPE_LISTBOX: "choice",
    pymupdf.PDF_WIDGET_TYPE_SIGNATURE: "signature",
    pymupdf.PDF_WIDGET_TYPE_BUTTON: "button",
}


def rnd(r):
    return [round(v, 1) for v in (r.x0, r.y0, r.x1, r.y1)]


def field_info(doc):
    """Upstream field_info.json format: field_id, type, page, rect (+ checked_value / radio_options / choice_options)."""
    out, radios = [], {}
    for page in doc:
        for w in page.widgets():
            t = TYPES.get(w.field_type, f"unknown ({w.field_type_string})")
            if t == "button":
                continue
            if t == "radio_group":
                g = radios.setdefault(w.field_name, {"field_id": w.field_name, "type": "radio_group",
                                                     "page": page.number + 1, "radio_options": []})
                g["radio_options"].append({"value": w.on_state(), "rect": rnd(w.rect)})
                if w.field_value not in (False, "Off", None, ""):
                    g["current_value"] = w.field_value
                continue
            f = {"field_id": w.field_name, "type": t, "page": page.number + 1, "rect": rnd(w.rect)}
            if w.field_label:
                f["tooltip"] = w.field_label
            if t == "checkbox":
                f["checked_value"] = w.on_state() or "Yes"
                f["unchecked_value"] = "Off"
            elif t == "choice":
                opts = w.choice_values or []
                f["choice_options"] = [{"value": o[0], "text": o[1]} if isinstance(o, (list, tuple)) else {"value": o, "text": o} for o in opts]
            elif t == "text" and w.text_maxlen:
                f["max_length"] = w.text_maxlen
            if w.field_value not in (None, "", "Off", False):
                f["current_value"] = w.field_value
            if w.field_flags & 1:
                f["read_only"] = True
            out.append(f)
    out += radios.values()
    out.sort(key=lambda f: (f["page"], (f.get("rect") or f["radio_options"][0]["rect"])[1], (f.get("rect") or f["radio_options"][0]["rect"])[0]))
    return out


def cmd_fields(a):
    doc = open_pdf(a.pdf, a.password)
    if not doc.is_form_pdf:
        print("This PDF has no fillable form fields: follow 'Non-fillable fields' in FORMS.md (forms.py structure).")
        return
    info = field_info(doc)
    if a.out:
        with open(a.out, "w", encoding="utf-8") as f:
            json.dump(info, f, ensure_ascii=False, indent=2)
        print(f"Wrote {len(info)} fields to {os.path.abspath(a.out)}")
    for f in info:
        extra = ""
        if f["type"] == "checkbox":
            extra = f" checked_value={f['checked_value']}"
        elif f["type"] == "radio_group":
            extra = " options=" + ",".join(o["value"] for o in f["radio_options"])
        elif f["type"] == "choice":
            extra = " options=" + ",".join(str(o["value"]) for o in f["choice_options"])[:120]
        cur = f" current={f['current_value']!r}" if "current_value" in f else ""
        print(f"p{f['page']} {f['type']:<11} {f['field_id']}{extra}{cur}" + (f"  ({f['tooltip']})" if f.get("tooltip") else ""))


def validation_error(info, value):
    t, fid = info["type"], info["field_id"]
    if t == "checkbox":
        if value not in (info["checked_value"], info["unchecked_value"], True, False):
            return f'ERROR: invalid value "{value}" for checkbox "{fid}": use "{info["checked_value"]}" (checked) or "Off"'
    elif t == "radio_group":
        vals = [o["value"] for o in info["radio_options"]]
        if value not in vals:
            return f'ERROR: invalid value "{value}" for radio group "{fid}": one of {vals}'
    elif t == "choice":
        vals = [o["value"] for o in info["choice_options"]] + [o["text"] for o in info["choice_options"]]
        if value not in vals:
            return f'ERROR: invalid value "{value}" for choice "{fid}": one of {vals[:len(vals) // 2]}'
    elif t == "text":
        if info.get("max_length") and len(str(value)) > info["max_length"]:
            return f'ERROR: "{fid}" holds at most {info["max_length"]} characters'
    elif t == "signature":
        return f'ERROR: "{fid}" is a signature field; it cannot be filled with text'
    return None


def _seg_width(seg, ascii_, fs):
    return pymupdf.get_text_length(seg, "helv", fs) if ascii_ else fs * len(seg)


def cjk_appearance(doc, page, w, text):
    """PyMuPDF's own appearance stream drops some Chinese characters, so write it ourselves:
    ASCII in Helvetica, everything else in the viewer's built-in Chinese font (Adobe-GB1, not embedded)."""
    ap = doc.xref_get_key(w.xref, "AP/N")
    if ap[0] != "xref":
        return
    apx = int(ap[1].split()[0])
    f_zh = page.insert_font(fontname="china-s")
    f_la = page.insert_font(fontname="helv")
    bbox = [float(v) for v in doc.xref_get_key(apx, "BBox")[1].strip("[] ").split()]
    W, H = bbox[2] - bbox[0], bbox[3] - bbox[1]
    multiline = bool(w.field_flags & (1 << 12))
    fs = w.text_fontsize or (10 if multiline else min(12, H * 0.68))
    pad = 2
    runs = []  # (text, is_ascii)
    for ch in text:
        a_ = ord(ch) < 0x7F
        if runs and runs[-1][1] == a_:
            runs[-1][0] += ch
        else:
            runs.append([ch, a_])
    lines, cur, cur_w = [], [], 0.0  # wrap by character for multi-line fields
    for seg, a_ in runs:
        for ch in seg:
            if ch == "\n" and multiline:
                lines.append(cur); cur, cur_w = [], 0.0
                continue
            cw = _seg_width(ch, a_, fs)
            if multiline and cur_w + cw > W - 2 * pad and cur:
                lines.append(cur); cur, cur_w = [], 0.0
            if cur and cur[-1][1] == a_:
                cur[-1][0] += ch
            else:
                cur.append([ch, a_])
            cur_w += cw
    lines.append(cur)
    if not multiline:  # single line: shrink to fit
        total = sum(_seg_width(t, a_, fs) for t, a_ in lines[0])
        if total > W - 2 * pad:
            fs = max(5, fs * (W - 2 * pad) / total)
    lead = fs * 1.2
    y = H - pad - fs if multiline else (H - fs) / 2 + fs * 0.22
    r, g, b = (w.text_color or [0, 0, 0])[:3] if w.text_color else (0, 0, 0)
    ops = []
    if w.border_color and (w.border_width or 0) > 0:  # keep the field's border, which the old stream drew
        bc, bw = w.border_color[:3], w.border_width
        if len(bc) == 3:
            ops.append(f"q {bc[0]} {bc[1]} {bc[2]} RG {bw} w {bw / 2} {bw / 2} {W - bw:.2f} {H - bw:.2f} re S Q")
    ops += [f"/Tx BMC q {pad} {pad} {W - 2 * pad:.2f} {H - 2 * pad:.2f} re W n BT {r} {g} {b} rg"]
    for i, line in enumerate(lines):
        ops.append(f"1 0 0 1 {pad} {y - i * lead:.2f} Tm")
        for t, a_ in line:
            if a_:
                esc = t.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
                ops.append(f"/FLa {fs:.2f} Tf ({esc}) Tj")
            else:
                ops.append(f"/FZh {fs:.2f} Tf <{t.encode('utf-16-be').hex().upper()}> Tj")
    ops.append("ET Q EMC")
    doc.update_stream(apx, " ".join(ops).encode("latin-1"))
    doc.xref_set_key(apx, "Resources", f"<</Font<</FZh {f_zh} 0 R/FLa {f_la} 0 R>>>>")


def cmd_fill(a):
    doc = open_pdf(a.pdf, a.password)
    values = json.load(open(a.values, encoding="utf-8"))
    infos = {f["field_id"]: f for f in field_info(doc)}
    errors = []
    for v in values:
        if "value" not in v:
            continue
        f = infos.get(v["field_id"])
        if not f:
            errors.append(f'ERROR: "{v["field_id"]}" is not a field id (forms.py fields lists them)')
            continue
        if v.get("page") and v["page"] != f["page"]:
            errors.append(f'ERROR: wrong page for "{v["field_id"]}": got {v["page"]}, it is on page {f["page"]}')
        err = validation_error(f, v["value"])
        if err:
            errors.append(err)
    if errors:
        print("\n".join(errors))
        sys.exit(1)
    want = {v["field_id"]: v["value"] for v in values if "value" in v}
    filled = 0
    for page in doc:
        for w in page.widgets():
            if w.field_name not in want:
                continue
            val = want[w.field_name]
            if w.field_type == pymupdf.PDF_WIDGET_TYPE_RADIOBUTTON:
                w.field_value = w.on_state() if w.on_state() == val else "Off"
            elif w.field_type == pymupdf.PDF_WIDGET_TYPE_CHECKBOX:
                w.field_value = w.on_state() if val in (True, w.on_state()) else "Off"
            else:
                val = str(val)
                if w.field_type in (pymupdf.PDF_WIDGET_TYPE_COMBOBOX, pymupdf.PDF_WIDGET_TYPE_LISTBOX):
                    for o in w.choice_values or []:  # display text given instead of the export value
                        if isinstance(o, (list, tuple)) and val == o[1]:
                            val = o[0]
                w.field_value = val
            w.update()
            if w.field_type in (pymupdf.PDF_WIDGET_TYPE_TEXT, pymupdf.PDF_WIDGET_TYPE_COMBOBOX) and any(ord(c) > 0x7E for c in str(w.field_value)):
                cjk_appearance(doc, page, w, str(w.field_value))
            filled += 1
    doc.save(a.out, garbage=3, deflate=True)
    print(f"Filled {filled} widgets -> {os.path.abspath(a.out)}")
    print("Check: python scripts/render.py", a.out, "--fields   and look at the pages")


def cmd_structure(a):
    doc = open_pdf(a.pdf, a.password)
    st = {"pages": [], "labels": [], "lines": [], "checkboxes": [], "row_boundaries": []}
    for page in doc:
        n = page.number + 1
        st["pages"].append({"page_number": n, "width": round(page.rect.width, 1), "height": round(page.rect.height, 1)})
        for w in page.get_text("words", sort=True):
            st["labels"].append({"page": n, "text": w[4], "x0": round(w[0], 1), "top": round(w[1], 1),
                                 "x1": round(w[2], 1), "bottom": round(w[3], 1)})
        for d in page.get_drawings():
            for it in d["items"]:
                if it[0] == "l":
                    p1, p2 = it[1], it[2]
                    if abs(p1.y - p2.y) < 1 and abs(p2.x - p1.x) > page.rect.width * 0.25:
                        st["lines"].append({"page": n, "y": round(p1.y, 1), "x0": round(min(p1.x, p2.x), 1), "x1": round(max(p1.x, p2.x), 1)})
                elif it[0] in ("re", "qu"):
                    r = it[1] if it[0] == "re" else it[1].rect
                    if 5 <= r.width <= 16 and 5 <= r.height <= 16 and abs(r.width - r.height) < 2:
                        st["checkboxes"].append({"page": n, "x0": round(r.x0, 1), "top": round(r.y0, 1), "x1": round(r.x1, 1),
                                                 "bottom": round(r.y1, 1), "center_x": round((r.x0 + r.x1) / 2, 1),
                                                 "center_y": round((r.y0 + r.y1) / 2, 1)})
                    elif r.height < 1.5 and r.width > page.rect.width * 0.25:  # thin filled rect used as a rule
                        st["lines"].append({"page": n, "y": round(r.y0, 1), "x0": round(r.x0, 1), "x1": round(r.x1, 1)})
    by_page = {}
    for l in st["lines"]:
        by_page.setdefault(l["page"], set()).add(l["y"])
    for n, ys in by_page.items():
        ys = sorted(ys)
        for y0, y1 in zip(ys, ys[1:]):
            if y1 - y0 > 2:
                st["row_boundaries"].append({"page": n, "row_top": y0, "row_bottom": y1, "row_height": round(y1 - y0, 1)})
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(st, f, ensure_ascii=False, indent=2)
    print(f"{len(st['pages'])} pages, {len(st['labels'])} labels, {len(st['lines'])} lines, "
          f"{len(st['checkboxes'])} checkboxes, {len(st['row_boundaries'])} rows -> {os.path.abspath(a.out)}")
    if not st["labels"]:
        print("No text found: scanned form. Use Approach B (visual estimation) in FORMS.md.")


def cmd_annotate(a):
    doc = open_pdf(a.pdf, a.password)
    spec = json.load(open(a.fields, encoding="utf-8"))
    pages = {p["page_number"]: p for p in spec.get("pages", [])}
    n, warn = 0, []
    for f in spec["form_fields"]:
        et = f.get("entry_text") or {}
        text = et.get("text")
        if not text:
            continue
        page = doc[f["page_number"] - 1]
        if not page.is_wrapped:
            page.wrap_contents()
        info = pages.get(f["page_number"], {})
        b = f["entry_bounding_box"]
        if "image_width" in info:
            sx, sy = page.rect.width / info["image_width"], page.rect.height / info["image_height"]
            b = [b[0] * sx, b[1] * sy, b[2] * sx, b[3] * sy]
        rect = pymupdf.Rect(b) * page.derotation_matrix if page.rotation else pymupdf.Rect(b)
        size = et.get("font_size", 10)
        color = et.get("font_color", "000000").lstrip("#")
        align = "center" if rect.width < 24 else "left"  # checkbox marks centred in their box
        css = (f"* {{font-family: sans-serif; font-size: {size}pt; color: #{color}; line-height: 1.15; margin: 0; text-align: {align};}}")
        body = html.escape(str(text)).replace("\n", "<br>")
        spare, scale = page.insert_htmlbox(rect, f"<div>{body}</div>", css=css, scale_low=0.6)
        if spare < 0:
            warn.append(f'"{f.get("description", f.get("field_label", "?"))}": text does not fit its box even at 60% size')
        elif scale < 1:
            warn.append(f'"{f.get("description", f.get("field_label", "?"))}": text shrunk to {scale:.0%} to fit')
        n += 1
    doc.save(a.out, garbage=3, deflate=True)
    print(f"Wrote {n} entries -> {os.path.abspath(a.out)}")
    for w in warn:
        print("warning:", w)
    print("Check: python scripts/render.py", a.out, "--boxes", a.fields, "  and look at the pages")


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--password", help="password of the input PDF")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("fields", parents=[common]); s.add_argument("pdf"); s.add_argument("out", nargs="?"); s.set_defaults(f=cmd_fields)
    s = sub.add_parser("fill", parents=[common]); s.add_argument("pdf"); s.add_argument("values"); s.add_argument("out"); s.set_defaults(f=cmd_fill)
    s = sub.add_parser("structure", parents=[common]); s.add_argument("pdf"); s.add_argument("out"); s.set_defaults(f=cmd_structure)
    s = sub.add_parser("annotate", parents=[common]); s.add_argument("pdf"); s.add_argument("fields"); s.add_argument("out"); s.set_defaults(f=cmd_annotate)
    a = ap.parse_args()
    a.f(a)


if __name__ == "__main__":
    main()
