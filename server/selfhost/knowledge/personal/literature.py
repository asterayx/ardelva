"""Original readings are primary. No normalization or authorship inference."""

from collections import Counter
import json, re
from zipfile import ZipFile
from .classics import volumes, parts, KR
from install import sha

COLLECTIONS = {
    r"全唐诗/poet\.tang\.\d+\.json": ("全唐詩", "唐"),
    r"全唐诗/poet\.song\.\d+\.json": ("全宋詩", "宋"),
    r"宋词/ci\.song\.\d+\.json": ("全宋詞", "宋"),
    r"元曲/yuanqu.json": ("元曲", "元"),
    r"诗经/shijing.json": ("詩經", "先秦"),
    r"楚辞/chuci.json": ("楚辭", "先秦至漢"),
}


def literature(pkg, raw, urls):
    index = []

    def texts():
        for code, title, edition, vol, juan, s in volumes(raw, urls):
            index.append((code, title, edition, vol, juan, len(s), urls[code + ".zip"]))
            for i, body in parts(s):
                yield vol, i, body

    pkg.table("Classical Texts", "volume part:i body", texts(), indexes=[["volume", "part"]])
    titles = {}
    for code, title, edition, vol, *_ in index:
        titles.setdefault(code, (title, edition))
    if not 200 <= len(titles) <= 500 or len({r[3] for r in index}) != len(index):
        raise ValueError("check book count or volume collisions")
    for code, (title, edition) in titles.items():
        pkg.note(
            f"Works/{code}.md",
            f"# {title} · {edition}\n\n[{code}]({urls[code + '.zip']}) · Classical Texts 按 volume、part 顺读。\n\n"
            + "\n".join(f"- {r[3]} · {r[4]}" for r in index if r[0] == code),
        )
    pkg.table(
        "Classical Works Index",
        "work title edition volume juan characters:i source",
        index,
        indexes=[["title"]],
    )
    authors, counts, periods = Counter(), Counter(), Counter()
    seen = {}
    with ZipFile(raw / "poetry.zip") as z:
        base = z.namelist()[0].split("/")[0] + "/"
        license = z.read(base + "LICENSE").decode()

        def poems():
            for f in sorted(z.namelist()):
                path = f.removeprefix(base)
                for pattern, (collection, dynasty) in COLLECTIONS.items():
                    if not re.fullmatch(pattern, path):
                        continue
                    for seq, item in enumerate(json.loads(z.read(f)), 1):
                        author = item.get("author") or ""
                        title = item.get("title") or item.get("rhythmic")
                        body = "\n".join(item.get("paragraphs") or item.get("content") or [])
                        if not body.strip():
                            continue
                        work = f"{path}#{seq}"
                        original = seen.setdefault(sha(body), work)
                        authors[dynasty, author] += 1
                        counts[collection, dynasty] += 1
                        periods[dynasty] += 1
                        for i, text in parts(body):
                            yield (
                                work,
                                i,
                                collection,
                                dynasty,
                                author,
                                title,
                                item.get("chapter"),
                                item.get("section"),
                                text,
                                path,
                                original if original != work else "",
                            )

        pkg.table(
            "Poems",
            "work part:i collection dynasty author title chapter section body source duplicate_of",
            poems(),
            indexes=[["author", "title"], ["title"]],
        )
        if len(counts) != 6:
            raise ValueError("missing poetry collection")
        for path in ["四书五经/daxue", "四书五经/zhongyong", "四书五经/mengzi", "论语/lunyu"]:
            data = json.loads(z.read(base + path + ".json"))
            if isinstance(data, dict):
                data = [data]
            pkg.note(
                "Confucian/" + path.split("/")[-1] + ".md",
                "# "
                + path
                + "\n\n"
                + "\n\n".join("## " + c["chapter"] + "\n\n" + "\n\n".join(c["paragraphs"]) for c in data),
            )
    pkg.table("Authors", "dynasty author works:i", [(d, a, n) for (d, a), n in authors.items() if a])
    pkg.table("Poetry Collections", "collection dynasty works:i", [(c, d, n) for (c, d), n in counts.items()])
    pkg.table("Dynasties", "dynasty works:i", periods.items())
    header = []

    def dictionary():
        with ZipFile(raw / "cedict.zip") as z, z.open("cedict_ts.u8") as stream:
            for i, line in enumerate(stream, 1):
                line = line.decode().strip()
                if line.startswith("#"):
                    header.append(line)
                elif line:
                    m = re.fullmatch(r"(\S+) (\S+) \[(.*?)\] /(.+)/", line)
                    if not m:
                        raise ValueError(f"cedict line {i}")
                    yield i, *m.groups()

    pkg.table(
        "Dictionary",
        "line:i traditional simplified pinyin gloss",
        dictionary(),
        indexes=[["traditional"], ["simplified"]],
    )
    return (
        KR
        + "\n\nchinese-poetry/chinese-poetry · historical works and anthology data, selected and split into records.\n"
        + license
        + "\nCC-CEDICT contributors, segmented fields under same terms.\n"
        + "\n".join(header)
    )
