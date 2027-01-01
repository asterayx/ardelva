"""SEC bulk XBRL. Keep discrete filing contexts, never sum comparative filings."""

import json
import zipfile
from pathlib import Path

from install import digest

CIKS = {
    1045810: "NVDA",
    2488: "AMD",
    1730168: "AVGO",
    1835632: "MRVL",
    1058057: "MRVL",
    1596532: "ANET",
    858877: "CSCO",
    1571996: "DELL",
    1375365: "SMCI",
    789019: "MSFT",
    1341439: "ORCL",
}


def extract(path: Path):
    """Stream large SEC archives. Only retain selected numerical records and dimension metadata."""
    with zipfile.ZipFile(path) as z:

        def rows(name, allowed=None):
            filename = next(f for f in z.namelist() if Path(f).stem.lower() == name)
            with z.open(filename) as raw:
                keys = raw.readline().decode("utf-8-sig").lower().strip().split("\t")
                for line in raw:
                    if allowed is None or line.split(b"\t", 1)[0] in allowed:
                        yield dict(zip(keys, line.decode("utf-8").rstrip("\r\n").split("\t")))

        subs = {
            r["adsh"]: r
            for r in rows("sub")
            if int(r["cik"]) in CIKS
            and r["form"] in ("10-Q", "10-K", "10-Q/A", "10-K/A")
            and int(r["fy"] or 0) >= 2021
        }
        ids = {s.encode() for s in subs}
        notes = "_notes" in path.name
        statements = {}
        if not notes and ids:
            for r in rows("pre", ids):
                if r["stmt"] in ("IS", "BS", "CF"):
                    statements.setdefault((r["adsh"], r["tag"], r["version"]), set()).add(r["stmt"])
        facts = []
        if ids:
            for r in rows("num", ids):
                r.pop("footnote", None)
                r["stmt"] = sorted(statements.get((r["adsh"], r["tag"], r["version"]), []))
                facts.append(r)
        dims = {}
        if notes and facts:
            keys = {r["dimh"].encode() for r in facts}
            dims = {r["dimhash"]: r["segments"] for r in rows("dim", keys)}
            if keys - {x.encode() for x in dims}:
                raise ValueError("unresolved dimension hash")
        return {
            "file": path.name,
            "sha256": digest(path),
            "bytes": path.stat().st_size,
            "sub": subs,
            "facts": facts,
            "dims": dims,
        }


