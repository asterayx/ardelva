"""Build a source in the same offline package format as the professional collections."""

import json
from pathlib import Path
from install import sha, encode, digest

ROOT = Path(__file__).parent


def assemble(pkg, raw):
    from .skills import companions

    if pkg.id == "P11":
        from .food import convert
    elif pkg.id == "P10":
        from .travel import convert
    else:
        from .classics import convert
    mapping = ROOT / pkg.id / "sources.json"
    urls = json.loads(mapping.read_text())
    files = [raw / name for name in urls]
    if not all(p.is_file() for p in files):
        raise ValueError("missing source inputs")
    revision = sha(encode({f.name: digest(f) for f in files}))
    pkg.note(
        "Provenance.md",
        "# 原始资料与版本\n\n" + "\n".join(f"- [{name}]({url})" for name, url in urls.items()),
    )
    notice = convert(pkg, raw)
    companions(pkg)
    for t in pkg.tables:
        pkg.note("Views/" + t["name"] + ".md", pkg.view(t["name"], {}, t["name"]))
    return files, revision, notice
