"""Release gate for offline documents, local navigation and analytical snapshots."""

import json
import re
from collections import Counter
from offline import PREFIX, prose, profiles, heritage
from reading import literature, rows, PARTS, join_parts, has_verse
from stage import sheets

WIKI = re.compile(r"\[\[([^\]|\n]+)(?:\|[^\]\n]*)?\]\]")
TEXT = {"Text", "Texts", "Guides", "Company Profiles", "世界遗产", "Confucian"}


def check_table(folder, t):
    schema = t["schema"]
    columns = [x["name"] for x in schema["columns"] if "multiply" not in x and "original" not in x]
    count = 0
    for sheet in sheets(folder / t["file"], len(columns)):
        if next(sheet, None) != columns:
            raise ValueError("header " + t["file"])
        for row in sheet:
            if len(row) != len(columns):
                raise ValueError("width " + t["file"])
            count += 1
    if not count or schema["count"] != count:
        raise ValueError("row count " + t["file"])
    return count


def inspect_note(path, text, prefix, names):
    if not text.strip() or len(text.encode("utf-16-le")) > 500000:
        raise ValueError("empty or oversized note " + path)
    if re.search(
        r"!\[[^\]\n]*\]\(\s*<?(?:https?:)?//|<(?:img|iframe|embed)\b[^>]*\bsrc=[\"']?(?:https?:)?//",
        text,
        re.I,
    ):
        raise ValueError("remote embed " + path)
    targets = []
    for ref in WIKI.findall(text):
        target = ref.split("#")[0]
        if target.startswith(prefix):
            target = target[len(prefix) :]
        elif not target.startswith(("Skills/", "Templates/")):
            raise ValueError("non-local target " + ref)
        if target not in names:
            raise ValueError("broken link " + path + " -> " + ref)
        targets.append(target)
    for view in re.findall(r"(?ms)^```view\n(.+?)\n```", text):
        table = json.loads(view)["source"]["tableId"]
        if not table.startswith(prefix) or table[len(prefix) :] not in names:
            raise ValueError("missing local table " + table)
    return targets


def coverage(key, docs, tables):
    # Review changes to the reading inventory separately from changes in
    # attribution, index pages, and references. A moved link stub cannot
    # silently replace a chapter.
    minimum = {
        "M01": 3924,
        "M02": 17,
        "M03": 18,
        "M04": 21,
        "M06": 9,
        "M07": 243,
        "M08": 14,
        "M09": 472,
        "M10": 158,
        "P08": 252,
        "T02": 10,
        "P10": 60,
    }
    required = {
        "M03": 1,
        "M06": 1,
        "T01": 1,
        "T02": 3,
        "T03": 1,
        "T04": 3,
        "P08": 14,
        "P09": 7,
        "P10": 9,
        "P11": 8,
    }
    if docs < minimum.get(key, 0) or tables < required.get(key, 0):
        raise ValueError("offline coverage regression " + key)


def audit(folder):
    m = json.loads((folder / "manifest.yaml").read_text())
    key = m["id"]
    print("Checking", key, flush=True)
    if m.get("offline_reading") != 1:
        raise ValueError("requires local reading edition " + key)
    tables = {t["name"]: check_table(folder, t) for t in m["tables"]}
    names = set(m["files"]) | set(tables)
    graph, docs, counts = {}, set(), Counter()
    for path in sorted(m["files"]):
        if not path.endswith(".md"):
            continue
        text = (folder / path).read_text()
        graph[path] = inspect_note(path, text, PREFIX[key], names)
        section = path.split("/")[0]
        if section in TEXT and path != "Texts/wiki11-0-1.md":
            if len(prose(text)) < 75:
                raise ValueError("missing offline body " + path)
            docs.add(path)
            counts[section] += 1
        if section in PARTS.values() or re.fullmatch(r"(诗词曲赋/[^/]+/|辞典/)\d+.md", path):
            docs.add(path)
            counts[section] += 1
        if path == "来源附录.md":
            counts["appendix"] = len(re.findall(r"(?m)^## Texts?/", text))
    seen, todo = set(), ["README.md"]
    while todo:
        name = todo.pop()
        if name not in seen:
            seen.add(name)
            todo.extend(graph.get(name, []))
    missing = (docs | set(tables)) - seen
    if missing or not (docs or tables) or (key.startswith("M") and not docs):
        raise ValueError("missing local reading path " + key + str(sorted(missing)[:3]))

    coverage(key, len(docs), len(tables))
    # Independently rederive the reading edition from all local rows, including
    # continuation records. Reject clipped text, missing volumes and stale catalogues.
    generated = set()

    def compare(path, text):
        if path in generated or path not in seen or (folder / path).read_text() != text.strip() + "\n":
            raise ValueError("inconsistent reading page " + path)
        generated.add(path)

    if key == "P09":
        intro = literature(folder, compare)
        if intro not in (folder / "README.md").read_text() or counts["Confucian"] != 4:
            raise ValueError("incomplete literature edition")
        counts["books"] = sum(p.startswith("Works/") for p in generated)
        for row in join_parts(folder, "Poems", "work"):
            counts["poems" if has_verse(row["body"]) else "missing_poems"] += 1
        counts["volumes"] = sum(p.endswith("-01.md") and p.split("/")[0] in PARTS.values() for p in generated)
        if (
            counts["books"] < 232
            or counts["poems"] < 343983
            or counts["volumes"] < 3498
            or {p for p in graph if p.startswith("Works/")} - generated
        ):
            raise ValueError("literature coverage regression")
    if key == "T02":
        profiles(folder, lambda p, t: f"[[{PREFIX[key]}{p}|{t}]]", compare)
    if key == "P10":
        heritage(folder, lambda p, t: f"[[{PREFIX[key]}{p}|{t}]]", compare)
        counts["no_summary"] = sum(
            not (r["summary"] or r["summary_zh"]) for r in rows(folder, "World Heritage")
        )
    return dict(
        category=m["category"],
        markdown=len(graph),
        reading_pages=len(docs),
        counts=dict(counts),
        links=sum(map(len, graph.values())),
        tables=tables,
        rows=sum(tables.values()),
    )
