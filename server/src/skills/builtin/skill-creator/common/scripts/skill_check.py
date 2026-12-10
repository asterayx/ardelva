#!/usr/bin/env python3
"""Check an Ardelva skill folder and package it as a zip for Settings -> Skills -> Upload zip.

Usage (from /workspace, the run_python working directory):
    python3 skills/<skill-creator folder>/scripts/skill_check.py check drafts/<skill>
    python3 skills/<skill-creator folder>/scripts/skill_check.py pack drafts/<skill> [--out output]

check  prints errors (the skill will not work) and warnings (it works, but probably not as intended).
pack   runs the same check, then writes <out>/<skill folder>.zip with the folder at the top level,
       which is the layout Ardelva's zip import expects. Exit code 1 when there are errors.

The limits mirror server/src/skills/index.ts: what the system prompt shows of a description, how much
of SKILL.md skill_load returns, and the per-skill file count and size caps on import.
"""
import argparse
import os
import py_compile
import re
import sys
import tempfile
import zipfile
from pathlib import Path

MAX_DESCRIPTION = 1024          # longer descriptions are cut on import
PROMPT_DESCRIPTION = 600        # the system prompt shows only this much of each description
MAX_SKILL_MD = 60_000           # skill_load returns at most this many characters of SKILL.md
MAX_FILES = 300                 # files per skill
MAX_BYTES = 50 * 1024 * 1024    # bytes per skill
EXCLUDE_DIRS = {"__pycache__", "node_modules", ".git"}
EXCLUDE_NAMES = {".DS_Store", "Thumbs.db"}
ROOT_EXCLUDE_DIRS = {"evals"}   # test prompts and notes stay out of the package
BAD_NAME_CHARS = re.compile(r'[\x00-\x1f<>:"|?*\\/]')
# relative paths SKILL.md points at, e.g. scripts/build.py, references/guide.md, examples/a.md
PATH_REF = re.compile(r"(?<![\w/.\-])((?:scripts|references|examples|assets|templates)/[\w./\-一-鿿]+)")
WIKI_LINK = re.compile(r"!?\[\[([^\]|#]+)")
FENCE = re.compile(r"^(```|~~~)[^\n]*\n[\s\S]*?^\1[ \t]*$", re.M)
INSTALL = re.compile(r"^\s*[!%]?(?:pip3?|python3? -m pip|npm|apt(?:-get)?) +(?:i|install)\b", re.M)


def code_blocks(md: str) -> str:
    return "\n".join(m.group(0) for m in FENCE.finditer(md))


def prose(md: str) -> str:
    """SKILL.md without fenced and inline code (a Python list like [["a", 1]] is not a link)."""
    return re.sub(r"`[^`\n]*`", "", FENCE.sub("", md))


def parse_header(md: str):
    """Same rules as parseSkillHeader in the server: a --- block with name: and description:."""
    m = re.match(r"^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)", md)
    if not m:
        return None
    lines = m.group(1).splitlines()
    fields = {}
    i = 0
    while i < len(lines):
        km = re.match(r"^([A-Za-z_][\w-]*):[ \t]*(.*)$", lines[i])
        if not km:
            i += 1
            continue
        key, v = km.group(1), km.group(2).strip()
        if re.match(r"^[>|][+-]?$", v):
            folded = v.startswith(">")
            block = []
            while i + 1 < len(lines) and (re.match(r"^\s", lines[i + 1]) or lines[i + 1].strip() == ""):
                i += 1
                block.append(lines[i].strip())
            v = " ".join(b for b in block if b) if folded else "\n".join(block).strip()
        else:
            while i + 1 < len(lines) and re.match(r"^\s+\S", lines[i + 1]) and not re.match(r"^\s*[A-Za-z_][\w-]*:", lines[i + 1]):
                i += 1
                v += " " + lines[i].strip()
            if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
                v = v[1:-1]
        fields[key] = v
        i += 1
    return fields, md[m.end():]


def included(root: Path):
    for dirpath, dirnames, filenames in os.walk(root):
        rel_dir = Path(dirpath).relative_to(root)
        dirnames[:] = sorted(d for d in dirnames if d not in EXCLUDE_DIRS and not d.startswith(".")
                             and not (rel_dir == Path(".") and d in ROOT_EXCLUDE_DIRS))
        for f in sorted(filenames):
            if f in EXCLUDE_NAMES or f.endswith(".pyc") or f.startswith("."):
                continue
            yield Path(dirpath) / f


