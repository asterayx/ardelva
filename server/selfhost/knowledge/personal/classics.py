"""Edition-preserving ancient texts and derived lookup tables."""

import json
import re
from pathlib import Path
from urllib.parse import urljoin
from zipfile import ZipFile
from bs4 import BeautifulSoup
from .P08 import run as yi
from .P08.editions import TRANSCRIPTIONS, scans, transcription

SA = "CC BY-SA 4.0 https://creativecommons.org/licenses/by-sa/4.0/"
KR = (
    "漢籍リポジトリ Kanseki Repository https://www.kanripo.org/ · "
    + SA
    + "\nSource files, revisions and contributors via Provenance and https://github.com/kanripo. Selection, transcription layout and derived tables under the same terms. No endorsement."
)


def parts(s, n=2900):
    for i in range(0, len(s), n):
        yield i // n + 1, s[i : i + n]


def volumes(raw, urls):
    for name, url in urls.items():
        if not name.startswith("KR"):
            continue
        with ZipFile(raw / name) as z:
            if z.comment.decode() != url.split("/")[-1]:
                raise ValueError(name + " revision")
            for path in sorted(x for x in z.namelist() if x.endswith(".txt")):
                s = z.read(path).decode()

                def prop(key):
                    m = re.search(key + r"[ \t]+([^\n]+)", s[:1600])
                    return m[1].strip() if m else ""

                yield (
                    name[:-4],
                    prop("TITLE:") or name[:-4],
                    prop("BASEEDITION"),
                    Path(path).stem,
                    prop("JUAN"),
                    s,
                )


def clean(s):
    return re.sub(r"^#.*?$|<pb:[^>]+>|¶|\s+", "", s, flags=re.M)


def forest(s, vol):
    bodies = re.split(r"^　+[^　\s]{1,3}之第.*$", s, flags=re.M)[1:]
    for body in bodies:
        labels = list(re.finditer(r"^([^　\s]{1,3})　", body, re.M))
        names = [m[1].translate(str.maketrans("㢲兊剥兑㤗暌", "巽兌剝兌泰睽")) for m in labels]
        if len(names) != 64:
            raise ValueError(vol)
        for i, m in enumerate(labels):
            end = labels[i + 1].start() if i < 63 else len(body)
            verse = clean(body[m.end() : end]).split("焦氏易林卷")[0]
            if not verse:
                raise ValueError(vol)
            yield (
                yi.NAMES.index(names[0]) + 1,
                yi.NAMES.index(names[i]) + 1,
                vol,
                i + 1,
                m[1],
                verse,
                "duplicate heading" if names.count(names[i]) > 1 else "",
            )


