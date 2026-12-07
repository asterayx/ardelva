"""Read a .docx / .dotx as Markdown-like text: headings, list labels, tables, pictures, comments,
footnotes, tracked changes and section breaks - the quick way to see what a document says and how it
is structured before editing it.

    python scripts/docx_text.py report.docx                 # markup view: {+inserted+} {-deleted-}
    python scripts/docx_text.py report.docx --final         # tracked changes accepted
    python scripts/docx_text.py report.docx --original      # tracked changes rejected
    python scripts/docx_text.py report.docx --styles        # prefix each paragraph with its style: [Heading 1]
    python scripts/docx_text.py report.docx --headers       # also headers / footers per section
    python scripts/docx_text.py report.docx -o report.md

Paragraph numbers (¶12) match the order of w:p elements in word/document.xml (body only, table
cells included), which helps locate text when editing the XML.

Part of the Ardelva docx skill (Apache-2.0, see LICENSE.txt / NOTICE.txt).
"""

from __future__ import annotations

import argparse
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from docxmodel import NS, Docx, iter_blocks, local, parse_ppr, sect_info, w, wa  # noqa: E402


class Text:
    def __init__(self, d: Docx, mode="markup", styles=False):
        self.d, self.mode, self.styles = d, mode, styles
        self.comment_refs, self.fn_refs = [], []
        self.pno = 0
        self.changes = 0

    def inline(self, parent, part=None):
        out = []
        fld = []
        for el in parent:
            t = local(el)
            if t == "r":
                fc = el.find(w("fldChar"))
                if fc is not None:
                    typ = fc.get(w("fldCharType"))
                    if typ == "begin":
                        fld.append(["instr", ""])
                    elif typ == "separate" and fld:
                        fld[-1][0] = "result"
                        if fld[-1][1].strip().upper().startswith("TOC"):
                            out.append("[TOC field] ")
                    elif typ == "end" and fld:
                        fld.pop()
                    continue
                if fld and fld[-1][0] == "instr":
                    it = el.find(w("instrText"))
                    if it is not None:
                        fld[-1][1] += it.text or ""
                    continue
                out.append(self.run(el, part))
            elif t == "hyperlink":
                inner = self.inline(el, part)
                rid = el.get(f"{{{NS['r']}}}id")
                href = ""
                if rid:
                    rels = self.d.pkg.rels(part) if part else self.d.rels
                    href = rels.get(rid, ("", "", ""))[1]
                anchor = el.get(w("anchor"))
                out.append(f"[{inner}]({href or '#' + (anchor or '')})")
            elif t in ("ins", "moveTo"):
                inner = self.inline(el, part)
                if self.mode == "original":
                    continue
                if self.mode == "markup" and inner:
                    self.changes += 1
                    out.append(f"{{+{inner}+}}")
                else:
                    out.append(inner)
            elif t in ("del", "moveFrom"):
                inner = self.inline(el, part)
                if self.mode == "final":
                    continue
                if self.mode == "markup" and inner:
                    self.changes += 1
                    out.append(f"{{-{inner}-}}")
                else:
                    out.append(inner)
            elif t in ("smartTag", "customXml", "fldSimple", "bdo", "dir"):
                out.append(self.inline(el, part))
            elif t == "sdt":
                c = el.find(w("sdtContent"))
                if c is not None:
                    out.append(self.inline(c, part))
            elif t in ("oMath", "oMathPara"):
                out.append("$" + "".join(x.text or "" for x in el.iter(f"{{{NS['m']}}}t")) + "$")
            elif t == "AlternateContent":
                ch = el.find(f"{{{NS['mc']}}}Choice")
                if ch is None:
                    ch = el.find(f"{{{NS['mc']}}}Fallback")
                if ch is not None:
                    out.append(self.inline(ch, part))
        return "".join(out)

    def run(self, r, part=None):
        out = []
        rpr = r.find(w("rPr"))
        if rpr is not None and rpr.find(w("vanish")) is not None:
            return ""
        for ch in r:
            t = local(ch)
            if t == "t" or (t == "delText"):
                out.append(ch.text or "")
            elif t == "tab":
                out.append("\t")
            elif t in ("br", "cr"):
                out.append("\n[page break]\n" if ch.get(w("type")) == "page" else "\n")
            elif t in ("drawing", "pict", "object", "AlternateContent"):
                out.append(self.drawing(ch, part))
            elif t in ("footnoteReference", "endnoteReference"):
                self.fn_refs.append(ch.get(w("id")))
                out.append(f"[^{len(self.fn_refs)}]")
            elif t == "commentReference":
                self.comment_refs.append(ch.get(w("id")))
                out.append(f"[C{len(self.comment_refs)}]")
            elif t == "noBreakHyphen":
                out.append("-")
            elif t == "sym":
                out.append("□")
        return "".join(out)

    def drawing(self, el, part=None):
        doc_pr = el.find(f".//{{{NS['wp']}}}docPr")
        descr = (doc_pr.get("descr") or doc_pr.get("title") or doc_pr.get("name") or "") if doc_pr is not None else ""
        txbx = el.find(f".//{{{NS['w']}}}txbxContent")
        if txbx is not None:
            inner = " / ".join(x for x in (self.para_text(p, part) for p in txbx.iter(w("p"))) if x)
            return f"[text box: {inner}]"
        if el.find(f".//{{{NS['c']}}}chart") is not None:
            return f"[chart: {descr}]"
        if el.find(f".//{{{NS['a']}}}blip") is not None or el.find(f".//{{{NS['v']}}}imagedata") is not None:
            ext = el.find(f".//{{{NS['wp']}}}extent")
            size = ""
            if ext is not None:
                size = f" {int(ext.get('cx', 0)) / 360000:.1f}x{int(ext.get('cy', 0)) / 360000:.1f}cm"
            return f"![{descr}]({'no alt text' if not descr else 'picture'}{size})"
        return f"[shape: {descr}]" if descr else ""

    def para_text(self, p, part=None):
        return self.inline(p, part).strip()

    def para(self, p, part=None, in_table=False):
        self.pno += 1
        ppr = parse_ppr(p.find(w("pPr")))
        sid = ppr.get("pstyle")
        sty = self.d.styles
        spp, _ = sty.para(sid)
        text = self.inline(p, part)
        if self.mode == "markup":
            rpr = p.find(f"{w('pPr')}/{w('rPr')}")
            if rpr is not None and rpr.find(w("ins")) is not None:
                text += "{+¶+}"
                self.changes += 1
            if rpr is not None and rpr.find(w("del")) is not None:
                text += "{-¶-}"
                self.changes += 1
        if self.mode == "final":
            rpr = p.find(f"{w('pPr')}/{w('rPr')}")
            if rpr is not None and rpr.find(w("del")) is not None and not text.strip():
                return None
        nid = ppr.get("numId", spp.get("numId"))
        ilvl = ppr.get("ilvl", spp.get("ilvl", 0))
        label = ""
        if nid and nid != "0":
            lab, lvl = self.d.numbering.label(nid, ilvl)
            if lvl is not None:
                label = "  " * ilvl + (lab or "-") + " "
        outline = ppr.get("outline", spp.get("outline"))
        name = sty.name(sid) if sid else "Normal"
        prefix = ""
        m = re.match(r"(?i)heading\s*(\d)", name or "")
        if outline is not None and outline < 9:
            prefix = "#" * (outline + 1) + " "
        elif m:
            prefix = "#" * int(m.group(1)) + " "
        elif (name or "").lower() == "title":
            prefix = "# "
        if in_table:
            return text.strip()
        tag = f"[{name}] " if self.styles else ""
        if not text.strip() and not label:
            return ""
        return f"{tag}{prefix}{label}{text.rstrip()}"

    def table(self, tbl, part=None):
        rows = []
        for tr in tbl.findall(w("tr")):
            cells = []
            for tc in tr.findall(w("tc")):
                tcp = tc.find(w("tcPr"))
                span = int(wa(tcp.find(w("gridSpan")), "val", "1")) if tcp is not None and tcp.find(w("gridSpan")) is not None else 1
                vm = tcp.find(w("vMerge")) if tcp is not None else None
                if vm is not None and wa(vm, "val") in (None, "continue"):
                    txt = "^"
                else:
                    parts = []
                    for b in iter_blocks(tc):
                        if b.tag == w("p"):
                            parts.append(self.para(b, part, in_table=True) or "")
                        elif b.tag == w("tbl"):
                            parts.append("[nested table: " + " / ".join(" | ".join(r) for r in self._rows(b, part)) + "]")
                    txt = "<br>".join(x for x in parts if x)
                cells.append(txt.replace("|", "\\|").replace("\n", "<br>"))
                cells += ["<"] * (span - 1)
            rows.append(cells)
        if not rows:
            return ""
        n = max(len(r) for r in rows)
        rows = [r + [""] * (n - len(r)) for r in rows]
        out = ["| " + " | ".join(rows[0]) + " |", "|" + "---|" * n]
        out += ["| " + " | ".join(r) + " |" for r in rows[1:]]
        return "\n".join(out)

    def _rows(self, tbl, part):
        return [[" ".join(self.para(p, part, True) or "" for p in tc.iter(w("p"))) for tc in tr.findall(w("tc"))] for tr in tbl.findall(w("tr"))]

    def block(self, b, part=None):
        if b.tag == w("p"):
            return self.para(b, part)
        if b.tag == w("tbl"):
            return self.table(b, part)
        return None


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("docx")
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--final", action="store_true", help="tracked changes accepted")
    g.add_argument("--original", action="store_true", help="tracked changes rejected")
    ap.add_argument("--styles", action="store_true", help="show each paragraph's style name")
    ap.add_argument("--headers", action="store_true", help="also print headers and footers")
    ap.add_argument("-o", "--out")
    a = ap.parse_args()
    if a.docx.lower().endswith(".doc"):
        sys.exit("legacy .doc can't be read here: ask the user to open it in Word / WPS and save it as .docx")
    d = Docx(a.docx)
    t = Text(d, "final" if a.final else "original" if a.original else "markup", a.styles)
    out = []
    sections = d.sections()
    for i, (sp, blocks) in enumerate(sections):
        info = sect_info(sp)
        if len(sections) > 1 or a.headers:
            orient = "landscape" if info["w"] > info["h"] else "portrait"
            out.append(f"<!-- section {i + 1}: {info['w'] / 72 * 2.54:.1f}x{info['h'] / 72 * 2.54:.1f}cm {orient}"
                       f"{', ' + str(info['cols']) + ' columns' if info['cols'] > 1 else ''} -->")
        if a.headers:
            for (kind, typ), rid in sorted(info["refs"].items()):
                root, target = d.part_xml(rid)
                if root is not None:
                    txt = " / ".join(x for x in (t.para_text(p, target) for p in root.iter(w("p"))) if x)
                    out.append(f"<!-- {kind} ({typ}): {txt} -->")
        for b in blocks:
            s = t.block(b)
            if s:
                out.append(s)
    if t.fn_refs:
        out.append("\n---\nFootnotes:")
        for n, fid in enumerate(t.fn_refs, 1):
            fe = d.footnotes.get(fid)
            txt = " ".join(t.para_text(p, d.footnote_part) for p in fe.findall(w("p"))) if fe is not None else ""
            out.append(f"[^{n}]: {txt.strip()}")
    if t.comment_refs:
        out.append("\n---\nComments:")
        for n, cid in enumerate(t.comment_refs, 1):
            c = d.comments.get(cid, {})
            out.append(f"[C{n}] {c.get('author', '')}: {c.get('text', '')}")
    if t.changes:
        out.append(f"\n<!-- {t.changes} tracked changes shown as {{+inserted+}} / {{-deleted-}}; --final or --original to hide -->")
    text = "\n\n".join(x for x in out if x is not None)
    if a.out:
        with open(a.out, "w", encoding="utf-8") as f:
            f.write(text + "\n")
        print(f"{a.out}: {len(text)} chars")
    else:
        print(text)


if __name__ == "__main__":
    main()
