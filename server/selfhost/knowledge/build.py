"""Normalize into isolated candidates. Only separately audited digests may be installed."""

import argparse
import csv
import json
import resource
import tempfile
import time
from datetime import UTC, datetime
from pathlib import Path
from zipfile import ZipFile

from acquire import CATALOG, HERE, SOURCES, EXTERNAL, acquire
from install import digest, encode, sha


class Package:
    def __init__(self, id, folder):
        self.id = id
        self.folder = folder
        self.source = SOURCES[id]
        self.tables = []
        self.excluded = []
        c = next(c for c in CATALOG["categories"] if c["id"] == self.source["category"])
        self.prompts = c["prompts"]
        self.prefix = f"{c['id']}. {c['name']}/{id}/"

    def note(self, path, body):
        if any(p in ("", ".", "..") for p in path.split("/")) or "\\" in path or len(path) > 180:
            raise ValueError("invalid path " + path)
        text = body.replace("\r\n", "\n").replace("\r", "\n").strip() + "\n"
        if not text.strip() or len(text.encode("utf-16-le")) > 490000 or "\x00" in text:
            raise ValueError("invalid document " + path)
        target = self.folder / path
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("x", encoding="utf-8", newline="") as f:
            f.write(text)

    def view(self, table, query, title):
        spec = dict(
            version=1,
            source=dict(kind="table", tableId=self.prefix + table),
            query=dict(kind="rows", **query),
            presentation=dict(kind="table"),
        )
        return "# " + title + "\n\n```view\n" + encode(spec) + "\n```"

    def table(self, name, fields, rows, **opts):
        file = name + ".csv"
        columns = []
        for token in fields.split():
            key, _, kind = token.partition(":")
            field = dict(
                id=key,
                name=key,
                nullable=True,
                type={"i": "integer", "d": "date", "": "string"}.get(kind, "decimal"),
            )
            if kind.isdigit():
                field["scale"] = int(kind)
            columns.append(field)
        n = 0
        with (self.folder / file).open("x", newline="") as f:
            out = csv.writer(f)
            out.writerow([x["name"] for x in columns])
            for row in rows:
                if len(row) != len(columns) or any(len(str(x)) > 4096 for x in row):
                    raise ValueError(f"{name} invalid record {n + 1}")
                out.writerow(row)
                n += 1
        if not n:
            raise ValueError("empty " + name)
        schema = dict(
            columns=columns, count=n, license=self.source["license"], source=self.source["source_url"], **opts
        )
        self.tables.append(dict(name=name, file=file, schema=schema))

    def retail(self, path):
        if digest(path) != "572e36277c2390fbfde10664750731e0a86f55e33470d91919085f0408e67bfb":
            raise ValueError("new UCI version requires verification")
        file = "online_retail_II.xlsx"
        ZipFile(path).extract(file, self.folder)
        schema = json.loads((HERE.parent / "analytics/retail.json").read_text())
        schema["columns"][8]["name"] = "Transaction Amount"
        self.tables.append(dict(name="Transactions", file=file, schema=schema))
        self.note(
            "Dataset Description.md",
            schema["source"]
            + "\n\nBoth worksheets, December 2009 to December 2011. All 1,067,371 records in source order including duplicates, missing IDs, cancellations and returns. No cost data.",
        )
        self.note(
            "Data Dictionary.md",
            "\n".join(f"- {f['name']} ({f['type']})" for f in schema["columns"])
            + "\n\nTransaction Amount (revenue) = Quantity × Price, GBP, 4 decimal places. Not profit. Excel timestamps are local, raw serials and price strings are retained. Invoice prefix C indicates cancellation.",
        )

    def finish(self, inputs, revision, license_text, approvals, basis=None):
        hashes = {p.name: digest(p) for p in inputs}
        retrieved = datetime.fromtimestamp(max(p.stat().st_mtime for p in inputs), UTC).isoformat()
        h = sha(encode(hashes))
        src = self.source
        citation = src["name"] + " · " + src["source_url"] + " · " + src["license"]
        if self.id == "T01":
            citation = self.tables[0]["schema"]["source"] + " · " + self.tables[0]["schema"]["license"]
        self.note(
            "SOURCES.md",
            f"{citation}\n\nRevision {revision or h}\n\nRetrieved {retrieved}\n\nSHA-256\n\n"
            + "\n".join(f"- {k} {v}" for k, v in hashes.items()),
        )
        self.note("LICENSE", license_text)
        self.note(
            "ATTRIBUTION.md",
            citation
            + "\n\nArdelva Knowledge — selection, format conversion, internal links and analytical fields. Original authors retain attribution. No endorsement. See LICENSE and source documents.",
        )
        self.note("Analysis Examples.md", "\n".join("- " + p for p in self.prompts))
        self.note(
            "README.md",
            "# "
            + src["name"]
            + "\n\n"
            + citation
            + (
                "\n\n[图文版目录 / Illustrated edition](Guide.md) · [PDF](handbook.pdf)"
                if self.id == "M05"
                else "\n\n[图文版目录 / Illustrated edition](Guide.md)"
                if self.id == "M11"
                else ""
            )
            + "\n\nSee SOURCES, LICENSE, ATTRIBUTION and Analysis Examples.\n\n"
            + "\n".join(f"- {t['name']} · {t['schema']['count']} rows" for t in self.tables),
        )
        if self.id not in EXTERNAL:
            from offline import render
            render(self.folder, self.id, self.tables)
        files = {str(p.relative_to(self.folder)): digest(p) for p in self.folder.rglob("*") if p.is_file()}
        meta = dict(
            src,
            source_revision=revision or h,
            retrieved_at=retrieved,
            content_hash=h,
            files=files,
            tables=self.tables,
            redistribution_status="reviewed" if self.id not in EXTERNAL else "quarantined",
            excluded=self.excluded,
        )
        if self.id not in EXTERNAL:
            meta["offline_reading"] = 1
        if self.id.startswith("P"):
            meta.update(
                package_bytes=sum((self.folder / k).stat().st_size for k in files),
                dependencies=["analytical-tables", "company-skills", "python-3.11"],
                skills=[n for n in files if n.endswith("/SKILL.md")],
            )
        if basis and self.id in EXTERNAL:
            meta["internal_basis"] = basis
        # Status is part of the pinned manifest. No new inputs inherit a review.
        if meta["redistribution_status"] == "reviewed" and sha(encode(meta) + "\n") not in approvals.get(
            self.id, []
        ):
            print(
                self.id, "proposed reviewed digest (requires independent approval)", sha(encode(meta) + "\n")
            )
            meta["redistribution_status"] = "pending-verification"
        (self.folder / "manifest.yaml").write_text(encode(meta) + "\n")
        print(
            self.id,
            "raw",
            sum(p.stat().st_size for p in inputs),
            "package",
            sum((self.folder / k).stat().st_size for k in files),
            "docs",
            sum(k.endswith(".md") for k in files),
            "tables",
            {t["name"]: t["schema"]["count"] for t in self.tables},
            "excluded",
            len(self.excluded),
            "digest",
            digest(self.folder / "manifest.yaml"),
        )


