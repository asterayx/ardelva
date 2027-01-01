"""Offline administrator client. Requires Python 3.11+ and an authenticated Ardelva token."""

import argparse
import hashlib
import json
import os
import re
import sys
import time
from pathlib import Path
from urllib import error, parse, request

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "analytics"))
from stage import stage


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


def inventory(path):
    # JSON is a YAML 1.2 subset. Trust the out-of-band audit record, never a self-attestation.
    file = path / "manifest.yaml"
    if path.is_symlink() or file.is_symlink():
        raise ValueError("symlink in package")
    payload = file.read_bytes()
    version = hashlib.sha256(payload).hexdigest()
    meta = json.loads(payload)
    if not {"LICENSE", "README.md", "SOURCES.md", "ATTRIBUTION.md"} <= meta["files"].keys() or any(
        table["file"] not in meta["files"] for table in meta["tables"]
    ):
        raise ValueError("incomplete manifest")
    expected = {"manifest.yaml", *meta["files"]}
    if any(f.is_symlink() for f in path.rglob("*")) or expected != {
        f.relative_to(path).as_posix() for f in path.rglob("*") if f.is_file()
    }:
        raise ValueError("package inventory mismatch")
    for name, h in meta["files"].items():
        if digest(path / name) != h:
            raise ValueError("invalid digest " + name)
    return version, meta


def checked(path, approved):
    version, meta = inventory(path)
    if (
        meta["id"] in ("M05", "M11")
        or version not in approved.get(meta["id"], [])
        or meta["redistribution_status"] != "reviewed"
    ):
        raise ValueError("unreviewed content or manifest mismatch")
    return version, meta


