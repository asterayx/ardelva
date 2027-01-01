"""Create a checked, versioned offline distribution outside the repository."""

import argparse, gzip, json, tarfile
from offline_audit import audit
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


def archive(path, entries):
    # Reproducible across machines, file owners, umasks and build times.
    def normalize(info):
        info.uid = info.gid = info.mtime = 0
        info.uname = info.gname = ""
        info.mode = 0o700 if info.isdir() else 0o600
        info.pax_headers = {}
        return info

    with (
        path.open("xb") as raw,
        gzip.GzipFile(filename="", fileobj=raw, mode="wb", compresslevel=4, mtime=0) as gz,
    ):
        with tarfile.open(fileobj=gz, mode="w|") as tar:
            for entry in entries:
                tar.add(entry, arcname=entry.name, filter=normalize)
    return f"{digest(path)}  {path.name}\n"


def distribute(out, packages, packs, hashes, reports):
    (out / "offline-audit.json").write_text(json.dumps(reports, ensure_ascii=False, indent=2) + "\n")
    manifest = out / "packs.json"
    manifest.write_text(json.dumps(packs, ensure_ascii=False, indent=2) + "\n")
    hashes[manifest.name] = digest(manifest)
    sums = out / "checksums.sha256"
    sums.write_text("".join(f"{v}  {k}\n" for k, v in sorted(hashes.items())))
    full = archive(out / "knowledge.tar.gz", [manifest, sums, *sorted(packages)])
    (out / "archive.sha256").write_text(full)
    singles = {}
    for key, pack in packs.items():
        paths = sorted(p for p in packages if p.name[:3] in pack["sources"])
        singles[key] = archive(out / ("P" + key + ".tar.gz"), paths)
    (out / "individual.sha256").write_text("".join(singles.values()))
    (out / "personal.sha256").write_text("".join(v for k, v in singles.items() if k >= "08"))


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("out", type=Path, help="new output directory")
    cli.add_argument("packages", nargs="+", type=Path)
    cli.add_argument("--approvals", type=Path, default=HERE / "approved.json")
    args = cli.parse_args()
    packs, hashes = describe(args.packages, json.loads(args.approvals.read_text()))
    reports = {p.name[:3]: audit(p) for p in sorted(args.packages)}
    args.out.mkdir()
    distribute(args.out, args.packages, packs, hashes, reports)