def build(id, raw, out, approvals, through_fy, basis=None):
    start = time.monotonic()
    out.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(dir=out) as folder:
        pkg = Package(id, Path(folder))
        archive = raw / (id + ".zip")
        inputs = [archive]
        revision = None
        license_text = (
            "Creative Commons Attribution 4.0 International https://creativecommons.org/licenses/by/4.0/"
        )
        if id.startswith("P"):
            from personal import assemble

            inputs, revision, license_text = assemble(pkg, raw / id)
        elif id == "T01":
            pkg.retail(archive)
        elif id == "T04":
            import wdi

            wdi.build(pkg, archive)
        elif id in ("T02", "T03"):
            import sec

            inputs = sec.build(pkg, raw / id, through_fy)
            license_text = "SEC EDGAR public numerical facts. https://www.sec.gov/about/webmaster-frequently-asked-questions#reuse"
        else:
            import documents

            inputs, revision, license_text = documents.build(pkg, raw)
        pkg.finish(inputs, revision, license_text, approvals, basis)
        target = out / (id + "-" + digest(pkg.folder / "manifest.yaml")[:16])
        if not target.exists():
            pkg.folder.rename(target)
    print(
        "seconds",
        round(time.monotonic() - start, 2),
        "peak RSS KiB (process)",
        resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
        flush=True,
    )
    return target


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["fetch", "build"])
    parser.add_argument("raw", type=Path)
    parser.add_argument("--out", type=Path, default=Path("candidates"))
    parser.add_argument(
        "--only", nargs="+", choices=SOURCES, default=[s for s in SOURCES if s not in EXTERNAL]
    )
    parser.add_argument("--pack", choices=[c["id"] for c in CATALOG["categories"]])
    parser.add_argument("--through-fy", type=int, default=2026)
    parser.add_argument("--approvals", type=Path, default=HERE / "approved.json")
    args = parser.parse_args()
    failed = []
    for id in args.only:
        if args.pack and SOURCES[id]["category"] != args.pack:
            continue
        try:
            if id in EXTERNAL and args.action == "fetch":
                raise ValueError("use external.py prepare after checking terms")
            if args.action == "fetch":
                acquire(id, args.raw)
            else:
                build(id, args.raw, args.out, json.loads(args.approvals.read_text()), args.through_fy)
        except Exception as e:
            print(id, type(e).__name__, str(e), flush=True)
            failed.append(id)
    if failed:
        raise SystemExit("failed: " + ",".join(failed))
