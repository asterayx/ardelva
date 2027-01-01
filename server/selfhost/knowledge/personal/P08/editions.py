"""Verified edition metadata and optional, local-only viewing copies for rights holders."""

import argparse
import hashlib
import json
import re
import tempfile
from pathlib import Path
from urllib.request import urlopen

ROOT = Path(__file__).parent
# Pins for the electronic editions, independent of package digests.
TRANSCRIPTIONS = {
    "bushizhengzong": ("卜筮正宗", "王洪绪辑", "0fa474bdb8a340efb6949991e3aeec286af59a065af828ea562f7ed2d921c0c6"),
    "yiyin": ("易隐", "曹九锡", "56e2f6fe31cf012079bf05c7cb9cc582e744d029f2b482950f4787ea96488172"),
}


def transcription(code, data):
    if hashlib.sha256(data).hexdigest() != TRANSCRIPTIONS[code][2]:
        raise ValueError("edition changed " + code)
    text = data.decode("utf-16").replace("\r\n", "\n")
    if code == "bushizhengzong":
        yield "全文", text
        return
    # Match the headings in the body, excluding the table of contents.
    chapters = list(re.finditer(r"^易隐(卷[一二三四五六七八])$", text, re.M))
    if [m[1] for m in chapters] != ["卷" + n for n in "一二三四五六七八"]:
        raise ValueError("易隐 volume coverage")
    yield "卷首", text[: chapters[0].start()]
    for i, m in enumerate(chapters):
        stop = chapters[i + 1].start() if i + 1 < len(chapters) else len(text)
        yield m[1], text[m.start() : stop]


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
            links.append(f"- [{title}]({target.name}) · [来源]({url})")
            records.append(dict(file=name, source=url, sha256=digest))
        (folder / "README.md").write_text("\n".join(links) + "\n")
        (folder / "review.json").write_text(
            json.dumps(dict(basis=basis, status="quarantined", records=records), ensure_ascii=False, indent=2)
        )
        folder.rename(out)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("kind", choices=["scans"])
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