def build(pkg, folder, through_fy):
    import re
    from decimal import Decimal

    notes = pkg.id == "T03"
    index = folder / ("notes.html" if notes else "financial.html")
    names = sorted(set(re.findall(r"/(20\d\d(?:q[1-4]|_\d\d)(?:_notes)?\.zip)", index.read_text())))
    paths = [
        folder / (name[:-4] + ".json")
        for name in names
        if int(name[:4]) >= 2021 and ("_notes" in name) == notes
    ]
    if not paths:
        raise ValueError("SEC archive index empty")
    # DERA sometimes normalizes period ends to month end and assigns a different
    # FY from the issuer. Match by accession, never by calendar year or ticker.
    company_files = {
        cik: folder.parent / "companyfacts" / (ticker + ".json")
        for cik, ticker in CIKS.items()
        if cik != 1058057
    }
    periods = {}
    for cik, path in company_files.items():
        company = json.loads(path.read_text())
        if company["cik"] != cik:
            raise ValueError("CIK mismatch")
        for tags in company["facts"].values():
            for detail in tags.values():
                for items in detail["units"].values():
                    for f in items:
                        if f.get("form") in ("10-K", "10-Q", "10-K/A", "10-Q/A") and f.get("fy"):
                            period = (int(f["fy"]), f["fp"])
                            if periods.setdefault(f["accn"], period) != period:
                                raise ValueError("conflicting issuer periods " + f["accn"])
    archives = []
    accessions = set()
    statements = {"IS": "Income Statements", "BS": "Balance Sheets", "CF": "Cash Flow Statements"}
    fields = "ticker cik fiscalYear:i period fiscalEnd:d filed:d form accession link tag taxonomy asOf:d quarters:i unit value:4 raw segments coRegistrant statement amended priorReport decimals context deraFY:i deraPeriod periodSource"

    def records():
        for path in paths:
            doc = json.loads(path.read_text())
            if doc["file"] != path.with_suffix(".zip").name:
                raise ValueError("SEC source mismatch")
            archives.append(f"{doc['file']} · {doc['bytes']} · SHA-256 {doc['sha256']}")
            for fact in doc["facts"]:
                sub = doc["sub"][fact["adsh"]]
                fy, fp = periods.get(sub["adsh"], (int(sub["fy"]), sub["fp"]))
                if not 2021 <= fy <= through_fy:
                    continue
                cik = int(sub["cik"])
                adsh = sub["adsh"]
                accessions.add(adsh)
                link = (
                    f"https://www.sec.gov/Archives/edgar/data/{cik}/{adsh.replace('-', '')}/{adsh}-index.html"
                )
                segments = doc["dims"][fact["dimh"]] if notes else fact.get("segments")
                yield [
                    CIKS[cik],
                    str(cik).zfill(10),
                    fy,
                    fp,
                    sub["period"],
                    sub["filed"],
                    sub["form"],
                    adsh,
                    link,
                    fact["tag"],
                    fact["version"],
                    fact["ddate"],
                    fact["qtrs"],
                    fact["uom"],
                    fact["value"],
                    fact["value"],
                    segments,
                    fact.get("coreg"),
                    ",".join(fact["stmt"]),
                    "yes" if sub["form"].endswith("/A") else "no",
                    sub["prevrpt"],
                    fact.get("dcml"),
                    fact.get("iprx"),
                    sub["fy"],
                    sub["fp"],
                    "Companyfacts" if adsh in periods else "DERA",
                ]

    table = "Financial Notes" if notes else "Financial Facts"
    pkg.table(table, fields, records(), indexes=[["ticker", "fiscalYear", "tag"], ["tag"], ["accession"]])
    folder_files = paths + [index, *company_files.values()]
    if notes:
        views = {"Business Segments": dict(column="segments", op="contains", value="Segment")}
    else:
        companies = []

        def extra():
            for cik, ticker in CIKS.items():
                if cik == 1058057:
                    continue
                path = company_files[cik]
                doc = json.loads(path.read_text(), parse_float=Decimal)
                if doc["cik"] != cik:
                    raise ValueError("CIK mismatch")
                name = doc["entityName"]
                url = f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik:010d}.json"
                companies.append([ticker, name, str(cik).zfill(10), url])
                pkg.note(
                    "Company Profiles/" + ticker + ".md",
                    f"# {name} · {ticker}\n\n[SEC EDGAR · CIK {cik:010d}]({url})",
                )
                for taxonomy, tags in doc["facts"].items():
                    for tag, detail in tags.items():
                        for unit, items in detail["units"].items():
                            for f in items:
                                if (
                                    f.get("form") not in ("10-K", "10-Q", "10-K/A", "10-Q/A")
                                    or not 2021 <= int(f.get("fy") or 0) <= through_fy
                                ):
                                    continue
                                adsh = f["accn"]
                                if adsh in accessions:
                                    continue
                                link = f"https://www.sec.gov/Archives/edgar/data/{cik}/{adsh.replace('-', '')}/{adsh}-index.html"
                                raw = f["val"]
                                val = Decimal(raw)
                                exact = (
                                    val
                                    if val * 10000 == int(val * 10000) and abs(val * 10000) < 2**63
                                    else None
                                )
                                yield [
                                    ticker,
                                    str(cik).zfill(10),
                                    f["fy"],
                                    f["fp"],
                                    f["filed"],
                                    f["form"],
                                    adsh,
                                    link,
                                    tag,
                                    taxonomy,
                                    f.get("start"),
                                    f["end"],
                                    unit,
                                    exact,
                                    raw,
                                ]

        supplemental = list(extra())
        if supplemental:
            pkg.table(
                "Additional EDGAR Facts",
                "ticker cik fiscalYear:i period filed:d form accession link tag taxonomy start:d asOf:d unit value:4 raw",
                supplemental,
            )
        pkg.table("Companies", "ticker name cik source", companies, unique=["ticker"])
        views = {name: dict(column="statement", op="contains", value=key) for key, name in statements.items()}
        views["R&D Expenditure"] = dict(column="tag", op="eq", value="ResearchAndDevelopmentExpense")
        views["Capital Expenditure"] = dict(
            column="tag", op="eq", value="PaymentsToAcquirePropertyPlantAndEquipment"
        )
    for title, condition in views.items():
        pkg.note(title + ".md", pkg.view(table, dict(filters=[condition]), title))
    pkg.note("Source Index.md", "\n\n".join(archives))
    pkg.note(
        "Financial Data Dictionary.md",
        "SEC DERA sub + num + "
        + ("dim" if notes else "pre")
        + ". Fiscal year and period use SEC Companyfacts for the same accession where available, otherwise DERA. See periodSource, deraFY and deraPeriod. DERA fiscalEnd and asOf may be normalized to month end. Companyfacts: https://data.sec.gov/api/xbrl/companyfacts/CIK##########.json . asOf and quarters identify fact context, including prior periods. unit is XBRL uom. /A denotes an amendment, priorReport is SEC prevrpt, neither proves a restatement. Retain all accessions and compare like contexts. A missing amount is not zero. See raw for source precision. Additional EDGAR Facts, if present, contain companyfacts accessions outside the selected statement archives. No textual notes.",
    )
    pkg.note(
        "Financial Metrics Definitions.md",
        "Statement membership comes from SEC presentation tags. R&D and capex views filter standard US GAAP tags only. Segment view matches dimension labels containing Segment, check issuer-specific axes before use. Never sum duplicate contexts or add notes to primary statements. Select issuer, form, filing date, period end, duration, taxonomy, unit and dimensions before comparison.",
    )
    return folder_files
