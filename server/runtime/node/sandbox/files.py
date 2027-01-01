"""Run inside the isolated worker only. Never traverse a user-supplied symlink."""
import json
import os
import shutil
import stat
import sys

DIRECTORY = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
LIMIT = 500


def directory(fd, parts, create=False):
    for name in parts:
        if create:
            try:
                os.mkdir(name, mode=0o700, dir_fd=fd)
            except FileExistsError:
                pass
        child = os.open(name, DIRECTORY, dir_fd=fd)
        os.close(fd)
        fd = child
    return fd


def walk(fd, prefix, result, depth=0):
    with os.scandir(fd) as entries:
        for entry in entries:
            if len(result) >= LIMIT:
                break
            meta = entry.stat(follow_symlinks=False)
            path = prefix + entry.name
            if stat.S_ISREG(meta.st_mode):
                result.append(dict(path=path, size=meta.st_size, mtime=meta.st_mtime_ns // 1000000))
            elif depth < 4 and stat.S_ISDIR(meta.st_mode):
                child = os.open(entry.name, DIRECTORY, dir_fd=fd)
                try:
                    walk(child, path + "/", result, depth + 1)
                finally:
                    os.close(child)


action, path = sys.argv[1:]
parts = path.split("/")
if parts[:2] != ["", "workspace"] or any(p in ("", ".", "..") for p in parts[2:]):
    raise ValueError("invalid path")
parts = parts[2:]
# Both launchers pin cwd to the active workspace before dropping into this helper.
root = os.open(".", DIRECTORY)
if action == "list":
    files = []
    try:
        walk(directory(root, parts), "", files)
    except FileNotFoundError:
        pass
    print(json.dumps(files))
elif parts and action in ("read", "write"):
    parent = directory(root, parts[:-1], action == "write")
    flags = os.O_NOFOLLOW | os.O_NONBLOCK
    flags |= os.O_RDONLY if action == "read" else os.O_WRONLY | os.O_CREAT
    fd = os.open(parts[-1], flags, 0o600, dir_fd=parent)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        raise ValueError("not a regular file")
    if action == "read":
        with os.fdopen(fd, "rb") as src:
            shutil.copyfileobj(src, sys.stdout.buffer)
    else:
        os.ftruncate(fd, 0)
        with os.fdopen(fd, "wb") as dst:
            shutil.copyfileobj(sys.stdin.buffer, dst)
else:
    raise ValueError("invalid operation")
