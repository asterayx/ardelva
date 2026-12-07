"""Tracked changes (redlines) in a .docx: list them, accept or reject them, and check a redlined
document against its original.

    python scripts/changes.py list contract.docx                    # every insertion / deletion / format change
    python scripts/changes.py accept contract.docx clean.docx       # all changes accepted (a clean copy)
    python scripts/changes.py reject contract.docx original.docx    # all changes rejected
    python scripts/changes.py accept in.docx out.docx --author Claude   # only one author's changes
    python scripts/changes.py check redlined.docx --original contract.docx [--author Claude]

`check` is the test to run after redlining by hand: rejecting every tracked change in the edited file
must give back the original's text exactly. Any difference is an edit made WITHOUT <w:ins>/<w:del>
around it (invisible in Word's "Simple Markup" view) and is printed with its paragraph. With --author,
it also lists new changes that carry another author name. It also checks the markup itself
(w:id / w:author present and unique, <w:delText> inside <w:del>, paragraph-mark order).

Accepting a deleted paragraph mark joins the paragraph to the next one, as Word does, so a paragraph
whose text and mark are both deleted disappears instead of leaving an empty (or empty-bullet) line.
Works on word/document.xml, headers, footers, footnotes and endnotes. Pure lxml.

Part of the Ardelva docx skill (Apache-2.0, see LICENSE.txt / NOTICE.txt).
"""

from __future__ import annotations

import argparse
import difflib
import io
import os
import re
import sys
import zipfile

from lxml import etree

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
PARSER = etree.XMLParser(resolve_entities=False, no_network=True, huge_tree=True)
PART_RE = re.compile(r"word/(document|header\d*|footer\d*|footnotes|endnotes|comments)\.xml$")
PROP_CHANGES = ("rPrChange", "pPrChange", "sectPrChange", "tblPrChange", "trPrChange", "tcPrChange", "tblGridChange",
                "tblPrExChange", "numberingChange")


def q(t):
    return f"{{{W}}}{t}"


def ln(el):
    return etree.QName(el).localname if isinstance(el.tag, str) else ""


def mine(el, authors):
    return authors is None or el.get(q("author")) in authors


def unwrap(el):
    parent = el.getparent()
    idx = parent.index(el)
    for i, ch in enumerate(list(el)):
        parent.insert(idx + i, ch)
    parent.remove(el)


def drop(el):
    el.getparent().remove(el)


def del_to_text(el):
    for dt in el.iter(q("delText")):
        dt.tag = q("t")
    for di in el.iter(q("delInstrText")):
        di.tag = q("instrText")


def merge_with_next(p):
    """Paragraph mark removed: move this paragraph's content to the start of the next paragraph."""
    nxt = p.getnext()
    while nxt is not None and nxt.tag not in (q("p"),):
        if nxt.tag == q("tbl") or nxt.tag == q("sectPr"):
            nxt = None
            break
        nxt = nxt.getnext()
    content = [c for c in p if c.tag != q("pPr")]
    if nxt is None:
        # nothing to merge into: keep the paragraph if it still has content, drop it if empty
        if not any(c.tag != q("pPr") for c in p) or not "".join(p.itertext()).strip():
            if p.getparent() is not None and sum(1 for x in p.getparent() if x.tag == q("p")) > 1:
                p.getparent().remove(p)
        return
    npr = nxt.find(q("pPr"))
    pos = 0 if npr is None else nxt.index(npr) + 1
    for i, c in enumerate(content):
        nxt.insert(pos + i, c)
    # a section break carried by this paragraph's mark moves to the joined paragraph
    sp = p.find(f"{q('pPr')}/{q('sectPr')}")
    if sp is not None and (npr is None or npr.find(q("sectPr")) is None):
        if npr is None:
            npr = etree.SubElement(nxt, q("pPr"))
            nxt.insert(0, npr)
        npr.append(sp)
    p.getparent().remove(p)


