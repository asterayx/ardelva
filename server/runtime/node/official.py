"""VPS operator for a single explicitly approved official source."""
import json
import os
import re
import shutil
import sys
import tempfile
from functools import partial
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from acquire import EXTERNAL, acquire
from build import build
from external import documents, external_inventory, publish
from install import api, inventory


def main(job):
    os.umask(0o077)
    org, source, action = job["org"], job["source"], job["action"]
    if not re.fullmatch("o-[a-z0-9]{20}", org) or source not in EXTERNAL:
        sys.exit("conflict")
    root = Path(job["data"]) / "knowledge" / "official" / org
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    pending = root / source
    if action == "prepare":
        if pending.exists() or not re.fullmatch("[a-zA-Z0-9][a-zA-Z0-9_.-]{2,95}", job["basis"]):
            sys.exit("conflict")
        # No session headers or repository credentials enter the download job.
        # Only complete, validated editions become visible for review.
        with tempfile.TemporaryDirectory(dir=root) as tmp:
            temp = Path(tmp)
            try:
                acquire(source, temp / "raw")
            except Exception:
                sys.exit("official-download")
            try:
                path = build(source, temp / "raw", temp / "review", {}, None, job["basis"])
                version, _ = inventory(path)
                documents(path, external_inventory(source, path, version, job["basis"]))
                path.rename(pending)
            except Exception:
                sys.exit("conversion")
        return
    if action == "publish":
        try:
            external_inventory(source, pending, job["confirm"], job["basis"])
        except Exception:
            sys.exit("integrity")
        publish(org, source, pending, job["confirm"], job["basis"],
                api=partial(api, session=job["headers"]), expected=job["expected"])
        shutil.rmtree(pending)
    elif action == "disable":
        version, enabled = job["expected"]
        api(f"o/{org}/knowledge/{source}/disable",
            dict(version=version, previous=version, enabled=int(enabled)), session=job["headers"])
    else:
        sys.exit("conflict")


if __name__ == "__main__":
    try:
        main(json.load(sys.stdin))
    except Exception:
        sys.exit("publish")
