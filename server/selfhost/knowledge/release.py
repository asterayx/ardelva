"""Create a checked, versioned offline distribution outside the repository."""

import argparse, json, tarfile
from pathlib import Path
from install import HERE, checked, sha, encode, digest


def describe(paths, approved):
    catalog = json.loads((HERE / "../../src/org/knowledgeCatalog.json").read_text())
    packs = {
        c["id"]: dict(
            id=c["id"],
            name=c["name"],
            sources={},
            external=[],
            bytes=0,
            rows=0,
            dependencies=["org", "company-search"],
        )
        for c in catalog["categories"]
    }
    expected = {s["id"]: s["category"] for s in catalog["sources"]}
    hashes = {}
    for s in catalog["sources"]:
        if s.get("install_mode") == "external_install":
            packs[s["category"]]["external"].append(s["id"])
    for path in sorted(paths, key=lambda p: p.name):
        version, m = checked(path, approved)
        pack = packs[expected[m["id"]]]
        if (
            m["id"] in pack["sources"]
            or pack["id"] != m["category"]
            or path.name != m["id"] + "-" + version[:16]
        ):
            raise ValueError("duplicate or mislabelled edition " + path.name)
        files = {"manifest.yaml": version, **m["files"]}
        size = sum((path / x).stat().st_size for x in files)
        hashes.update({path.name + "/" + k: v for k, v in files.items()})
        pack["sources"][m["id"]] = dict(
            version=version,
            license=m["license"],
            status=m["redistribution_status"],
            bytes=size,
            source=m["source_url"],
            revision=m["source_revision"],
            retrieved=m["retrieved_at"],
        )
        pack["rows"] += sum(t["schema"]["count"] for t in m["tables"])
        pack["bytes"] += size
        deps = set(m.get("dependencies", []))
        if m["tables"]:
            deps.add("analytical-tables")
        pack["dependencies"] = sorted(set(pack["dependencies"]) | deps)
    for key, pack in packs.items():
        if set(pack["sources"]) | set(pack["external"]) != {i for i, c in expected.items() if c == key}:
            raise ValueError("incomplete pack " + key)
        pack["version"] = sha(encode(pack["sources"]))
    return packs, hashes


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("out", type=Path, help="new output directory")
    cli.add_argument("packages", nargs="+", type=Path)
    cli.add_argument("--approvals", type=Path, default=HERE / "approved.json")
    args = cli.parse_args()
    packs, hashes = describe(args.packages, json.loads(args.approvals.read_text()))
    args.out.mkdir()
    manifest = args.out / "packs.json"
    manifest.write_text(json.dumps(packs, ensure_ascii=False, indent=2) + "\n")
    hashes[manifest.name] = digest(manifest)
    sums = args.out / "checksums.sha256"
    sums.write_text("".join(f"{v}  {k}\n" for k, v in sorted(hashes.items())))
    archive = args.out / "knowledge.tar.gz"
    with tarfile.open(archive, "x:gz", compresslevel=4) as tar:
        for path in [manifest, sums, *sorted(args.packages)]:
            tar.add(path, arcname=path.name)
    (args.out / "archive.sha256").write_text(f"{digest(archive)}  {archive.name}\n")
