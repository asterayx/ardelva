"""Run a single, server-planned operation. Session headers arrive over a private pipe."""
import errno
import hashlib
import json
import os
import shutil
import sys
import tarfile
import tempfile
from functools import partial
from pathlib import Path
from urllib import error, parse, request

sys.path.insert(0, str(Path(__file__).resolve().parent))
from install import HERE, LocalOnly, api, checked, digest, index, install

TAG = "knowledge-v2.0.0-r4"
PREVIOUS = {
    "knowledge.tar.gz": "e026e67b5f1c07a9304ac5e6d0ed400735dae26b4c340140276e68437d7f9888",
    "P08.tar.gz": "a79d1edb49a5a0c941f3c4a24107057ccbdafca7af154bbaa116ea0930247d0f",
    "P09.tar.gz": "3a36376d700400ac9b537acffad90407376a568cfc5eb57ddc76a03d48aab27d",
    "P10.tar.gz": "5fd8d56e24815e7ebd3ab9ced74aa6dbfc2101668789819f80218e282f363d1b",
    "P11.tar.gz": "e95952b0fb62571a1cb548bacbd1df994458bf4e4ab7346f9ef83ae7bdb38060",
}


ARCHIVES = {
    "knowledge.tar.gz": "878b20846805691136fb1a5cb0b813e770ca1da09d5e257cc67e9eb785345827",
    "P01.tar.gz": "1d79f2033cb35d4a99ef1c71a7eb5a817f4099493ceb1a5db5022e987e070fda",
    "P02.tar.gz": "71d75c4c87e2f1b76aa4f185e23003d1304cace26e2a448042f29a38c5266e02",
    "P03.tar.gz": "284bb3de5a8d80c1325cf0b277aaaac8644626009552a5eb23090b0438ec58fd",
    "P04.tar.gz": "3a2207ea11c7a353819fcd71312b32e286f266de23e75ff9d05aadf4045bd134",
    "P05.tar.gz": "7896c7b21b31d43a015915249cc695e48d8e596888cdd7d371c9f3e06d103adc",
    "P06.tar.gz": "3f1964122fe90b515f6ff430e8773763f86bf7734d9af35f589caddbd3b48ed8",
    "P07.tar.gz": "31ac37b6b2a41d9cd1a4c19370bd6412f78643f340c1b0587895656ab1262ae4",
    "P08.tar.gz": "ae62a35825d617e33b7ff1d4df79079e5a4978a46dd7f167422cce96ec940830",
    "P09.tar.gz": "0692876e0ddca6451155841bf008609e9d5e3c1b1959d5608834e64b990ea50d",
    "P10.tar.gz": "4991fdacf7a79efbce59fd579d2702b4aadfc809eaaa7780e65611c681ac33dc",
    "P11.tar.gz": "b656368d0d2b2ede760ad3fa54e0e81633373779b3cabef182875c45cde37835"
}
catalog = HERE / "knowledgeCatalog.json"
if not catalog.exists():
    catalog = HERE / "../../src/org/knowledgeCatalog.json"
INDIVIDUAL = {s["id"]: "P" + s["category"] + ".tar.gz" for s in json.loads(catalog.read_text())["sources"]}


def cached(root, name):
    # Discovery must not move archives. A failed download or a usable full
    # bundle should leave every existing cache entry in place.
    path = root / name
    if path.is_symlink() or (path.exists() and not path.is_file()):
        sys.exit("unpack")
    if not path.exists():
        return "missing"
    actual = digest(path)
    if actual == ARCHIVES[name]:
        return "current"
    if actual == PREVIOUS.get(name) or name == "knowledge.tar.gz" and actual in {
        "2e8b022acd8b9e5f6080ef9c81c469714d781f65c1825523ef57cb5cbd9a6316",  # R1
        "c70b543bd6dcf2dd0d0be70b6a7b8204e40519fa4e6b53b74a90d0bad8d14130",  # R2
    }:
        return "legacy"
    return "invalid"