def check(root: Path):
    errors, warnings, notes = [], [], []
    if not root.is_dir():
        return [f"{root} is not a folder"], [], []
    md_path = next((p for p in root.iterdir() if p.is_file() and p.name.upper() == "SKILL.MD"), None)
    if md_path is None:
        return [f"no SKILL.md directly inside {root}"], [], []
    md = md_path.read_text(encoding="utf-8", errors="replace")
    parsed = parse_header(md)
    if parsed is None:
        errors.append("SKILL.md must start with a header block: a line '---', then 'name: ...' and 'description: ...', then '---'")
        fields, body = {}, md
    else:
        fields, body = parsed
        name = fields.get("name", "").strip()
        desc = re.sub(r"\s+", " ", fields.get("description", "")).strip()
        if not name:
            errors.append("header has no name")
        elif BAD_NAME_CHARS.search(name) or name.startswith("."):
            warnings.append(f"name {name!r} has characters a folder name cannot use; they become '-' on import")
        elif len(name) > 64:
            warnings.append(f"name is {len(name)} characters; keep it short (it is the folder name and what skill_load is called with)")
        if not desc:
            errors.append("header has no description: without it the assistant never knows when to use the skill")
        elif len(desc) > MAX_DESCRIPTION:
            errors.append(f"description is {len(desc)} characters; the limit is {MAX_DESCRIPTION} (the rest is cut off)")
        elif len(desc) > PROMPT_DESCRIPTION:
            warnings.append(f"description is {len(desc)} characters; the system prompt shows only the first {PROMPT_DESCRIPTION}, so put the 'when to use' part first")
        elif len(desc) < 60:
            warnings.append("description is very short; say what the skill does AND when to use it (typical requests, file types, keywords)")
        notes.append(f"name: {name}")
        notes.append(f"description: {len(desc)} characters")
    if len(md) > MAX_SKILL_MD:
        warnings.append(f"SKILL.md is {len(md)} characters; skill_load returns only the first {MAX_SKILL_MD}. Move detail into references/ files")
    if len(body.splitlines()) > 500:
        warnings.append(f"SKILL.md body has {len(body.splitlines())} lines; over ~500 lines, split detail into references/ files and say when to read each")

    files = list(included(root))
    size = sum(p.stat().st_size for p in files)
    if len(files) > MAX_FILES:
        errors.append(f"{len(files)} files; a skill can have at most {MAX_FILES}")
    if size > MAX_BYTES:
        errors.append(f"{size / 1024 / 1024:.1f} MB; a skill can be at most {MAX_BYTES // 1024 // 1024} MB")
    notes.append(f"{len(files)} files, {size / 1024:.0f} KB")

    have = {p.relative_to(root).as_posix() for p in files}
    for ref in sorted(set(PATH_REF.findall(md))):
        ref = ref.rstrip(".,;:)")
        if ref not in have and not any(h.startswith(ref.rstrip("/") + "/") for h in have):
            warnings.append(f"SKILL.md mentions {ref}, which is not in the folder")
    for p in files:
        rel = p.relative_to(root).as_posix()
        if p.suffix == ".py":
            try:
                with tempfile.TemporaryDirectory() as tmp:
                    py_compile.compile(str(p), cfile=os.path.join(tmp, "x.pyc"), doraise=True)
            except py_compile.PyCompileError as e:
                errors.append(f"{rel} does not compile: {e.msg.strip().splitlines()[-1]}")
            text = p.read_text(encoding="utf-8", errors="replace")
            if INSTALL.search(text) or re.search(r"subprocess.*[\"' ]pip[\"' ]", text):
                warnings.append(f"{rel} installs packages; the sandbox has no network and cannot pip install")
    if INSTALL.search(code_blocks(md)):
        warnings.append("SKILL.md asks to install packages; the sandbox has no network and cannot install anything")

    links = sorted({l.strip() for l in WIKI_LINK.findall(prose(md)) if l.strip()})
    if links:
        notes.append("knowledge-base links (resolved when the skill is loaded; make sure these pages or files exist in the notes): "
                     + ", ".join(f"[[{l}]]" for l in links))
    return errors, warnings, notes


def report(root: Path) -> bool:
    errors, warnings, notes = check(root)
    for n in notes:
        print(f"  {n}")
    for w in warnings:
        print(f"WARNING: {w}")
    for e in errors:
        print(f"ERROR: {e}")
    print("OK" if not errors else f"{len(errors)} error(s)")
    return not errors


def pack(root: Path, out: Path) -> Path | None:
    if not report(root):
        return None
    out.mkdir(parents=True, exist_ok=True)
    folder = root.resolve().name
    target = out / f"{folder}.zip"
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as z:
        for p in included(root):
            z.write(p, f"{folder}/{p.relative_to(root).as_posix()}")
    print(f"packed {target} ({target.stat().st_size / 1024:.0f} KB)")
    return target


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command", choices=["check", "pack"])
    ap.add_argument("folder", help="the skill folder (the one that contains SKILL.md)")
    ap.add_argument("--out", default="output", help="where pack writes the zip (default output/, which is sent to the user)")
    a = ap.parse_args()
    root = Path(a.folder)
    ok = report(root) if a.command == "check" else pack(root, Path(a.out)) is not None
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
