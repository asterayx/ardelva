import csv
from io import TextIOWrapper
from zipfile import ZipFile
from decimal import Decimal
import re

NOTICE = """US Department of Agriculture, Agricultural Research Service. FoodData Central.
https://fdc.nal.usda.gov/api-guide/  CC0 1.0 https://creativecommons.org/publicdomain/zero/1.0/
食品營養成分資料集，衛生福利部食品藥物管理署，政府資料開放授權條款第 1 版
https://data.gov.tw/dataset/8543  https://data.gov.tw/license
國網中心 2020-02-06 CSV 快照。整理列名、保留原值及版本。"""


def rows(path, name):
    with ZipFile(path) as z:
        (entry,) = [p for p in z.namelist() if p.split("/")[-1] == name + ".csv"]
        with TextIOWrapper(z.open(entry), encoding="utf-8-sig", newline="") as f:
            yield from csv.DictReader(f)


def measured(s):
    if not s or not re.fullmatch(r"[+-]?\d+(?:\.\d+)?(?:[Ee][+-]?\d+)?", s):
        return None
    return format(Decimal(s), ".6f")


def convert(pkg, raw):
    sources = {"foundation": "foundation_food", "legacy": "sr_legacy_food", "survey": "survey_fndds_food"}

    def read(k, name):
        return rows(raw / (k + ".zip"), name)

    foods = {}
    categories = []
    nutrients = {}
    units = {}
    diet = {r["fdc_id"]: r for r in read("survey", "survey_fndds_food")}
    for k, kind in sources.items():
        for r in read(k, "food"):
            if r["data_type"] != kind:
                continue
            key = r["fdc_id"]
            if key in foods:
                raise ValueError("duplicate food")
            cat = diet[key]["wweia_category_number"] if k == "survey" else r["food_category_id"]
            foods[key] = [k, key, r["description"], cat, r["publication_date"]]
        if k == "survey":
            categories.extend(
                [k, r["wweia_food_category"], r["wweia_food_category_description"]]
                for r in read(k, "wweia_food_category")
            )
        else:
            categories.extend([k, r["id"], r["description"]] for r in read(k, "food_category"))
        for r in read(k, "nutrient"):
            nutrients[k, r["id"]] = (r["name"], r["unit_name"])
        for r in read(k, "measure_unit"):
            units[k, r["id"]] = r["name"]
    if not set(diet) <= foods.keys() or not all(any(f[0] == k for f in foods.values()) for k in sources):
        raise ValueError("incomplete foods")
    pkg.table("Foods", "source fdcId name category published", foods.values(), unique=["fdcId"])
    pkg.table("Food Categories", "source category description", categories)
    pkg.table("Nutrients", "source nutrient name unit", ([*key, *value] for key, value in nutrients.items()))
    pkg.table("Measure Units", "source unitId description", ([*key, value] for key, value in units.items()))
    pkg.table(
        "Dietary Foods",
        "fdcId code category start end",
        (
            [key, r["food_code"], r["wweia_category_number"], r["start_date"], r["end_date"]]
            for key, r in diet.items()
        ),
    )

    def facts(portion=False):
        for k in sources:
            for r in read(k, "food_portion" if portion else "food_nutrient"):
                food = r["fdc_id"]
                if food not in foods or foods[food][0] != k:
                    continue
                base = [k, r["id"], food]
                if portion:
                    u = r["measure_unit_id"]
                    yield base + [
                        r["amount"],
                        u,
                        units.get((k, u)),
                        r["portion_description"],
                        r["modifier"],
                        measured(r["gram_weight"]),
                        r["gram_weight"],
                    ]
                else:
                    n = r["nutrient_id"]
                    name, unit = nutrients.get((k, n), (None, None))
                    yield base + [
                        n,
                        name,
                        unit,
                        measured(r["amount"]),
                        r["amount"],
                        r["derivation_id"],
                        r["footnote"],
                    ]

    pkg.table(
        "Food Composition",
        "source factId fdcId nutrient name unit per100:6 raw derivation footnote",
        facts(),
        indexes=[["fdcId", "nutrient"]],
    )
    pkg.table(
        "Food Portions",
        "source portionId fdcId amount unitId unit description modifier grams:6 raw",
        facts(True),
        indexes=[["fdcId"]],
    )

    def taiwan():
        for r in rows(raw / "taiwan.zip", "20_2"):
            yield [
                r[k]
                for k in "整合編號 樣品名稱 俗名 食品分類 內容物描述 廢棄率 分析項分類 分析項 含量單位 每100克含量".split()
            ] + [measured(r["每100克含量"]), r["每單位重"], r["每單位重含量"]]

    pkg.table(
        "Chinese Food Composition",
        "foodId food aliases category preparation waste groupName nutrient unit raw per100:6 portion portionValue",
        taiwan(),
        indexes=[["foodId", "nutrient"]],
    )
    pkg.note(
        "Data Dictionary.md",
        """# 食品重量、单位和来源

Foods 包括 Foundation Foods 2026-10-29 的全部 foundation_food、SR Legacy 2018-04 及 FNDDS 2024-10-31。实验采购与样本不是独立食物。按 source 加 fdcId 对照成分、份量，按 source 加 nutrient 对照单位。不可重复加总不同测定法的能量。食品分类按各版本解释。描述中的生熟、加工状态及部位是食品身份的一部分。

Food Portions 的 grams 是整条描述份量的克重，amount 不一定为 1。可食克数乘每百克含量再除以 100。缺失、痕量与 0 不同。数值列六位小数，原值见 raw。台湾资料单独保留品名、俗名、废弃率及原始份量，2020 年快照不代表当前配方。不要跨地区直接合并同名食品。

饮食分析只用于个人记录，疾病、用药和特殊医疗饮食需咨询合格专业人员。""",
    )
    return NOTICE
