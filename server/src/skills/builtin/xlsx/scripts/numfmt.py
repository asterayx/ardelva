"""Excel number formats -> display text (approximation used by render.py and TEXT()).

Handles General, 0 / 0.00 / #,##0.00, percentages, thousands scaling (#,##0,"K"), scientific,
literal text and currency symbols ([$¥-804], "$", \\€), up to four sections (pos;neg;zero;text),
[Red]-style colors (returned separately), dates and times (yyyy-mm-dd, m/d/yy, yyyy"年"m"月"d"日",
hh:mm:ss, AM/PM), and @ for text. Fractions and conditions like [>1000] fall back to General.

Part of the Ardelva xlsx skill (Apache-2.0, see LICENSE.txt / NOTICE.txt).
"""

from __future__ import annotations

import datetime as dt
import math
import re

EPOCH = dt.datetime(1899, 12, 30)
COLORS = {"black": "#000000", "red": "#FF0000", "green": "#008000", "blue": "#0000FF", "yellow": "#FFFF00",
          "magenta": "#FF00FF", "cyan": "#00FFFF", "white": "#FFFFFF"}
BUILTIN = {0: "General", 1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00", 9: "0%", 10: "0.00%", 11: "0.00E+00",
           14: "yyyy/m/d", 15: "d-mmm-yy", 16: "d-mmm", 17: "mmm-yy", 18: "h:mm AM/PM", 19: "h:mm:ss AM/PM",
           20: "h:mm", 21: "h:mm:ss", 22: "yyyy/m/d h:mm", 37: "#,##0 ;(#,##0)", 38: "#,##0 ;[Red](#,##0)",
           39: "#,##0.00;(#,##0.00)", 40: "#,##0.00;[Red](#,##0.00)", 45: "mm:ss", 46: "[h]:mm:ss", 47: "mmss.0",
           48: "##0.0E+0", 49: "@"}


def to_serial(v):
    if isinstance(v, dt.datetime):
        return (v - EPOCH).total_seconds() / 86400
    if isinstance(v, dt.date):
        return float((v - EPOCH.date()).days)
    if isinstance(v, dt.time):
        return (v.hour * 3600 + v.minute * 60 + v.second + v.microsecond / 1e6) / 86400
    if isinstance(v, dt.timedelta):
        return v.total_seconds() / 86400
    return v


def from_serial(x):
    return EPOCH + dt.timedelta(days=float(x))


def split_sections(fmt):
    out, cur, q, br = [], "", False, False
    i = 0
    while i < len(fmt):
        c = fmt[i]
        if c == "\\" and i + 1 < len(fmt):
            cur += fmt[i:i + 2]
            i += 2
            continue
        if c == '"':
            q = not q
        elif c == "[" and not q:
            br = True
        elif c == "]" and not q:
            br = False
        if c == ";" and not q and not br:
            out.append(cur)
            cur = ""
        else:
            cur += c
        i += 1
    out.append(cur)
    return out


def general(v):
    if isinstance(v, bool):
        return "TRUE" if v else "FALSE"
    if isinstance(v, (int, float)):
        if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
            return "#NUM!"
        if v == int(v) and abs(v) < 1e11:
            return str(int(v))
        a = abs(v)
        if a >= 1e11 or a < 1e-9:
            s = f"{v:.5E}"
            m, e = s.split("E")
            m = m.rstrip("0").rstrip(".")
            return f"{m}E{'+' if int(e) >= 0 else '-'}{abs(int(e)):02d}"
        digits = max(0, 10 - int(math.floor(math.log10(a))))
        return f"{round(v, digits):.{digits}f}".rstrip("0").rstrip(".")
    return "" if v is None else str(v)