def cache_download(path, root, name):
    if digest(path) != ARCHIVES[name]:
        sys.exit("archive")
    dest = root / name
    if dest.is_symlink() or (dest.exists() and not dest.is_file()):
        sys.exit("unpack")
    if dest.exists():
        # Same volume. Keep the old bytes even if a previous upgrade already
        # made a backup. Only switch the active name after verification.
        saved = Path(tempfile.mkdtemp(prefix="retained-", dir=root))
        os.link(dest, saved / name, follow_symlinks=False)
    path.replace(dest)


class AssetRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        u = parse.urlsplit(newurl)
        if u.scheme != "https" or u.hostname not in (
            "release-assets.githubusercontent.com", "objects.githubusercontent.com"
        ):
            raise ValueError("unexpected asset host")
        # Never forward GitHub authorization to signed download URLs.
        headers = {"Range": req.get_header("Range")} if req.has_header("Range") else {}
        return request.Request(newurl, headers=headers)


def saved_token(root):
    # Credentials are instance-wide. Never follow a link into other app data.
    path = root / ".github-token"
    if root.is_symlink() or path.is_symlink() or not path.is_file():
        raise ValueError("invalid credential path")
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW)) as f:
        return f.read(4097).strip()


def release_assets(repository, token):
    base = f"https://api.github.com/repos/{repository}/releases"
    req = request.Request(base + "/tags/" + TAG, headers={"Authorization": "Bearer " + token})
    with request.build_opener(LocalOnly()).open(req, timeout=20) as response:
        assets = json.load(response)["assets"]
    return {a["name"]: a for a in assets if a["state"] == "uploaded"}


def open_asset(repository, token, asset, probe=False):
    headers = {"Authorization": "Bearer " + token, "Accept": "application/octet-stream"}
    if probe:
        headers["Range"] = "bytes=0-1"
    base = f"https://api.github.com/repos/{repository}/releases/assets/"
    req = request.Request(base + str(int(asset["id"])), headers=headers)
    return request.build_opener(AssetRedirect()).open(req, timeout=15 if probe else 120)


def check_release(root, repository, candidate):
    # Never include exception text, a signed URL or a response body in results.
    try:
        token = candidate or saved_token(root)
        assets = release_assets(repository, token)
        names = set(INDIVIDUAL.values())
        if any(assets.get(name, {}).get("digest") != "sha256:" + ARCHIVES[name] for name in names):
            return {"code": "inventory"}
        sample = min((assets[name] for name in names), key=lambda a: a["size"])
        with open_asset(repository, token, sample, probe=True) as response:
            if response.read(2) != b"\x1f\x8b":
                return {"code": "asset"}
        return {"code": "ok", "tag": TAG, "count": len(names)}
    except error.HTTPError as exc:
        if exc.code == 429 or exc.headers.get("X-RateLimit-Remaining") == "0":
            return {"code": "limited"}
        if exc.code in (401, 403, 404):
            return {"code": "access"}
    except (KeyError, ValueError, TypeError):
        return {"code": "inventory"}
    except Exception:
        pass
    return {"code": "network"}


def download(repository, root, name):
    token = saved_token(root)
    asset = release_assets(repository, token)[name]
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        path = Path(tmp) / name
        with open_asset(repository, token, asset) as response, path.open("wb") as f:
            while block := response.read(1 << 20):
                if f.tell() + len(block) > 768 << 20:
                    raise ValueError("archive too large")
                f.write(block)
        cache_download(path, root, name)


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
    try:
        return stage_archives(root, targets, repository)
    except OSError as error:
        if error.errno in (errno.ENOSPC, errno.EDQUOT):
            sys.exit("storage")
        sys.exit("unpack")


