"""Executed exclusively inside the unprivileged, network-disabled Docker image."""

import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

op, filename, limit = sys.argv[1:]
path = Path(filename)
path.resolve().relative_to("/workspace")


def files(root):
    for folder, dirs, names in os.walk(root):
        if len(Path(folder).relative_to(root).parts) >= 4:
            dirs.clear()
        for name in names:
            p = Path(folder, name)
            if p.is_file() and not p.is_symlink():
                st = p.stat()
                yield dict(path=str(p.relative_to(root)), size=st.st_size, mtime=st.st_mtime_ns // 1000000)


def run():
    with (
        tempfile.TemporaryDirectory(dir="/workspace") as job,
        tempfile.TemporaryFile() as out,
        tempfile.TemporaryFile() as err,
    ):
        script = Path(job, "run.py")
        script.write_bytes(sys.stdin.buffer.read())
        start = time.monotonic()
        process = subprocess.run(
            ["timeout", "-k", "5", limit, "python3", "-u", str(script)],
            stdin=subprocess.DEVNULL,
            stdout=out,
            stderr=err,
        )
        elapsed = time.monotonic() - start
        n, m = out.tell(), err.tell()
        out.seek(0)
        err.seek(max(m - 16384, 0))
        return dict(
            exitCode=process.returncode,
            stdout=out.read(65536).decode(errors="replace"),
            stderr=err.read(16384).decode(errors="replace"),
            stdoutBytes=n,
            stderrBytes=m,
            timedOut=process.returncode in (124, 137, -9) and elapsed >= int(limit),
            durationMs=round(elapsed * 1000),
        )


if op == "prepare":
    for folder in ("input", "output"):
        (path / folder).mkdir(exist_ok=True)
elif op == "list":
    import itertools

    print(json.dumps(list(itertools.islice(files(path), 500))))
elif op == "write":
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(sys.stdin.buffer.read())
    print("null")
elif op == "read":
    if not path.is_file() or path.stat().st_size > 32 * 1024 * 1024:
        raise ValueError("Invalid sandbox file")
    sys.stdout.buffer.write(path.read_bytes())
elif op == "run":
    print(json.dumps(run()))