def _literal(sec):
    """Section -> list of (kind, text): kind 'lit' or 'pat' (placeholders) ; plus color."""
    color = None
    items = []
    i = 0
    while i < len(sec):
        c = sec[i]
        if c == '"':
            j = sec.find('"', i + 1)
            j = len(sec) if j < 0 else j
            items.append(("lit", sec[i + 1:j]))
            i = j + 1
        elif c == "\\" and i + 1 < len(sec):
            items.append(("lit", sec[i + 1]))
            i += 2
        elif c == "[":
            j = sec.find("]", i)
            j = len(sec) if j < 0 else j
            inner = sec[i + 1:j]
            if inner.lower() in COLORS:
                color = COLORS[inner.lower()]
            elif inner.startswith("$"):
                sym = inner[1:].split("-")[0]
                if sym:
                    items.append(("lit", sym))
            elif re.fullmatch(r"[hms]+", inner, re.I):
                items.append(("elapsed", inner.lower()))
            i = j + 1
        elif c == "_" and i + 1 < len(sec):
            items.append(("lit", " "))
            i += 2
        elif c == "*" and i + 1 < len(sec):
            i += 2
        else:
            items.append(("raw", c))
            i += 1
    return items, color


def _is_date(items):
    return any(k == "raw" and t.lower() in "ymdhs" for k, t in items) or any(k == "elapsed" for k, _ in items)


def _fmt_date(v, items):
    try:
        d = from_serial(v)
    except (OverflowError, ValueError):
        return "#" * 8
    raw = "".join(t if k == "raw" else "\x00" for k, t in items)
    lits = [t for k, t in items if k == "lit"]
    ampm = bool(re.search(r"AM/PM|A/P", raw, re.I))
    out, i, li = [], 0, 0
    prev_hour = False
    while i < len(raw):
        if raw[i] == "\x00":
            out.append(lits[li] if li < len(lits) else "")
            li += 1
            i += 1
            continue
        m = re.match(r"AM/PM|A/P|y+|m+|d+|h+|s+|0+|.", raw[i:], re.I)
        tok = m.group(0)
        lo = tok.lower()
        if lo in ("am/pm", "a/p"):
            out.append(("AM" if d.hour < 12 else "PM") if lo == "am/pm" else ("A" if d.hour < 12 else "P"))
        elif lo[0] == "y":
            out.append(f"{d.year % 100:02d}" if len(lo) <= 2 else str(d.year))
        elif lo[0] == "m":
            nxt = raw[i + len(tok):].lstrip(":. ")
            if prev_hour or (nxt[:1].lower() == "s"):
                out.append(f"{d.minute:02d}" if len(lo) >= 2 else str(d.minute))
            else:
                out.append({1: str(d.month), 2: f"{d.month:02d}", 3: d.strftime("%b"), 4: d.strftime("%B")}.get(len(lo), d.strftime("%B")[0]))
        elif lo[0] == "d":
            out.append({1: str(d.day), 2: f"{d.day:02d}", 3: d.strftime("%a")}.get(len(lo), d.strftime("%A")))
        elif lo[0] == "h":
            h = d.hour % 12 or 12 if ampm else d.hour
            out.append(f"{h:02d}" if len(lo) >= 2 else str(h))
            prev_hour = True
            i += len(tok)
            continue
        elif lo[0] == "s":
            out.append(f"{d.second:02d}" if len(lo) >= 2 else str(d.second))
        elif lo[0] == "0":
            frac = (v * 86400) % 1
            out.append(f"{frac:.{len(lo)}f}"[1:])
        else:
            out.append(tok)
        if lo[0] not in " :/-.":
            prev_hour = False if lo[0] != "m" else prev_hour
        i += len(tok)
    for k, t in items:
        if k == "elapsed":
            total = v * {"h": 24, "m": 1440, "s": 86400}[t[0]]
            return str(int(total)) + "".join(out)
    return "".join(out)


