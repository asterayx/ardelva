"""Unpack a .docx (or .dotx / .xlsx / .pptx) to a folder for XML editing, and pack it back.

    python scripts/ooxml.py unpack report.docx unpacked/            # safe extract (no symlinks / path escapes)
    python scripts/merge_runs.py unpacked/                          # optional: join split runs so text is findable
    # edit unpacked/word/document.xml in place - don't pretty-print it
    python scripts/ooxml.py pack unpacked/ output/report.docx       # checks every XML part parses first
    python scripts/ooxml.py check output/report.docx                # XML well-formed, rels targets exist, content types

`pack` writes [Content_Types].xml first, adds no folder entries (Word has refused files that have
them when opened through cloud co-editing) and refuses to write if any .xml / .rels part is not
well-formed, naming the part and line.

Part of the Ardelva docx skill (Apache-2.0, see LICENSE.txt / NOTICE.txt).
"""

from __future__ import annotations

import argparse
import os
import posixpath
import sys
import zipfile
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "office"))
from helpers import rezip, safe_extract  # noqa: E402
from lxml import etree  # noqa: E402

PARSER = etree.XMLParser(resolve_entities=False, no_network=True, huge_tree=True)


def unpack(src, dest):
    dest = Path(dest)
    dest.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(src) as z:
        safe_extract(z, dest)
    n = sum(1 for p in dest.rglob("*") if p.is_file())
    print(f"unpacked {n} parts to {dest}/")
    main = dest / "word" / "document.xml"
    if main.exists():
        print(f"main part: {main}")


def xml_errors(files):
    errs = []
    for name, data in files:
        if name.endswith((".xml", ".rels")):
            try:
                etree.fromstring(data, PARSER)
            except etree.XMLSyntaxError as e:
                errs.append(f"{name}: {e}")
    return errs


def pack(src, out):
    src = Path(src)
    files = [(str(p.relative_to(src)).replace(os.sep, "/"), p.read_bytes()) for p in src.rglob("*") if p.is_file()]
    errs = xml_errors(files)
    if errs:
        sys.exit("not packed - XML errors:\n  " + "\n  ".join(errs))
    out = Path(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    rezip(src, out)
    print(f"packed {len(files)} parts -> {out}")
    problems = check(out, quiet=True)
    for p in problems:
        print("warning:", p)


def check(path, quiet=False):
    problems = []
    with zipfile.ZipFile(path) as z:
        names = [i.filename for i in z.infolist()]
        nameset = set(names)
        if any(n.endswith("/") for n in names):
            problems.append("ZIP has folder entries (remove with: zip -d file.docx '*/')")
        problems += xml_errors((n, z.read(n)) for n in names)
        try:
            ct = etree.fromstring(z.read("[Content_Types].xml"), PARSER)
        except KeyError:
            problems.append("missing [Content_Types].xml")
            ct = None
        if ct is not None:
            ns = "{http://schemas.openxmlformats.org/package/2006/content-types}"
            defaults = {d.get("Extension", "").lower() for d in ct.findall(f"{ns}Default")}
            overrides = {o.get("PartName", "").lstrip("/") for o in ct.findall(f"{ns}Override")}
            for n in names:
                if n.endswith("/") or n == "[Content_Types].xml":
                    continue
                if n not in overrides and n.rsplit(".", 1)[-1].lower() not in defaults:
                    problems.append(f"{n}: no content type (add a Default for .{n.rsplit('.', 1)[-1]} or an Override)")
            for o in overrides:
                if o not in nameset:
                    problems.append(f"[Content_Types].xml overrides missing part /{o}")
        for n in names:
            if not n.endswith(".rels"):
                continue
            try:
                rels = etree.fromstring(z.read(n), PARSER)
            except etree.XMLSyntaxError:
                continue
            base = posixpath.dirname(posixpath.dirname(n))
            for r in rels:
                if r.get("TargetMode") == "External":
                    continue
                t = r.get("Target", "")
                full = t.lstrip("/") if t.startswith("/") else posixpath.normpath(posixpath.join(base, t))
                if full not in nameset:
                    problems.append(f"{n}: {r.get('Id')} -> {t} does not exist")
        if "word/document.xml" in nameset:
            problems += word_checks(z)
    if not quiet:
        print("\n".join(problems) if problems else f"{path}: OK")
    return problems


def word_checks(z):
    W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
    out = []
    try:
        doc = etree.fromstring(z.read("word/document.xml"), PARSER)
    except etree.XMLSyntaxError:
        return out
    ids = {}
    for tag in ("ins", "del", "moveFrom", "moveTo"):
        for el in doc.iter(W + tag):
            i = el.get(W + "id")
            if i is None:
                out.append(f"document.xml: <w:{tag}> without w:id")
            elif i in ids:
                out.append(f"document.xml: tracked-change id {i} used twice")
            ids[i] = tag
            if el.get(W + "author") is None:
                out.append(f"document.xml: <w:{tag} w:id={i}> without w:author")
    for d in doc.iter(W + "del"):
        if d.getparent().tag == W + "rPr":
            continue
        if any(True for _ in d.iter(W + "t")):
            out.append(f"document.xml: <w:del w:id={d.get(W + 'id')}> contains <w:t> - deleted text must be <w:delText>")
    for i in doc.iter(W + "ins"):
        if any(True for _ in i.iter(W + "delText")):
            out.append(f"document.xml: <w:ins w:id={i.get(W + 'id')}> contains <w:delText>")
    for rpr in doc.iter(W + "rPr"):
        kids = [etree.QName(k).localname for k in rpr]
        for mark in ("ins", "del"):
            if mark in kids and kids.index(mark) != 0 and rpr.getparent().tag == W + "pPr":
                out.append(f"document.xml: paragraph-mark <w:{mark}/> must be the first child of <w:rPr>")
    body = doc.find(W + "body")
    if body is not None and len(body) and body[-1].tag != W + "sectPr":
        out.append("document.xml: <w:sectPr> must be the last child of <w:body>")
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    u = sub.add_parser("unpack")
    u.add_argument("file")
    u.add_argument("dir")
    p = sub.add_parser("pack")
    p.add_argument("dir")
    p.add_argument("out")
    c = sub.add_parser("check")
    c.add_argument("file")
    a = ap.parse_args()
    if a.cmd == "unpack":
        unpack(a.file, a.dir)
    elif a.cmd == "pack":
        pack(a.dir, a.out)
    else:
        sys.exit(1 if check(a.file) else 0)


if __name__ == "__main__":
    main()