def process(root, mode, authors=None):
    """mode: accept | reject. Returns number of changes resolved."""
    n = 0
    ins_tags, del_tags = ("ins", "moveTo"), ("del", "moveFrom")
    keep, remove = (ins_tags, del_tags) if mode == "accept" else (del_tags, ins_tags)
    # 1. paragraph marks
    to_merge = []
    for rpr in list(root.iter(q("rPr"))):
        if rpr.getparent() is None or rpr.getparent().tag != q("pPr"):
            continue
        for mk in list(rpr):
            name = ln(mk)
            if name in ins_tags + del_tags and mine(mk, authors):
                n += 1
                rpr.remove(mk)
                if name in remove:
                    to_merge.append(rpr.getparent().getparent())
    # 2. table rows
    for trpr in list(root.iter(q("trPr"))):
        for mk in list(trpr):
            name = ln(mk)
            if name in ("ins", "del") and mine(mk, authors):
                n += 1
                trpr.remove(mk)
                if name in remove:
                    tr = trpr.getparent()
                    if tr.getparent() is not None:
                        tr.getparent().remove(tr)
    # 3. run-level insertions / deletions
    for tag in ins_tags + del_tags:
        for el in list(root.iter(q(tag))):
            if el.getparent() is None or el.getparent().tag in (q("rPr"), q("trPr")) or not mine(el, authors):
                continue
            n += 1
            if tag in keep:
                if tag in del_tags:
                    del_to_text(el)
                unwrap(el)
            else:
                drop(el)
    for tag in ("moveFromRangeStart", "moveFromRangeEnd", "moveToRangeStart", "moveToRangeEnd"):
        for el in list(root.iter(q(tag))):
            if mine(el, authors) or el.get(q("author")) is None:
                drop(el)
    # 4. property changes
    for tag in PROP_CHANGES:
        for el in list(root.iter(q(tag))):
            if not mine(el, authors):
                continue
            n += 1
            holder = el.getparent()
            if mode == "accept":
                holder.remove(el)
            else:
                old = el[0] if len(el) else None
                # restore the old properties: replace holder's children (except other *Change) with old's
                for ch in list(holder):
                    if ch is not el and ln(ch) not in PROP_CHANGES and not (holder.tag == q("pPr") and ln(ch) in ("rPr", "sectPr")):
                        holder.remove(ch)
                if old is not None:
                    for i, ch in enumerate(list(old)):
                        holder.insert(i, ch)
                holder.remove(el)
    # 5. merges last (document order, from the end so chains join correctly)
    for p in reversed(to_merge):
        if p.getparent() is not None:
            merge_with_next(p)
    return n


def parts(z):
    return [n for n in z.namelist() if PART_RE.search(n)]


def rewrite(src, dst, fn):
    zin = zipfile.ZipFile(src)
    buf = io.BytesIO()
    total = 0
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zout:
        for it in zin.infolist():
            data = zin.read(it.filename)
            if PART_RE.search(it.filename):
                root = etree.fromstring(data, PARSER)
                c = fn(root)
                if c:
                    total += c
                    data = etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)
            zout.writestr(it, data)
    with open(dst, "wb") as f:
        f.write(buf.getvalue())
    return total


def text_of(el):
    out = []
    for t in el.iter(q("t"), q("delText"), q("tab"), q("br")):
        out.append(t.text or "" if ln(t) in ("t", "delText") else ("\t" if ln(t) == "tab" else "\n"))
    return "".join(out)


