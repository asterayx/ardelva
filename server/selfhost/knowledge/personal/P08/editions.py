"""Verified edition metadata and optional, local-only viewing copies for rights holders."""

import argparse
import hashlib
import json
import tempfile
from pathlib import Path
from urllib.request import urlopen

ROOT = Path(__file__).parent
REV = "53516cbc9152c10c0b828b42c92abb6f6b211bdb"
TEXTS = {
    "占卜/卜筮正宗-清-王洪绪.txt": "0fa474bdb8a340efb6949991e3aeec286af59a065af828ea562f7ed2d921c0c6",
    "周易/易隐-清-曹九锡.txt": "56e2f6fe31cf012079bf05c7cb9cc582e744d029f2b482950f4787ea96488172",
}


def scans():
    rows = json.loads((ROOT / "facsimiles.json").read_text())
    for row in rows:
        code = row["identifier"]
        yield (
            code,
            row["title"],
            row["author"],
            row["volume"],
            row["pages"],
            row["sha256"],
            "https://archive.org/details/" + code,
            f"https://archive.org/download/{code}/{code}.pdf",
        )


def assets(kind):
    if kind == "scans":
        for code, title, _, volume, _, digest, _, url in scans():
            yield code + ".pdf", f"{title} 第{volume}冊", url, digest
    elif kind == "texts":
        from urllib.parse import quote

        for name, digest in TEXTS.items():
            yield (
                Path(name).name,
                Path(name).stem,
                ("https://raw.githubusercontent.com/kentang2017/shushubook/" + REV + "/" + quote(name)),
                digest,
            )
    else:
        raise ValueError(kind)


def prepare(kind, out, basis, cache=None):
    if not basis.strip() or out.exists():
        raise ValueError("supply an approval reference and a new private directory")
    with tempfile.TemporaryDirectory(dir=out.parent) as tmp:
        folder = Path(tmp)
        records = []
        links = ["# 本地核读副本", "", "仅供已获授权范围内核读，未获产品再分发许可。", ""]
        for name, title, url, digest in assets(kind):
            with open(cache / name, "rb") if cache else urlopen(url, timeout=90) as source:
                data = source.read(32 * 1024 * 1024)
            if hashlib.sha256(data).hexdigest() != digest:
                raise ValueError("edition changed " + name)
            target = folder / name
            target.write_bytes(data)
            if kind == "texts":
                target = target.with_suffix(".utf8.txt")
                target.write_text(data.decode("utf-16"), encoding="utf-8")
            links.append(f"- [{title}]({target.name}) · [来源]({url})")
            records.append(dict(file=name, source=url, sha256=digest))
        (folder / "README.md").write_text("\n".join(links) + "\n")
        (folder / "review.json").write_text(
            json.dumps(dict(basis=basis, status="quarantined", records=records), ensure_ascii=False, indent=2)
        )
        folder.rename(out)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("kind", choices=["scans", "texts"])
    parser.add_argument("--out", type=Path)
    parser.add_argument("--basis", help="reference to authorization covering this set and use")
    parser.add_argument("--cache", type=Path)
    args = parser.parse_args()
    if not args.out:
        for row in assets(args.kind):
            print(*row)
    elif not args.basis:
        parser.error("review rights and provide --basis before downloading")
    else:
        prepare(args.kind, args.out, args.basis, args.cache)
