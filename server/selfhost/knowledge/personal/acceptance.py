"""Read-only member checks. Only import local, reviewed code. Never execute fetched notes."""

import hashlib
from decimal import Decimal
from .P08.editions import TRANSCRIPTIONS
from .P08.run import calculate as yi
from .P09.run import calculate as scan
from .P10.run import calculate as trip
from .P11.run import calculate as meal
from .skills import CONFIG
from . import ROOT


def scenarios(items, read, query, filters):
    def rows(table, **keys):
        return query(table, kind="rows", filters=filters(**keys))["rows"]

    def one(table, **keys):
        (row,) = rows(table, **keys)
        return row

    for code, tasks in CONFIG.items():
        script = (ROOT / code / "run.py").read_text().strip()
        for task in tasks.splitlines():
            slug, name, template, table, _ = task.split("|")
            folder = "Skills/" + code.lower() + "-" + slug + "/"
            assert name in read(folder + "SKILL.md")
            assert script == read(folder + "scripts/run.py").strip()
            assert read(folder + "references.md")
            assert read(folder + "template.md") == read(f"Templates/{code}/{template}.md")
            assert any("/" + code + "/" in t and t.endswith("/" + table) for t in items)
    for code, (title, _, expected) in TRANSCRIPTIONS.items():
        bodies = []
        for i in range(9 if code == "yiyin" else 1):
            volume = f"{code}-{i}"
            entry = one("Commentaries", volume=volume)
            assert entry["title"] == title and entry["work"] == code
            doc = read(f"Texts/{code}/{volume}.md")
            assert entry["url"] in doc and doc.rstrip().endswith("\n~~~")
            bodies.append(doc.split("~~~text\n", 1)[1].rsplit("\n~~~", 1)[0])
        # Reconstruct the pinned UTF-16LE file including BOM, tabs and final blank lines.
        original = ("\ufeff" + "".join(bodies).replace("\n", "\r\n")).encode("utf-16-le")
        assert hashlib.sha256(original).hexdigest() == expected
    for i, ch in enumerate("一二三四五六七", 1):
        assert "oldid=" in one("Commentaries", volume=f"wiki11-{i}")["url"]
        assert f"《周易外傳》卷{ch}終" in read(f"Texts/wiki11-{i}-1.md")
    assert "《周易內傳例》終" in read("Texts/wiki12-0-1.md")
    for i, headings in enumerate([("本圖書第一", "原卦畫第二"), ("明蓍策第三", "考變占第四")], 1):
        volume = read(f"Texts/KR1a0062/KR1a0062_00{i}-1.md")
        assert all(h in volume for h in headings)
    pages = 0
    for title, count in [("周易內傳", 11), ("卜筮全書", 9)]:
        books = rows("Facsimiles", title=title)
        assert sorted(int(b["volume"]) for b in books) == list(range(1, count + 1))
        pages += sum(int(b["pages"]) for b in books)
    assert pages == 1977
    # 08. Read a line, verify a full change, cast by numbers, check a dated chart, flag an ambiguous reading.
    assert one("Lines", hexagram=1, position=1)["verse"] == "潛龍勿用。"
    result = yi(dict(mode="zhouyi", lines=[9] * 6))
    assert result["changed"]["number"] == 2 and result["special"] == one("Special Lines", hexagram=1)["label"]
    assert one("Changes", original=1, changed=2)["moving"] == "1,2,3,4,5,6"
    cast = yi(dict(mode="meihua", numbers=[8, 3]))
    assert (
        cast["moving"] == [5]
        and cast["body"] == "離"
        and one("Hexagrams", number=cast["original"]["number"])["name"] == "明夷"
    )
    chart = yi(dict(mode="najia", lines=[7] * 6, date="2024-02-10"))
    assert chart["day"] == "甲辰" and int(one("Palaces", number=1)["shi"]) == chart["shi"] == 6
    entries = rows("Forest", original=52, changed=62)
    assert (
        len(entries) == 2
        and all(e["warning"] for e in entries)
        and not rows("Forest", original=52, changed=9)
    )
    # 09. Check edition, attribution, naming evidence, meter, and a primary historical text.
    poem = one("Poems", author="李白", title="靜夜思")
    assert "牀前看月光" in poem["body"] and poem["collection"] == "全唐詩"
    assert scan(dict(text=poem["body"], quote="床前明月光"))["offset"] == -1
    song = one("Poems", title="关雎")
    assert (
        "窈窕" in song["body"]
        and song["section"] == "周南"
        and one("Dictionary", traditional="窈窕")["pinyin"] == "yao3 tiao3"
    )
    assert scan(dict(text=poem["body"]))["lengths"] == [5] * 4
    volume = "KR2a0001_100"
    assert one("Classical Works Index", volume=volume)["title"] == "史記"
    assert "黃帝" in one("Classical Texts", volume=volume, part=1)["body"]
    # 10. Locate a guide and POI, identify heritage, estimate distance, convert a meeting, total a budget.
    assert "京都" in one("Guides", lang="zh", title="京都", part=1)["markdown"]
    assert "London" in one("Guides", lang="en", title="London", part=1)["markdown"]
    assert rows("Places of Interest", title="京都", place="京都塔")
    for category, count in [("Cultural", 991), ("Mixed", 42), ("Natural", 240)]:
        assert (
            query(
                "World Heritage",
                kind="aggregate",
                metrics=[dict(id="n", fn="count")],
                filters=filters(category=category),
            )["matched"]
            == count
        )
    wall = one("World Heritage", unesco_id="438")
    assert wall["chinese"] == "长城" and wall["summary_zh"] and int(wall["inscribed"]) == 1987
    assert one("World Heritage", unesco_id="437")["category"] == "Mixed"
    assert one("Cultural Heritage", entity="Q9141")["unesco_id"] == "252"
    cities = [one("Cities", geo_id=i) for i in [1816670, 1850147]]
    assert rows("Geographic Names", geo_id=1816670, historic=1)
    assert (
        2000
        < trip(dict(mode="distance", points=[[float(c["latitude"]), float(c["longitude"])] for c in cities]))[
            "km"
        ]
        < 2200
    )
    zone = one("Time Zones", zone=cities[1]["zone"])["zone"]
    assert (
        trip(dict(mode="time", instant="2025-07-01T09:00:00+08:00", zones=[zone]))[zone]
        == "2025-07-01T10:00:00+09:00"
    )
    currency = one("Countries", country="JP")["currency"]
    assert trip(dict(mode="budget", rows=[dict(price=1800, quantity=3, currency=currency)])) == {
        "JPY": "5400"
    }
    # 11. Resolve portion, calories, unknown weight, food state and shopping requirement.
    food = one("Foods", name="Bananas, raw")["fdcId"]
    weight = one("Food Portions", fdcId=food, modifier="cup, mashed")["grams"]
    assert Decimal(weight) == 225
    fact = one("Food Composition", fdcId=food, nutrient="1008")
    row = dict(item="Energy", unit=fact["unit"], per100=fact["per100"], grams=weight)
    assert row["unit"] == "KCAL" and Decimal(meal(dict(mode="nutrients", rows=[row]))[0]["total"]) == Decimal(
        "200.25"
    )
    assert meal(dict(mode="nutrients", rows=[row, dict(row, grams=None)]))[0]["total"] is None
    tw = one("Chinese Food Composition", foodId="C01001", nutrient="熱量")
    assert "熟" in tw["preparation"] and Decimal(tw["per100"]) == 720
    assert (
        Decimal(
            meal(
                dict(
                    mode="shopping",
                    rows=[dict(item=food, unit="g", quantity=weight)],
                    stock={food + "/g": 100},
                )
            )[0]["total"]
        )
        == 125
    )
    print("Personal Intelligence member scenarios passed")