def _fmt_number(v, items):
    raw = "".join(t if k == "raw" else "\x00" for k, t in items)
    lits = [t for k, t in items if k == "lit"]
    pct = raw.count("%")
    v = v * (100 ** pct)
    sci = re.search(r"[eE][+-]", raw)
    m = re.search(r"[0#?,.]*[0#?][0#?,.]*", raw) or re.search(r"[0#?]+", raw)
    if not m:  # literal-only section, e.g. "-"
        out, li = [], 0
        for ch in raw:
            if ch == "\x00":
                out.append(lits[li]); li += 1
            else:
                out.append(ch)
        return "".join(out)
    pat = m.group(0)
    # trailing commas scale by 1000
    while pat.endswith(","):
        v /= 1000
        pat = pat[:-1]
    intp, _, decp = pat.partition(".")
    nd = sum(1 for c in decp if c in "0#?")
    min_d = decp.count("0")
    grouping = "," in intp
    min_int = intp.count("0")
    if sci:
        exp_digits = len(re.match(r"[eE][+-]([0#]+)", raw[sci.start():]).group(1)) if re.match(r"[eE][+-]([0#]+)", raw[sci.start():]) else 2
        s = f"{abs(v):.{nd}E}"
        mant, e = s.split("E")
        num = f"{mant}E{'+' if int(e) >= 0 else '-'}{abs(int(e)):0{exp_digits}d}"
        end = sci.end() + exp_digits
    else:
        s = f"{abs(v):,.{nd}f}" if grouping else f"{abs(v):.{nd}f}"
        if nd > min_d:  # optional decimals (#)
            whole, _, frac = s.partition(".")
            frac = frac.rstrip("0")
            frac = frac + "0" * max(0, min_d - len(frac))
            s = whole + ("." + frac if frac else ("." if "." in pat and min_d == 0 and nd == 0 else ""))
        whole, dot, frac = s.partition(".")
        if min_int == 0 and whole in ("0", ""):
            whole = ""
        elif len(whole.replace(",", "")) < min_int:
            whole = whole.zfill(min_int)
        num = whole + dot + frac
        end = m.end()
    out, li = [], 0
    for idx, ch in enumerate(raw):
        if idx == m.start():
            out.append(num)
        elif m.start() < idx < end:
            continue
        elif ch == "\x00":
            out.append(lits[li]); li += 1
        else:
            out.append(ch)
    return "".join(out)


def format_value(v, fmt="General"):
    """Display text and font color (or None) of value v under number format fmt."""
    if v is None:
        return "", None
    if isinstance(v, (int, float)) and not isinstance(v, bool) and fmt and fmt.startswith("[") and re.match(r"\[[<>=]", fmt):
        return general(v), None
    fmt = fmt or "General"
    v = to_serial(v)
    secs = split_sections(fmt)
    if isinstance(v, str):
        if len(secs) >= 4:
            items, color = _literal(secs[3])
            return "".join(v if (k == "raw" and t == "@") else t for k, t in items), color
        if "@" in secs[0]:
            items, color = _literal(secs[0])
            return "".join(v if (k == "raw" and t == "@") else t for k, t in items), color
        return v, None
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return general(v), None
    sec = secs[0]
    neg_own = False
    if v < 0 and len(secs) >= 2 and secs[1] != "":
        sec, neg_own = secs[1], True
    elif v == 0 and len(secs) >= 3:
        sec, neg_own = secs[2], True
    if sec.strip().lower() == "general" or sec == "":
        txt = general(abs(v) if neg_own else v)
        return txt, None
    if re.search(r"[#0?]+ *[?#0]*/[?#0]+", sec):  # fractions: not drawn exactly
        return general(v), None
    items, color = _literal(sec)
    try:
        if _is_date(items):
            return _fmt_date(v, items), color
        txt = _fmt_number(abs(v), items)
    except Exception:
        return general(v), None
    if v < 0 and not neg_own and re.search(r"[1-9]", txt):
        txt = "-" + txt
    return txt, color


def is_date_format(fmt):
    if not fmt or fmt == "General":
        return False
    items, _ = _literal(split_sections(fmt)[0])
    return _is_date(items)
