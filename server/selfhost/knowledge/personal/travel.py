"""Offline gazetteer and selected main-namespace Wikivoyage editions."""

import bz2, csv, json, re
from pathlib import Path
from zipfile import ZipFile
from xml.etree import ElementTree as ET
from tempfile import TemporaryFile


def geography(pkg, raw):
    def rows(file):
        with (raw / file).open() as f:
            for line in f:
                if line.strip() and not line.startswith("#"):
                    yield line.rstrip("\r\n").split("\t")

    pkg.table(
        "Countries",
        "country iso3 name capital population:i continent currency languages geo_id:i",
        ((v[0], v[1], v[4], v[5], v[7], v[8], v[10], v[15], v[16]) for v in rows("countryInfo.txt")),
        unique=["country"],
    )
    pkg.table(
        "Administrative Regions",
        "level:i code name ascii_name geo_id:i",
        (
            (level, *r)
            for level, path in enumerate(["admin1CodesASCII.txt", "admin2Codes.txt"], 1)
            for r in rows(path)
        ),
        indexes=[["code"]],
    )
    zones = rows("timeZones.txt")
    header = next(zones)
    pkg.table("Time Zones", "country zone january:2 july:2 standard:2", zones, indexes=[["zone"]])
    city_ids = set()

    def cities():
        with ZipFile(raw / "cities500.zip") as z, z.open("cities500.txt") as f:
            for line in f:
                v = line.decode().rstrip("\r\n").split("\t")
                city_ids.add(v[0])
                yield (v[0], v[1], v[2], v[4], v[5], v[7], v[8], v[10], v[11], v[14], v[17], v[18])

    pkg.table(
        "Cities",
        "geo_id:i name ascii_name latitude:6 longitude:6 feature country admin1 admin2 population:i zone modified:d",
        cities(),
        unique=["geo_id"],
        indexes=[["name"], ["country", "admin1"]],
    )

    def aliases():
        with ZipFile(raw / "historic.zip") as z, z.open("alternateNamesV2.txt") as f:
            for line in f:
                v = line.rstrip(b"\r\n").split(b"\t")
                if (
                    len(v) >= 8
                    and v[1].decode() in city_ids
                    and (v[7] == b"1" or v[2] in (b"zh", b"zh-CN", b"zh-Hant", b"en", b""))
                ):
                    fields = [x.decode() for x in v] + ["", ""]
                    yield fields[1], fields[3], fields[2], int(v[7] == b"1"), fields[8], fields[9]

    pkg.table(
        "Geographic Names",
        "geo_id:i alias language historic:i since until",
        aliases(),
        indexes=[["alias"], ["geo_id"]],
    )
    return (
        "GeoNames, https://www.geonames.org/ · CC BY 4.0 https://creativecommons.org/licenses/by/4.0/ · cities500 and associated historical and selected language aliases. Time zone snapshot "
        + " / ".join(header)
    )


def heritage(raw):
    for name, url in json.loads((Path(__file__).parent / "P10/sources.json").read_text()).items():
        if not name.startswith("Q"):
            continue
        code = name[:-5]
        item = json.loads((raw / name).read_text())["entities"][code]
        names = item["labels"]
        ids = [
            v["mainsnak"]["datavalue"]["value"]
            for v in item["claims"].get("P757", [])
            if v["rank"] != "deprecated" and v["mainsnak"]["snaktype"] == "value"
        ]
        yield (
            code,
            names["en"]["value"],
            names.get("zh", {}).get("value"),
            item["descriptions"]["en"]["value"],
            ",".join(ids),
            item["lastrevid"],
            url,
        )


