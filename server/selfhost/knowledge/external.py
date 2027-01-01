"""Opt-in official downloads for customer-authorized internal use. Never makes a release bundle."""

import argparse
import base64
import hashlib
import json
import os
import posixpath
import re
from pathlib import Path

from acquire import CATALOG, EXTERNAL, SOURCES, acquire, links
from build import build
from install import api, batches, encode, index, inventory, sha


def preview(id):
    source = SOURCES[id]
    print(
        source["name"],
        source["source_url"],
        *source["terms"],
        source["notice"],
        "请先核实下载、转换、图文和组织内部共享权限。确认记录不能替代许可。不得随产品分发。",
        *links(id).values(),
        sep="\n",
        flush=True,
    )


def prepare(id, work, basis):
    # One clean cache per edition. No shared mirrors, no implicit refresh.
    work.mkdir(mode=0o700, parents=True, exist_ok=False)
    acquire(id, work / "raw")
    path = build(id, work / "raw", work / "review", {}, None, basis)
    version, _ = inventory(path)
    print("Review", path / "Guide.md", "SHA-256", version, sep="\n")


def external_inventory(id, path, version, basis):
    actual, meta = inventory(path)
    source = SOURCES[id]
    if (
        actual != version
        or meta.get("internal_basis") != basis
        or meta.get("id") != id
        or meta.get("redistribution_status") != "quarantined"
        or meta.get("install_mode") != "external_install"
        or meta.get("terms") != source["terms"]
        or meta.get("source_url") != source["source_url"]
        or meta["tables"]
        or meta.get("excluded")
        or not {"Guide.md", "images.json"} <= meta["files"].keys()
    ):
        raise ValueError("check source, terms, approval reference and reviewed edition digest")
    expected = (
        {"handbook.pdf", "Text/Illustrations.md", *(f"Text/{i:02}.md" for i in range(10))}
        if id == "M05"
        else {"Text/" + key + ".md" for key in links(id)}
    )
    records = json.loads((path / "images.json").read_bytes())
    media = {r["file"] for r in records}
    if not media or (id == "M05" and len(media) != 75) or not (expected | media) <= meta["files"].keys():
        raise ValueError("incomplete illustrated edition")
    return meta


def documents(path, meta):
    id = meta["id"]
    category = next(c for c in CATALOG["categories"] if c["id"] == meta["category"])
    prefix = f"{category['id']}. {category['name']}/{id}/"
    files = meta["files"]
    attachments = {}
    for name, h in files.items():
        if name == "LICENSE" or name.endswith(".md"):
            continue
        if not re.fullmatch(
            r"Assets/[A-Za-z0-9_.-]+\.(png|jpe?g|svg)|handbook\.pdf|images\.json", name, re.IGNORECASE
        ):
            raise ValueError("unknown attachment " + name)
        attachments[name] = f"Assets/{h[:16]}-{Path(name).name}"
    notes = []
    for name, h in files.items():
        if name in attachments:
            continue
        text = (path / name).read_text()
        if sha(text) != h:
            raise ValueError("content changed")

        def local(m, name=name):
            dest, sep, anchor = m[3].partition("#")
            target = posixpath.normpath(posixpath.join(posixpath.dirname(name), dest))
            if target not in files:
                if m[1] or (dest and not re.match(r"^(https?://|mailto:)", dest, re.IGNORECASE)):
                    raise ValueError("unresolved internal reference " + dest)
                return m[0]
            label = m[2].replace("|", " ")
            return f"{m[1]}[[{prefix}{attachments.get(target, target)}{sep}{anchor}|{label}]]"

        text = re.sub(r"(!?)\[([^\[\]\n]*)\]\(([^)\s]+)\)", local, text)
        notes.append({"path": name if name != "LICENSE" else "LICENSE.md", "text": text, "hash": sha(text)})
    return notes, attachments


def publish(org, id, path, version, basis, *, api=api, expected=None):
    meta = external_inventory(id, path, version, basis)
    notes, attachments = documents(path, meta)
    root = f"o/{org}/knowledge"
    source = next(s for s in api(root)["sources"] if s["id"] == id)
    if expected is not None and expected != [source.get("version"), bool(source.get("enabled"))]:
        raise ValueError("source changed since review")
    if source.get("mode") != "external_install" or source.get("terms") != meta["terms"]:
        raise ValueError("server policy mismatch")
    if source.get("enabled") and source["version"] == version:
        print(id, "unchanged")
        index(root, api=api)
        return
    confirm = {"source": id, "version": version, "basis": basis, "use": "internal"}
    scope = encode([id, version, basis, meta["terms"]])
    endpoint = root + "/" + id + "/"
    parts = []

    def stage(op, expected, **body):
        result = api(endpoint + op, dict(confirmation=confirm, part=len(parts), **body))
        if result["hash"] != expected:
            raise ValueError("part digest mismatch")
        parts.append(expected)

    for payload in batches(notes):
        stage("part", sha(scope + "\n" + payload), payload=payload)
    for name, target in attachments.items():
        data = (path / name).read_bytes()
        h = hashlib.sha256(data).hexdigest()
        if h != meta["files"][name]:
            raise ValueError("attachment changed")
        stage(
            "file",
            sha(scope + "\n" + target + "\n" + h),
            path=target,
            hash=h,
            payload=base64.b64encode(data).decode(),
        )
    print(
        api(
            endpoint + "publish",
            {
                "confirmation": confirm,
                "version": version,
                "previous": source.get("version"),
                "enabled": source.get("enabled", 0),
                "parts": parts,
            },
        )
    )
    index(root, api=api)


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("action", choices=["terms", "prepare", "publish"])
    cli.add_argument("--source", choices=sorted(EXTERNAL), required=True)
    cli.add_argument(
        "--basis", help="Non-secret internal permission reference covering the selected text and images"
    )
    cli.add_argument("--work", type=Path, help="New private directory for this download")
    cli.add_argument("--edition", type=Path)
    cli.add_argument("--org")
    cli.add_argument("--confirm", help="Full SHA-256 of locally reviewed manifest.yaml")
    args = cli.parse_args()
    preview(args.source)
    if args.action == "terms":
        return
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{2,95}", args.basis or ""):
        cli.error("specify --basis identifying the applicable rights before downloading or publishing")
    if args.action == "prepare":
        if not args.work:
            cli.error("specify --work")
        os.umask(0o077)
        prepare(args.source, args.work, args.basis)
        return
    if (
        not re.fullmatch(r"o-[a-z0-9]{20}", args.org or "")
        or not args.edition
        or not re.fullmatch("[a-f0-9]{64}", args.confirm or "")
    ):
        cli.error("specify --org, --edition and --confirm")
    publish(args.org, args.source, args.edition, args.confirm, args.basis)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError) as e:
        raise SystemExit(str(e))