def stage_archives(root, targets, repository):
    root.mkdir(mode=0o700, exist_ok=True)
    approved = json.loads((HERE / "approved.json").read_text())
    pending = {}
    paths = {}
    status = {}

    def available(name):
        if name not in status:
            status[name] = cached(root, name)
        return status[name] == "current"

    for target in targets:
        source, version = target["id"], target["hash"]
        folder = source + "-" + version[:16]
        paths[source] = root / folder
        if not paths[source].exists():
            if version != approved[source][-1]:
                sys.exit("integrity")
            name = INDIVIDUAL[source]
            if not available(name) and available("knowledge.tar.gz"):
                name = "knowledge.tar.gz"
            pending.setdefault(name, set()).add(folder)
    # A mixed selection already needs the full release. Avoid downloading
    # the same personal sources a second time as individual archives.
    if "knowledge.tar.gz" in pending:
        pending = {"knowledge.tar.gz": set().union(*pending.values())}
    for name, folders in pending.items():
        if not available(name):
            if not repository:
                if "invalid" in (status[name], status.get("knowledge.tar.gz")):
                    sys.exit("archive")
                sys.exit("missing-release")
            try:
                download(repository, root, name)
            except OSError as error:
                if error.errno in (errno.ENOSPC, errno.EDQUOT, errno.EACCES, errno.EROFS):
                    raise
                sys.exit("download")
            except Exception:
                sys.exit("download")
        try:
            extract(root, name, folders)
        except OSError:
            raise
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


def history(root, targets, approved, keep, status):
    if type(keep) is not int or not 1 <= keep <= 10 or root.is_symlink():
        sys.exit("conflict")
    sources = {s["id"]: s for s in status["sources"]}
    versions = []
    for target in targets:
        key, active = target["id"], target["current"]
        s = sources[key]
        if (s["mode"] != "bundled" or not s.get("enabled") or s.get("version") != active
                or active not in approved[key]):
            sys.exit("conflict")
        current = approved[key].index(active)
        retained = 0
        for idx, version in reversed(list(enumerate(approved[key]))):
            path = root / (key + "-" + version[:16])
            if not path.is_symlink() and not path.exists():
                continue
            row = dict(source=key, version=version, size=0, reason="protected")
            versions.append(row)
            try:
                if path.is_symlink() or not path.is_dir():
                    continue
                actual, meta = checked(path, approved)
                if actual != version or meta["id"] != key:
                    continue
                row["size"] = sum(f.stat().st_size for f in path.rglob("*") if f.is_file())
            except (OSError, KeyError, TypeError, ValueError):
                continue
            if idx >= current:
                row["reason"] = "current" if idx == current else "newer"
            elif retained < keep:
                row["reason"] = "rollback"
                retained += 1
            else:
                row["reason"] = "remove"
    proof = hashlib.sha256(json.dumps([keep, targets, versions], sort_keys=True).encode()).hexdigest()
    return dict(versions=versions, proof=proof, size=sum(v["size"] for v in versions if v["reason"] == "remove"))


def clean_history(root, targets, approved, keep, proof, read_status):
    report = history(root, targets, approved, keep, read_status())
    if not proof or proof != report["proof"]:
        sys.exit("conflict")
    for row in report["versions"]:
        if row["reason"] != "remove":
            continue
        key, version = row["source"], row["version"]
        path = root / (key + "-" + version[:16])
        # Move first, then verify the actual inode being discarded. Never auto-delete
        # the staging directory if validation or restoration fails.
        staging = Path(tempfile.mkdtemp(dir=root))
        moved = staging / path.name
        path.rename(moved)
        try:
            actual, meta = checked(moved, approved)
            if actual != version or meta["id"] != key:
                sys.exit("integrity")
            current = next(t["current"] for t in targets if t["id"] == key)
            source = next(s for s in read_status()["sources"] if s["id"] == key)
            if not source.get("enabled") or source.get("version") != current or source["mode"] != "bundled":
                sys.exit("conflict")
        except BaseException:
            moved.rename(path)
            staging.rmdir()
            raise
        shutil.rmtree(moved)
        staging.rmdir()
    return report


def main(job):
    os.umask(0o077)
    if job["action"] == "check-release":
        print(json.dumps(check_release(Path(job["data"]) / "knowledge", job["repository"], job["token"])))
        return
    org, action, targets = job["org"], job["action"], job["targets"]
    data = Path(job["data"])
    root = f"o/{org}/knowledge"
    call = partial(api, session=job["headers"])
    if action in ("history", "cleanup"):
        args = data / "knowledge", targets, json.loads((HERE / "approved.json").read_text()), job["keep"]
        report = (history(*args, call(root)) if action == "history" else
                  clean_history(*args, job["proof"], lambda: call(root)))
        print(json.dumps(report))
        return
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
