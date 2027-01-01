"""Literal citation check and formal meter scan. No inferred historical readings."""

import json, re, sys


def calculate(data):
    text = data["text"]
    lines = [re.sub(r"[\s「」『』“”‘’、《》：；…]", "", s) for s in re.split(r"[，。！？,!?；;\n]", text)]
    lines = list(filter(None, lines))
    if not lines:
        raise ValueError("no text")
    result = {"lengths": [len(x) for x in lines], "endings": [x[-1] for x in lines]}
    if "quote" in data:
        if not data["quote"]:
            raise ValueError("empty quote")
        result["offset"] = text.find(data["quote"])
    if "tones" in data or "pattern" in data:
        bad = []
        if not len(data["tones"]) == len(data["pattern"]) == len(lines):
            raise ValueError("line count")
        for i, (line, tones, pattern) in enumerate(zip(lines, data["tones"], data["pattern"]), 1):
            if (
                not len(tones) == len(pattern) == len(line)
                or set(tones) - set("平仄")
                or set(pattern) - set("平仄中")
            ):
                raise ValueError("supply verified tones and pattern")
            bad.extend([i, j] for j, (a, b) in enumerate(zip(tones, pattern), 1) if b != "中" and a != b)
        result["mismatches"] = bad
    return result


if __name__ == "__main__":
    print(json.dumps(calculate(json.load(sys.stdin)), ensure_ascii=False))