def divination(pkg, raw, urls):
    index, hexes, lines, special, verses, cases = [], [], [], [], [], []
    sections = []
    for code, title, edition, vol, juan, s in volumes(raw, urls):
        if code == "KR1a0062":
            for match in re.finditer(r"^　+(本圖書第一|原卦畫第二|明蓍策第三|考變占第四)¶", s, re.M):
                file = f"Texts/{code}/{vol}-{match.start() // 115000 + 1}.md"
                sections.append(f"- [[{file}|{juan} · {match[1]}]]")
        index.append((code, title, edition, vol, juan, urls[code + ".zip"]))
        for i, body in parts(s, 115000):
            pkg.note(f"Texts/{code}/{vol}-{i}.md", f"# {title} · {vol} · {edition}\n\n~~~text\n{body}\n~~~")
        if code == "KR3g0029":
            verses.extend(forest(s, vol))
        if code != "KR1a0001" or len(hexes) >= 64:
            continue
        text = clean(s)
        pair = re.search(r"(.)下(.)上", text[:42])
        k = len(hexes)
        if "".join(pair.groups()) != yi.PAIRS[k]:
            raise ValueError(vol)
        opening = re.split("《彖|《象|初[六九]", text[pair.end() :])[0]
        hexes.append((k + 1, yi.NAMES[k], yi.HEX[k], *pair.groups(), opening, vol))
        found = {}
        for label, verse in re.findall(
            r"(初[六九]|[六九][二三四五]|上[九六]|用[九六])[：、，](.+?)(?=《[象彖文]|(?:初[六九]|[六九][二三四五]|上[九六]|用[九六])[：、，]|$)",
            text,
        ):
            found.setdefault(label, verse)
        for i, (label, verse) in enumerate(found.items(), 1):
            if label.startswith("用"):
                special.append((k + 1, label, verse, vol))
            else:
                lines.append((k + 1, i, label, verse, vol))
    for name, url in urls.items():
        if not name.startswith("wiki"):
            continue
        page = BeautifulSoup((raw / name).read_text(), "html.parser")
        title = page.title.get_text().split(" - ")[0]
        ref = urljoin(url, page.select_one("#t-permalink a")["href"])
        article = max(page.select(".mw-parser-output"), key=lambda n: len(n.text))
        for el in article.select(".mw-editsection,style,script"):
            el.decompose()
        body = article.get_text("\n", strip=True)
        if re.fullmatch(r"wiki11-[1-7]\.html", name):
            number = "〇一二三四五六七"[int(name[7])]
            if len(body) < 10000 or f"《周易外傳》卷{number}終" not in body:
                raise ValueError("missing volume ending " + name)
        if name == "wiki12-0.html" and "《周易內傳例》終" not in body:
            raise ValueError("missing appendix ending")
        index.append((name.split("-")[0], title, "維基文庫", name[:-5], title, ref))
        for i, text in parts(body, 115000):
            pkg.note(f"Texts/{name[:-5]}-{i}.md", f"# {title}\n\n[維基文庫貢獻者]({ref}) · {SA}\n\n{text}")
        if name == "wiki4-0.html":
            paras = [p.get_text(strip=True) for p in article.select("p")]
            for i, p in enumerate(paras):
                if re.search(
                    r"[子丑寅卯辰巳午未申酉戌亥]月[甲乙丙丁戊己庚辛壬癸][子丑寅卯辰巳午未申酉戌亥]日.{0,40}占",
                    p,
                ):
                    cases.append((i + 1, p[:2500], "\n".join(paras[i + 1 : i + 3])[:1500], ref))
    if (len(hexes), len(lines), len(special), len(verses), len({v[:2] for v in verses})) != (
        64,
        384,
        2,
        4096,
        4095,
    ):
        raise ValueError("check edition coverage")
    if len(sections) != 4:
        raise ValueError("check 易學啟蒙通釋 edition")
    readings = []
    for code, (title, author, _) in TRANSCRIPTIONS.items():
        name = code + ".txt"
        for number, (label, body) in enumerate(transcription(code, (raw / name).read_bytes())):
            volume = f"{code}-{number}"
            path = f"Texts/{code}/{volume}.md"
            index.append((code, title, "shushubook 整理本", volume, label, urls[name]))
            readings.append(f"- [[{path}|{title} · {label}]]")
            pkg.note(
                path,
                f"# {title} · {label} · 清 · {author}\n\n[整理本来源]({urls[name]})\n\n~~~text\n{body}\n~~~",
            )
    pkg.note(
        "Editions.md",
        "\n".join(
            [
                "# 易学古籍核读索引",
                "",
                "## 朱熹《易學啟蒙》",
                "胡方平《易學啟蒙通釋》所载四篇，含注文。按下列篇题在卷内检索。",
                *sections,
                "",
                "## 王夫之",
                *[f"- [[Texts/wiki11-{i}-1.md|周易外傳 · 卷{i}]]" for i in range(1, 8)],
                "- [[Texts/wiki12-0-1.md|周易內傳發例]]",
                "",
                "## 清代占筮整理本",
                "全文按所列电子底本收录，仅转换编码和换行。未与历代刊本逐字校勘。另有维基文库卷前资料。",
                *readings,
                "",
                "## 逐册影印本",
                "以下链接指向 Internet Archive 馆藏。未收录影像和机器识别文本，页码按 PDF 页序。请在授权范围内查阅。",
                *[
                    f"- [{title} · 第{volume}冊]({viewer}) · {author} · {pages} 页"
                    for _, title, author, volume, pages, _, viewer, _ in scans()
                ],
                "",
                "## 版本缺口",
                "未收录独立版《易學啟蒙》。",
            ]
        ),
    )
    pkg.table(
        "Facsimiles",
        "identifier title author volume:i pages:i sha256 viewer pdf",
        scans(),
        unique=["identifier"],
        indexes=[["title", "volume"]],
    )
    pkg.table("Commentaries", "work title edition volume juan url", index)
    pkg.table(
        "Trigrams",
        "number:i name bits element",
        ((i, t, yi.BITS[t], yi.ELEM[t]) for i, t in enumerate(yi.T, 1)),
    )
    pkg.table("Hexagrams", "number:i name bits lower_trigram upper_trigram opening volume", hexes)
    pkg.table("Lines", "hexagram:i position:i label verse volume", lines)
    pkg.table("Special Lines", "hexagram:i label verse volume", special)
    pkg.table(
        "Changes",
        "original:i changed:i moving",
        (
            (a, b, ",".join(str(j + 1) for j in range(6) if x[j] != y[j]))
            for a, x in enumerate(yi.HEX, 1)
            for b, y in enumerate(yi.HEX, 1)
        ),
    )
    pkg.table("Forest", "original:i changed:i volume sequence:i heading verse warning", verses)
    pkg.table("Najia", "trigram inner_triple outer_triple", [(k, v[:4], v[4:]) for k, v in yi.NA.items()])
    pkg.table(
        "Palaces", "number:i palace rank shi:i ying:i", ((i, *yi.palace(b)) for i, b in enumerate(yi.HEX, 1))
    )
    pkg.table("Sexagenary", "number:i label", enumerate(yi.CYCLE, 1))
    pkg.table(
        "Elements",
        "element generates controls",
        ((e, yi.ELEMENTS[(i + 1) % 5], yi.ELEMENTS[(i + 2) % 5]) for i, e in enumerate(yi.ELEMENTS)),
    )
    pkg.table("Cases", "paragraph:i excerpt following source", cases)
    pkg.table(
        "Rules",
        "method rule reference",
        [
            ("周易", "乾坤六爻皆變另查用九用六", "KR1a0001_001, KR1a0001_002"),
            ("八宮", "由本宮依次變初至五爻，再退四變遊魂，內卦全變歸魂", "京氏易傳 KR3g0030"),
            ("梅花兩數", "先天序，上下各以八除，和以六除取動爻", "梅花易數 wiki6-1"),
            ("易林", "本卦定位篇，之卦查題簽。艮之小過重出，艮之小畜缺題，不補配", "KR3g0029"),
        ],
    )
    return (
        KR
        + "\n《易隐》曹九锡、《卜筮正宗》王洪绪辑 · 清代原文按公版收录。电子整理本来自 kentang2017/shushubook，"
        + "来源见 Provenance.md。仅转换编码、换行并分卷。未见单独的现代整理授权，不将上述 CC 许可延伸至该版本。"
        + "\nFacsimiles · bibliographic data and checksums only. Linked scans are excluded from this license and distribution."
        + "\nChinese Wikisource contributors 維基文庫 (per-volume permanent links in Commentaries), formatting and paragraph extraction · "
        + SA
    )


def convert(pkg, raw):
    urls = json.loads((Path(__file__).parent / pkg.id / "sources.json").read_text())
    if pkg.id == "P08":
        return divination(pkg, raw, urls)
    from .literature import literature

    return literature(pkg, raw, urls)
