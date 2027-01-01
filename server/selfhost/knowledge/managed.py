"""Run a single, server-planned operation. Session headers arrive over a private pipe."""
import hashlib
import json
import os
import shutil
import sys
import tarfile
import tempfile
from functools import partial
from pathlib import Path
from urllib import parse, request

sys.path.insert(0, str(Path(__file__).resolve().parent))
from install import HERE, LocalOnly, api, checked, digest, index, install

TAG = "knowledge-v2.0.0-r3"
ARCHIVES = {
    "knowledge.tar.gz": "e026e67b5f1c07a9304ac5e6d0ed400735dae26b4c340140276e68437d7f9888",
    "P08.tar.gz": "a79d1edb49a5a0c941f3c4a24107057ccbdafca7af154bbaa116ea0930247d0f",
    "P09.tar.gz": "3a36376d700400ac9b537acffad90407376a568cfc5eb57ddc76a03d48aab27d",
    "P10.tar.gz": "5fd8d56e24815e7ebd3ab9ced74aa6dbfc2101668789819f80218e282f363d1b",
    "P11.tar.gz": "e95952b0fb62571a1cb548bacbd1df994458bf4e4ab7346f9ef83ae7bdb38060",
}


class AssetRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        u = parse.urlsplit(newurl)
        if u.scheme != "https" or u.hostname not in (
            "release-assets.githubusercontent.com", "objects.githubusercontent.com"
        ):
            raise ValueError("unexpected asset host")
        # Never forward GitHub authorization to signed download URLs.
        return request.Request(newurl)


def download(repository, root, name):
    base = f"https://api.github.com/repos/{repository}/releases"
    token = (root / ".github-token").read_text().strip()
    headers = {"Authorization": "Bearer " + token}
    req = request.Request(base + "/tags/" + TAG, headers=headers)
    with request.build_opener(LocalOnly()).open(req, timeout=30) as response:
        assets = json.load(response)["assets"]
    asset = next(a for a in assets if a["name"] == name and a["state"] == "uploaded")
    headers["Accept"] = "application/octet-stream"
    req = request.Request(base + "/assets/" + str(int(asset["id"])), headers=headers)
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        path = Path(tmp) / name
        with request.build_opener(AssetRedirect()).open(req, timeout=120) as response, path.open("wb") as f:
            while block := response.read(1 << 20):
                if f.tell() + len(block) > 400 << 20:
                    raise ValueError("archive too large")
                f.write(block)
        with path.open("rb") as f:
            if hashlib.file_digest(f, "sha256").hexdigest() != ARCHIVES[name]:
                raise ValueError("untrusted download")
        path.rename(root / name)


def extract(root, name, folders):
    archive = root / name
    if archive.is_symlink():
        raise ValueError("symlink")
    with archive.open("rb") as stream, tempfile.TemporaryDirectory(dir=root) as tmp:
        if hashlib.file_digest(stream, "sha256").hexdigest() != ARCHIVES[name]:
            raise ValueError("archive digest mismatch")
        stream.seek(0)
        with tarfile.open(fileobj=stream, mode="r|gz") as tar:
            for entry in tar:
                path = Path(entry.name)
                if path.is_absolute() or ".." in path.parts or not (entry.isfile() or entry.isdir()):
                    raise ValueError("unsafe entry")
                if entry.isdir() or path.parts[0] not in folders:
                    continue
                dest = Path(tmp) / path
                dest.parent.mkdir(parents=True, exist_ok=True)
                with dest.open("xb") as output:
                    shutil.copyfileobj(tar.extractfile(entry), output)
        for folder in folders:
            (Path(tmp) / folder).rename(root / folder)


def prepare(root, targets, repository):
    root.mkdir(mode=0o700, exist_ok=True)
    approved = json.loads((HERE / "approved.json").read_text())
    pending = {}
    paths = {}
    for target in targets:
        source, version = target["id"], target["hash"]
        folder = source + "-" + version[:16]
        paths[source] = root / folder
        if not paths[source].exists():
            if version != approved[source][-1]:
                sys.exit("integrity")
            name = source + ".tar.gz"
            if name not in ARCHIVES or not (root / name).exists() and (root / "knowledge.tar.gz").exists():
                name = "knowledge.tar.gz"
            pending.setdefault(name, set()).add(folder)
    # A mixed selection already needs the full release. Avoid downloading
    # the same personal sources a second time as individual archives.
    if "knowledge.tar.gz" in pending:
        pending = {"knowledge.tar.gz": set().union(*pending.values())}
    for name, folders in pending.items():
        if not (root / name).exists() and repository:
            try:
                download(repository, root, name)
            except Exception:
                sys.exit("download")
        try:
            extract(root, name, folders)
        except Exception:
            sys.exit("archive")
    # Verify every selected source before publishing the first one.
    for target in targets:
        try:
            path = paths[target["id"]]
            manifest = path / "manifest.yaml"
            if path.is_symlink() or manifest.is_symlink() or digest(manifest) != target["hash"]:
                sys.exit("integrity")
            version, meta = checked(path, approved)
            if version != target["hash"] or meta["id"] != target["id"]:
                sys.exit("integrity")
        except Exception:
            sys.exit("integrity")
    return paths, approved


def main(job):
    os.umask(0o077)
    org, action, targets = job["org"], job["action"], job["targets"]
    data = Path(job["data"])
    root = f"o/{org}/knowledge"
    call = partial(api, session=job["headers"])
    if action != "uninstall":
        paths, approved = prepare(data / "knowledge", targets, job["repository"])
    status = call(root)
    sources = {source["id"]: source for source in status["sources"]}
    for target in targets:
        source = sources[target["id"]]
        if source["mode"] != "bundled" or (source.get("version") if source.get("enabled") else None) != target["current"]:
            sys.exit("conflict")
    if action == "verify":
        return
    for target in targets:
        key = target["id"]
        source = sources[key]
        if action == "uninstall":
            call(root + "/" + key + "/disable", dict(version=source["version"], previous=source["version"],
                                                      enabled=source["enabled"]))
        else:
            result = install(root + "/" + key, data / job.get("state", "state"), org, status["space"], source,
                             paths[key], approved, api=call)
            if result.get("version") != target["hash"]:
                sys.exit("conflict")
    if action != "uninstall":
        index(root, api=call)


if __name__ == "__main__":
    try:
        main(json.load(sys.stdin))
    except Exception:
        sys.exit("publish")