class LocalOnly(request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("unexpected redirect")


def api(path, body=None, *, session=None):
    url = os.environ["ARDELVA_URL"].rstrip("/")
    base = parse.urlsplit(url)
    if (
        base.username
        or base.password
        or base.query
        or base.fragment
        or not (
            base.scheme == "https"
            or (base.scheme == "http" and base.hostname in ("localhost", "127.0.0.1", "::1"))
        )
    ):
        raise ValueError("HTTPS required except on loopback")
    headers = dict(session) if session is not None else {"Authorization": "Bearer " + os.environ["ARDELVA_TOKEN"]}
    headers["Content-Type"] = "application/json"
    req = request.Request(url + "/api/" + path, None if body is None else encode(body).encode(), headers)
    for attempt in range(3):
        try:
            with request.build_opener(LocalOnly()).open(req, timeout=1800 if path.endswith("/publish") else 300) as res:
                return json.load(res)
        except error.HTTPError as e:
            if attempt == 2 or e.code not in (429, 502, 503, 504):
                raise ValueError(f"{path} HTTP {e.code}: " + e.read(300).decode(errors="replace")) from None
            time.sleep(2**attempt)


def batches(entries):
    batch = []
    size = 0
    for entry in entries:
        n = len(encode(entry).encode()) + 1
        if batch and (size + n > 450000 or len(batch) >= 100):
            yield encode(batch)
            batch = []
            size = 0
        batch.append(entry)
        size += n
    if batch:
        yield encode(batch)


def install(root, state, org, space, source, path, approved, *, api=api):
    version, meta = checked(path, approved)
    if meta["id"] != source["id"]:
        raise ValueError("source mismatch")
    if source.get("enabled") and version == source["version"]:
        return {"id": meta["id"], "version": version, "unchanged": True}
    entries = []
    for table in meta["tables"]:
        file = path / table["file"]
        revision = stage(state, org, space, table["schema"], file)
        entries.append(dict(path=table["name"], revision=revision, hash=revision))
        print(table["name"], revision, table["schema"]["count"], flush=True)
    for name, h in meta["files"].items():
        if name.endswith((".md", ".py")) or name == "LICENSE":
            text = (path / name).read_text()
            if sha(text) != h:
                raise ValueError("file changed during installation")
            entries.append(dict(path=name if name != "LICENSE" else "LICENSE.md", text=text, hash=h))
    received = {p["part"]: p["hash"] for p in source["parts"]}
    parts = []
    for i, payload in enumerate(batches(entries)):
        h = sha(payload)
        if received.get(i) != h and api(root + "/part", dict(part=i, payload=payload))["hash"] != h:
            raise ValueError("part hash mismatch")
        parts.append(h)
        print(meta["id"], "part", i, flush=True)
    return api(
        root + "/publish",
        dict(version=version, previous=source.get("version"), enabled=source.get("enabled", 0), parts=parts),
    )


def index(root, *, api=api):
    count = 0
    while n := api(root + "/index", {})["processed"]:
        count += n
        print("indexed", count, flush=True)


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument(
        "action",
        choices=[
            "init",
            "status",
            "verify",
            "install",
            "disable",
            "index",
            "list",
            "update",
            "rollback",
            "uninstall",
        ],
    )
    cli.add_argument("packages", nargs="*", type=Path)
    cli.add_argument("--org")
    cli.add_argument("--state", type=Path)
    cli.add_argument("--source")
    cli.add_argument("--pack")
    cli.add_argument("--approvals", type=Path, default=HERE / "approved.json")
    args = cli.parse_args()
    if args.action == "list":
        catalog = json.loads((HERE / "../../src/org/knowledgeCatalog.json").read_text())
        for c in catalog["categories"]:
            print(
                c["id"],
                c["name"],
                c["zh"],
                *[s["id"] for s in catalog["sources"] if s["category"] == c["id"]],
            )
        return
    if args.pack and not re.fullmatch(r"0[1-9]|1[01]", args.pack):
        cli.error("invalid --pack")
    if args.pack and args.packages:
        args.packages = [
            p for p in args.packages if json.loads((p / "manifest.yaml").read_text())["category"] == args.pack
        ]
        if not args.packages:
            cli.error("no matching editions")
    if args.action == "init":
        print(encode(api("orgs/knowledge", {})))
        return
    if args.action == "verify":
        if not args.packages:
            cli.error("provide package directories")
        for path in args.packages:
            print(path, checked(path, json.loads(args.approvals.read_text()))[0])
        return
    if not re.fullmatch(r"o-[a-z0-9]{20}", args.org or ""):
        cli.error("specify --org from init")
    root = "o/" + args.org + "/knowledge"
    status = api(root)
    sources = {s["id"]: s for s in status["sources"]}
    if args.action == "status":
        print(json.dumps(status, indent=2))
    elif args.action == "index":
        index(root)
    elif args.action in ("disable", "uninstall"):
        if bool(args.source) == bool(args.pack):
            cli.error("specify one --source or --pack")
        targets = [
            s
            for s in sources.values()
            if (s.get("category") == args.pack if args.pack else s["id"] == args.source)
        ]
        if not targets:
            cli.error("unknown source or pack")
        for s in targets:
            if s.get("enabled"):
                print(
                    api(
                        root + "/" + s["id"] + "/disable",
                        dict(version=s["version"], previous=s["version"], enabled=s["enabled"]),
                    )
                )
    else:
        if not args.packages or not args.state or not args.state.is_dir():
            cli.error("provide --state and package directories")
        failed = []
        seen = set()
        for path in args.packages:
            start = time.monotonic()
            try:
                id = json.loads((path / "manifest.yaml").read_text())["id"]
                if id in seen:
                    raise ValueError("choose only one edition per source")
                seen.add(id)
                print(
                    install(
                        root + "/" + id,
                        args.state,
                        args.org,
                        status["space"],
                        sources[id],
                        path,
                        json.loads(args.approvals.read_text()),
                    ),
                    round(time.monotonic() - start, 2),
                    "s",
                    flush=True,
                )
            except Exception as e:
                print(path, str(e), file=sys.stderr)
                failed.append(path.name)
        index(root)
        if failed:
            sys.exit("failed: " + ",".join(failed))


if __name__ == "__main__":
    main()
