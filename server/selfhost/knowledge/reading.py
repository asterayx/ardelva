"""Derive local reading pages from the same pinned rows as the analytical snapshots."""

import csv
import re
from collections import defaultdict
from itertools import groupby

PARTS = {"1": "经部", "2": "史部", "3": "子部", "4": "集部"}
PREFIX = "09. Chinese Literature/P09/"


def rows(folder, table):
    with (folder / (table + ".csv")).open(encoding="utf8", newline="") as f:
        yield from csv.DictReader(f)


def join_parts(folder, table, key):
    for name, records in groupby(rows(folder, table), key=lambda r: r[key]):
        first, pieces = None, []
        for i, row in enumerate(records, 1):
            if int(row["part"]) != i or not row["body"]:
                raise ValueError(f"{table}: missing text or part for {name}")
            if first is None:
                first = row
            pieces.append(row["body"])
        first["body"] = "".join(pieces)
        yield first


def label(text):
    return re.sub(r"[\[\]|#\r\n]", " ", text).strip()


def link(path, text):
    return f"[[{PREFIX}{path}|{label(text)}]]"


def pages(text, size=36000):
    while len(text) > size:
        split = text.rfind("\n", size // 2, size)
        if split < 0:
            split = size
        yield text[:split]
        text = text[split:].lstrip("\n")
    if text:
        yield text


def reading_text(source):
    # Only remove editorial control lines and page markers. Original rows remain unmodified.
    text = re.sub(r"(?m)^#(?:\+| |$).*?$|<pb:[^>]*>|¶", "", source)
    text = re.sub(r"(?m)^\*+ +", "### ", text)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    return text if re.search(r"[\u3400-\u9fff]", text) else ""


def sequence(emit, home, title, entries):
    index = []
    for i, (path, caption, body) in enumerate(entries):
        nav = [link(home, title)]
        if i:
            nav.append(link(entries[i - 1][0], "上一篇"))
        if i + 1 < len(entries):
            nav.append(link(entries[i + 1][0], "下一篇"))
        line = "　·　".join(nav)
        emit(path, f"# {caption}\n\n{line}\n\n{body}\n\n---\n\n{line}")
        index.append("- " + link(path, caption))
    return "\n".join(index)


def books(folder, emit):
    home = "古籍目录.md"
    library = defaultdict(list)
    volumes = iter(join_parts(folder, "Classical Texts", "volume"))
    missing, seen = [], set()
    for code, group in groupby(rows(folder, "Classical Works Index"), key=lambda r: r["work"]):
        entries, absent = [], []
        for row in group:
            vol = row["volume"]
            raw = next(volumes)
            if vol in seen or raw["volume"] != vol or len(raw["body"]) != int(row["characters"]):
                raise ValueError("Volume index mismatch " + vol)
            seen.add(vol)
            text = reading_text(raw["body"])
            section = PARTS[code[2]]
            title, edition = row["title"], row["edition"]
            if not text:
                absent.append(vol)
                missing.append(vol)
                continue
            name = re.sub(r'[/\\:*?"<>|#\[\]]', "·", title).strip()
            chunks = list(pages(text))
            for n, chunk in enumerate(chunks, 1):
                suffix = f" · {n}/{len(chunks)}" if len(chunks) > 1 else ""
                caption = f"{title} · {row['juan'] or vol} · {edition}{suffix}"
                path = f"{section}/{name} {code}/{vol}-{n:02}.md"
                entries.append((path, caption, f"底本卷标 {vol} · 作者信息以卷首原署为准。\n\n{chunk}"))
        if not entries:
            raise ValueError("No local text " + code)
        book = f"Works/{code}.md"
        index = sequence(emit, book, title + "目录", entries)
        note = f"# {title} · {edition}\n\n" + link(home, section + " · 古籍目录")
        note += f"\n\n汉籍库 {code} · 原卷的页标、题记与校勘标记保存在分析表 Classical Texts。\n\n{index}"
        if absent:
            note += "\n\n底本仅有元数据，未列为正文：" + "、".join(absent)
        emit(book, note)
        library[section].append("- " + link(book, f"{title} · {edition} · {code}"))
    if next(volumes, None) is not None:
        raise ValueError("Unindexed volume")
    emit(
        home,
        "# 古籍目录\n\n"
        + link("README.md", "返回中国古典文学")
        + "\n\n"
        + "\n\n".join("## " + k + "\n\n" + "\n".join(v) for k, v in library.items()),
    )
    return missing


def has_verse(body):
    return bool(re.search(r"[\u3400-\u9fff\U00020000-\U000323af]", body))


def poetry(folder, emit):
    home = "诗词曲赋.md"
    collections, missing = [], []
    for name, group in groupby(join_parts(folder, "Poems", "work"), key=lambda r: r["collection"]):
        # Stable ordering keeps an author's source order, including variant attributions.
        works = []
        for row in group:
            if has_verse(row["body"]):
                works.append(row)
            else:
                missing.append(
                    "- " + row["work"] + " · " + label(row["title"] or "无题") + " · " + row["author"]
                )
        works.sort(key=lambda r: r["author"])
        entries, authors, items, length = [], defaultdict(list), [], 0
        contents = f"诗词曲赋/{name}/目录.md"

        def flush():
            nonlocal items, length
            number = len(entries) + 1
            path = f"诗词曲赋/{name}/{number:04}.md"
            caption = f"{name} · 第 {number} 册 · {items[0][0]} 至 {items[-1][0]}"
            entries.append((path, caption, "\n\n".join(s for _, s in items)))
            for key in dict.fromkeys(k for k, _ in items):
                authors[key].append((number, path))
            items, length = [], 0

        for r in works:
            key = label(r["author"] or r["chapter"] or r["section"] or "未署名")
            title = label(r["title"] or r["body"][:16])
            attr = " · ".join(
                filter(None, [name, r["dynasty"], r["author"] or "未署名", r["chapter"], r["section"]])
            )
            body = r["body"].replace("\n", "  \n")
            text = f"## {title}\n\n{attr} · 原序 {r['work'].rsplit('#', 1)[1]} · {r['source'].rsplit('/', 1)[-1]}\n\n{body}"
            if items and (length + len(text) > 31000 or len(items) >= 200):
                flush()
            items.append((key, text))
            length += len(text)
        if items:
            flush()
        listing = sequence(emit, contents, name + "目录", entries)
        # Split the author concordance too. Avoid a single multi-megabyte index.
        lines = []
        for author, refs in authors.items():
            lines.append("- " + author + "　" + "、".join(link(p, str(i)) for i, p in refs))
        links = []
        for i in range(0, len(lines), 350):
            page = f"诗词曲赋/{name}/索引-{i // 350 + 1:03}.md"
            bounds = (
                lines[i].split("　")[0][2:] + " 至 " + lines[min(i + 349, len(lines) - 1)].split("　")[0][2:]
            )
            links.append("- " + link(page, bounds))
            emit(
                page,
                f"# {name} · 作者与篇章索引\n\n"
                + link(contents, "分册目录")
                + "\n\n"
                + "\n".join(lines[i : i + 350]),
            )
        emit(
            contents,
            f"# {name} · {len(works):,} 篇\n\n"
            + link(home, "诗词曲赋")
            + "\n\n## 作者与篇章索引\n\n"
            + "\n".join(links)
            + "\n\n## 分册\n\n"
            + listing,
        )
        collections.append("- " + link(contents, f"{name} · {len(works):,} 篇 · {len(entries)} 册"))
    limits = ""
    if missing:
        limits = "\n\n" + link("诗词底本说明.md", f"{len(missing)} 条底本仅有标点或缺字符号，未计入可读篇数")
        emit(
            "诗词底本说明.md",
            "# 诗词缺文记录\n\n"
            + link(home, "诗词曲赋")
            + "\n\n以 Poems 表的 work 字段核对原记录。\n\n"
            + "\n".join(missing),
        )
    emit(
        home,
        "# 诗词曲赋\n\n"
        + link("README.md", "返回中国古典文学")
        + "\n\n依原署分册。同名、异署、重出均保留。按册内原文件名与原序可回查 Poems 表。\n\n"
        + "\n".join(collections)
        + limits,
    )


def literature(folder, emit):
    missing = books(folder, emit)
    poetry(folder, emit)
    home = "辞典/目录.md"
    entries, lines = [], []
    path = first = last = ""
    for i, row in enumerate(rows(folder, "Dictionary")):
        if not i % 500:
            if lines:
                entries.append((path, first + " 至 " + last, "\n\n".join(lines)))
            path, first, lines = f"辞典/{i // 500 + 1:03}.md", row["traditional"], []
        last = row["traditional"]
        lines.append(f"**{last} · {row['simplified']}**　{row['pinyin']}　{row['gloss']}")
    if lines:
        entries.append((path, first + " 至 " + last, "\n\n".join(lines)))
    emit(
        home,
        "# CC-CEDICT · 辞典\n\n"
        + link("README.md", "中国古典文学")
        + "\n\nCC-CEDICT 贡献者 · CC BY-SA 4.0 · 按原序分册。\n\n"
        + sequence(emit, home, "辞典目录", entries),
    )
    four = "　·　".join(
        link("Confucian/" + k + ".md", v)
        for k, v in [("daxue", "大学"), ("zhongyong", "中庸"), ("lunyu", "论语"), ("mengzi", "孟子")]
    )
    return (
        "## 四书\n\n"
        + four
        + "\n\n## 经史子集\n\n"
        + link("古籍目录.md", "按经、史、子、集及底本选书")
        + "\n\n## 诗词与辞典\n\n"
        + link("诗词曲赋.md", "诗经、楚辞、全唐诗、全宋诗、全宋词、元曲")
        + "　·　"
        + link(home, "汉英辞典")
        + "\n\n## 底本说明\n\n阅读层整理分页与排版，保留异文。分析层可核对原始分段、原页标及出处。"
        "以下底本文件没有正文，不计入可读卷：" + "、".join(missing) + "。"
    )
