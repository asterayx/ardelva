"""Bottom line first. JSON input, no networking or persistence."""

import json, sys, secrets
from datetime import date

T = "乾兌離震巽坎艮坤"
BITS = dict(zip(T, "111 110 101 100 011 010 001 000".split()))
ELEM = dict(zip(T, "金金火木木水土土"))
NAMES = "乾 坤 屯 蒙 需 訟 師 比 小畜 履 泰 否 同人 大有 謙 豫 隨 蠱 臨 觀 噬嗑 賁 剝 復 无妄 大畜 頤 大過 坎 離 咸 恒 遯 大壯 晉 明夷 家人 睽 蹇 解 損 益 夬 姤 萃 升 困 井 革 鼎 震 艮 漸 歸妹 豐 旅 巽 兌 渙 節 中孚 小過 既濟 未濟".split()
PAIRS = "乾乾 坤坤 震坎 坎艮 乾坎 坎乾 坎坤 坤坎 乾巽 兌乾 乾坤 坤乾 離乾 乾離 艮坤 坤震 震兌 巽艮 兌坤 坤巽 震離 離艮 坤艮 震坤 震乾 乾艮 震艮 巽兌 坎坎 離離 艮兌 巽震 艮乾 乾震 坤離 離坤 離巽 兌離 艮坎 坎震 兌艮 震巽 乾兌 巽乾 坤兌 巽坤 坎兌 巽坎 離兌 巽離 震震 艮艮 艮巽 兌震 離震 艮離 巽巽 兌兌 坎巽 兌坎 兌巽 艮震 離坎 坎離".split()
HEX = [BITS[l] + BITS[u] for l, u in PAIRS]
STEMS = "甲乙丙丁戊己庚辛壬癸"
BRANCH = "子丑寅卯辰巳午未申酉戌亥"
CYCLE = [STEMS[i % 10] + BRANCH[i % 12] for i in range(60)]
NA = dict(
    zip(
        T,
        "甲子寅辰壬午申戌 丁巳卯丑丁亥酉未 己卯丑亥己酉未巳 庚子寅辰庚午申戌 辛丑亥酉辛未巳卯 戊寅辰午戊申戌子 丙辰午申丙戌子寅 乙未巳卯癸丑亥酉".split(),
    )
)
ELEMENTS = "木火土金水"


def change(bits, moving):
    return "".join(str(1 - int(v)) if i in moving else v for i, v in enumerate(bits, 1))


def palace(bits):
    for t in T:
        b = BITS[t] * 2
        for step, m in enumerate(([], [1], [2], [3], [4], [5], [4], [1, 2, 3])):
            b = change(b, m)
            if b == bits:
                shi = [6, 1, 2, 3, 4, 5, 4, 3][step]
                return (
                    t,
                    ["本宮", "一世", "二世", "三世", "四世", "五世", "遊魂", "歸魂"][step],
                    shi,
                    (shi + 2) % 6 + 1,
                )
    raise ValueError(bits)


def najia(bits):
    lo, hi = PAIRS[HEX.index(bits)]
    p, rank, shi, ying = palace(bits)
    chart = []
    for i in range(6):
        s = NA[lo][:4] if i < 3 else NA[hi][4:]
        branch = s[1 + i % 3]
        elem = "水土木木土火火土金金土水"[BRANCH.index(branch)]
        relation = ["兄弟", "子孫", "妻財", "官鬼", "父母"][
            (ELEMENTS.index(elem) - ELEMENTS.index(ELEM[p])) % 5
        ]
        chart.append([i + 1, s[0] + branch, elem, relation])
    return dict(palace=p, rank=rank, shi=shi, ying=ying, chart=chart)


def identify(bits):
    k = HEX.index(bits)
    return dict(number=k + 1, name=NAMES[k], bits=bits)


def calculate(data):
    mode = data["mode"]
    if mode == "meihua":
        a, b = data["numbers"]
        if any(type(v) != int or v < 1 for v in [a, b]):
            raise ValueError("two positive integers")
        top, low = T[(a - 1) % 8], T[(b - 1) % 8]
        bits = BITS[low] + BITS[top]
        moving = [(a + b - 1) % 6 + 1]
    elif mode in ("zhouyi", "najia", "yilin"):
        values = data.get("lines")
        if data.get("cast") == "coins" and values is None:
            values = [6 + sum(secrets.randbelow(2) for _ in range(3)) for _ in range(6)]
        if (
            not isinstance(values, list)
            or len(values) != 6
            or any(type(v) != int or v not in (6, 7, 8, 9) for v in values)
        ):
            raise ValueError("six line values 6..9 required")
        bits = "".join(str(v % 2) for v in values)
        moving = [i for i, v in enumerate(values, 1) if v in (6, 9)]
    else:
        raise ValueError(mode)
    after = change(bits, moving)
    result = dict(mode=mode, original=identify(bits), moving=moving, changed=identify(after))
    if mode == "meihua":
        result.update(
            body=top if moving[0] <= 3 else low,
            use=low if moving[0] <= 3 else top,
            mutual=identify(bits[1:4] + bits[2:5]),
        )
    else:
        result["lines"] = values
    if mode == "najia":
        result.update(najia(bits))
        if data.get("date"):
            result["day"] = CYCLE[(date.fromisoformat(data["date"]) - date(2000, 1, 7)).days % 60]
        if data.get("day"):
            if "day" in result and data["day"] != result["day"]:
                raise ValueError("conflicting day")
            result["day"] = data["day"]
        if "day" in result:
            start = (10 - 2 * (CYCLE.index(result["day"]) // 10)) % 12
            result["empty"] = BRANCH[start : start + 2]
    if mode == "zhouyi" and len(moving) == 6 and bits in ("111111", "000000"):
        result["special"] = "用九" if bits[0] == "1" else "用六"
    return result


if __name__ == "__main__":
    print(json.dumps(calculate(json.load(sys.stdin)), ensure_ascii=False))