def markdown(source, poi):
    """Keep visible captions, listings and prose, discarding non-text transclusions."""
    text = re.sub(r"<!--.*?-->|<ref\b[^>]*(?:/>|>.*?</ref>)", "", source, flags=re.S | re.I)
    text = re.sub(r"\[\[(?:File|Image|Category|文件|檔案|分类|分類):[^\n]*?\]\]", "", text, flags=re.I)
    text = re.sub(r"\[\[([^\[\]|]+)(?:\|([^\[\]]+))?\]\]", lambda m: m[2] or m[1], text)

    def template(m):
        name, *args = m[1].split("|")
        kind = name.strip().lower()
        if kind in (
            "see",
            "do",
            "listing",
            "景点",
            "景點",
            "看",
            "观光",
            "觀光",
            "活动",
            "活動",
            "go",
            "eat",
            "drink",
            "buy",
            "sleep",
        ):
            info = {k.strip().lower(): v.strip() for a in args for k, _, v in [a.partition("=")] if _}
            place = info.get("name") or info.get("名称") or info.get("名稱")
            if place:
                desc = info.get("content", "")
                if kind not in ("eat", "drink", "buy", "sleep", "go"):
                    poi(
                        place, kind, info.get("lat", ""), info.get("long", ""), info.get("wikidata", ""), desc
                    )
                return (
                    "**"
                    + place
                    + "** "
                    + " · ".join(x for x in [info.get("alt"), info.get("address"), desc] if x)
                )
        if (
            kind
            in ("lang", "convert", "nowrap", "listing name", "station", "marker", "rint", "routebox", "wy")
            and args
        ):
            return " ".join(x for x in args if "=" not in x)
        return ""

    for _ in range(5):
        if "{{" not in text:
            break
        text = re.sub(r"\{\{([^{}]*)\}\}", template, text)
    text = re.sub(r"^(={2,6})\s*(.*?)\s*\1[ \t]*$", lambda m: "#" * len(m[1]) + " " + m[2], text, flags=re.M)
    text = re.sub(r"\[(https?://[^\s\]]+) ([^\]\n]+)\]", r"[\2](\1)", text)
    text = re.sub(r"<[^>\n]+>", "", text).replace("'''", "**").replace("''", "*")
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def guides(pkg, raw, writer):
    from .classics import parts

    for lang in ("zh", "en"):
        with bz2.open(raw / (lang + ".bz2")) as f:
            pages = ET.iterparse(f, events=("start", "end"))
            root = next(pages)[1]
            for event, page in pages:
                if event != "end" or not page.tag.endswith("}page"):
                    continue
                root.clear()
                if page.findtext("{*}ns") != "0" or page.find("{*}redirect") is not None:
                    continue
                title = page.findtext("{*}title")
                rev = page.find("{*}revision")
                source = rev.findtext("{*}text") or ""
                if title in ("Main Page", "首页", "首頁") or re.search(
                    r"\{\{(?:disambig|消歧义|消歧義)", source, re.I
                ):
                    continue
                seq = rev.findtext("{*}id")
                url = f"https://{lang}.wikivoyage.org/w/index.php?oldid={seq}"
                listings = []
                text = markdown(source, lambda *args: listings.append(args))
                if len(text) < 80:
                    continue
                for place, kind, lat, lon, qid, desc in listings:
                    writer.writerow([lang, title, seq, place, kind, lat, lon, qid, desc[:2000], url])
                doc = f"# {title}\n\n[Wikivoyage contributors]({url}) · CC BY-SA 4.0\n\n{text}"
                if title in (
                    "Beijing",
                    "Shanghai",
                    "London",
                    "Tokyo",
                    "Paris",
                    "杭州",
                    "北京",
                    "上海",
                    "伦敦",
                    "巴黎",
                    "東京",
                    "东京",
                    "台北",
                    "臺北",
                    "京都",
                    "Kyoto",
                    "Singapore",
                    "Singapore/Marina Bay",
                    "新加坡",
                ):
                    pkg.note(f"Guides/{lang}-{seq}.md", doc)
                for i, chunk in parts(doc):
                    yield lang, title, seq, rev.findtext("{*}timestamp"), i, chunk, url


def unesco(raw):
    """Primary-keyed site list, independent of Wikidata property coverage."""
    from html import unescape
    import math

    meta = json.loads((raw / "rights.json").read_text())["metas"]["default"]
    if (
        meta["license"] != "CC BY-SA 4.0"
        or meta["license_url"].rstrip("/") != "https://creativecommons.org/licenses/by-sa/4.0"
    ):
        raise ValueError("review UNESCO terms")
    sites = json.loads((raw / "whc.json").read_text())

    def plain(value):
        return unescape(re.sub(r"<[^>]+>", "", value or "")).strip()

    seen = set()
    for row in sites:
        code = row["id_no"]
        if not code.isdecimal() or code in seen or row["category"] not in ("Cultural", "Mixed", "Natural"):
            raise ValueError("invalid or duplicate World Heritage record")
        seen.add(code)
        point = row["geo_point_2d"]
        coords = []
        for key, limit in (("lat", 90), ("lon", 180)):
            if point is None:
                coords.append(None)
                continue
            v = point[key]
            if not math.isfinite(v) or abs(v) > limit:
                raise ValueError("invalid coordinates")
            coords.append(format(v, ".7f"))
        yield (
            code,
            plain(row["name_en"]),
            plain(row["name_zh"]),
            row["category"],
            row["date_inscribed"],
            ", ".join(row["iso_codes"] or []),
            ", ".join(row["states_names"] or []),
            row["region"],
            row["criteria_txt"],
            *coords,
            plain(row["short_description_en"]),
            plain(row["short_description_zh"]),
            meta["modified"],
            "https://whc.unesco.org/en/list/" + code + "/",
        )


def convert(pkg, raw):
    with TemporaryFile(mode="w+", newline="") as f:
        pkg.table(
            "Guides",
            "lang title revision:i timestamp part:i markdown url",
            guides(pkg, raw, csv.writer(f)),
            indexes=[["title", "lang", "part"]],
        )
        f.seek(0)
        pkg.table(
            "Places of Interest",
            "lang title revision:i place kind latitude longitude wikidata excerpt url",
            csv.reader(f),
            indexes=[["title", "lang"], ["place"]],
        )
    pkg.table("Cultural Heritage", "entity name chinese description unesco_id revision:i url", heritage(raw))
    pkg.table(
        "World Heritage",
        "unesco_id name chinese category inscribed:i countries states region criteria latitude:7 longitude:7 summary summary_zh modified url",
        unesco(raw),
        unique=["unesco_id"],
        indexes=[["name"], ["chinese"], ["category", "inscribed"]],
    )
    return (
        geography(pkg, raw)
        + "\nUNESCO World Heritage Centre, World Heritage List (WHC001), https://data.unesco.org/explore/dataset/whc001/ · CC BY-SA 4.0 https://creativecommons.org/licenses/by-sa/4.0/ · selected metadata and bilingual summaries, markup stripped and coordinates rounded. No images or endorsement. Adapted fields under the same license."
        + "\nWikivoyage contributors, revision links and attribution in Guides and Places of Interest. Selected articles converted to Markdown, templates simplified, listing extracts. CC BY-SA 4.0 https://creativecommons.org/licenses/by-sa/4.0/ · https://en.wikivoyage.org/wiki/Wikivoyage:Copyleft\nWikidata contributors · CC0 1.0 https://creativecommons.org/publicdomain/zero/1.0/ · selected labels, descriptions and P757 identifiers."
    )