def list_changes(path):
    z = zipfile.ZipFile(path)
    rows = []
    for name in parts(z):
        root = etree.fromstring(z.read(name), PARSER)
        paras = list(root.iter(q("p")))
        pidx = {id(p): i + 1 for i, p in enumerate(paras)}

        def where(el):
            p = el
            while p is not None and p.tag != q("p"):
                p = p.getparent()
            return pidx.get(id(p), "-") if p is not None else "-"
        for el in root.iter():
            name_ = ln(el)
            parent = el.getparent()
            if name_ in ("ins", "del", "moveTo", "moveFrom"):
                if parent is not None and parent.tag == q("rPr"):
                    kind = "paragraph mark " + ("inserted" if name_ == "ins" else "deleted")
                    txt = ""
                elif parent is not None and parent.tag == q("trPr"):
                    kind = "table row " + ("inserted" if name_ == "ins" else "deleted")
                    txt = text_of(parent.getparent())
                else:
                    kind = {"ins": "insert", "del": "delete", "moveTo": "moved to", "moveFrom": "moved from"}[name_]
                    txt = text_of(el)
            elif name_ in PROP_CHANGES:
                kind = "format (" + name_.replace("Change", "") + ")"
                txt = text_of(parent.getparent()) if parent is not None and parent.getparent() is not None else ""
            else:
                continue
            rows.append((name.split("/")[-1], where(el), el.get(q("author"), ""), (el.get(q("date")) or "")[:16], kind, txt))
    return rows


def para_texts(root):
    out = []
    for p in root.iter(q("p")):
        out.append("".join((t.text or "") if ln(t) == "t" else "\t" for t in p.iter(q("t"), q("tab"))))
    return out


def check(path, original=None, author=None):
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from ooxml import word_checks
    problems = []
    z = zipfile.ZipFile(path)
    problems += word_checks(z)
    if original:
        zo = zipfile.ZipFile(original)
        for name in parts(z):
            if name not in zo.namelist() or "comments" in name:
                continue
            mod = etree.fromstring(z.read(name), PARSER)
            process(mod, "reject")
            orig = etree.fromstring(zo.read(name), PARSER)
            process(orig, "reject")  # the original may itself contain earlier redlines
            a, b = para_texts(orig), para_texts(mod)
            if a != b:
                for line in difflib.unified_diff(a, b, "original", "edited-with-changes-rejected", n=0, lineterm=""):
                    if line.startswith(("---", "+++", "@@")):
                        continue
                    problems.append(f"{name}: untracked edit: {line}")
        if author:
            before = {(r[2], r[4], r[5]) for r in list_changes(original)}
            for r in list_changes(path):
                if (r[2], r[4], r[5]) not in before and r[2] != author:
                    problems.append(f"{r[0]} ¶{r[1]}: new change by {r[2]!r}, expected {author!r}: {r[4]} {r[5][:60]!r}")
    return problems


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("list")
    s.add_argument("docx")
    for name in ("accept", "reject"):
        s = sub.add_parser(name)
        s.add_argument("docx")
        s.add_argument("out")
        s.add_argument("--author", action="append", help="only this author's changes (repeatable)")
    s = sub.add_parser("check")
    s.add_argument("docx")
    s.add_argument("--original", help="the document before redlining")
    s.add_argument("--author", help="the name the new changes must carry")
    a = ap.parse_args()
    if a.cmd == "list":
        rows = list_changes(a.docx)
        if not rows:
            print("no tracked changes")
        for part, p, author, date, kind, txt in rows:
            t = txt.replace("\n", " ")
            print(f"{part} ¶{p}  {author} {date}  {kind}: {t[:80]!r}" if t else f"{part} ¶{p}  {author} {date}  {kind}")
        if rows:
            print(f"{len(rows)} changes")
    elif a.cmd in ("accept", "reject"):
        authors = set(a.author) if a.author else None
        n = rewrite(a.docx, a.out, lambda r: process(r, a.cmd, authors))
        print(f"{a.cmd}ed {n} changes -> {a.out}")
    else:
        probs = check(a.docx, a.original, a.author)
        print("\n".join(probs) if probs else "OK: " + ("every edit is tracked" if a.original else "tracked-change markup is valid"))
        sys.exit(1 if probs else 0)


if __name__ == "__main__":
    main()
