"""Offline reading edition. No network, model, database writes or changes to analytical rows."""

import argparse
import json
import re
import shutil
from collections import defaultdict
from pathlib import Path
from install import HERE, checked, digest, encode
from reading import label, literature, rows

CATALOG = json.loads((HERE / "../../src/org/knowledgeCatalog.json").read_text())
PREFIX = {
    s["id"]: c["id"] + ". " + c["name"] + "/" + s["id"] + "/"
    for c in CATALOG["categories"]
    for s in CATALOG["sources"]
    if c["id"] == s["category"]
}


def write(folder, name, content):
    if any(x in ("", ".", "..") for x in name.split("/")) or "\\" in name:
        raise ValueError("invalid path " + name)
    path = folder / name
    text = content.strip() + "\n"
    if len(text.encode("utf-16-le")) > 490000 or len(name) > 180 or "\x00" in text:
        raise ValueError("oversize or invalid reading page " + name)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf8", newline="\n")


def prose(text):
    # Count letters after stripping headings, source footers, links and site template syntax.
    text = text.split("\nSource · ")[0]
    text = re.sub(
        r"(?s)<!--.*?-->|\{\{[<%].*?[>%]\}\}|\[\[.*?\]\]|!?\[[^\]]*?\]\([^)]*?\)|https?://[^\s]+|<[^>\n]+>",
        " ",
        text,
    )
    text = re.sub(r"(?m)^\s*(?:#+|~~~|```|\[.*?\]:).*$", "", text)
    return re.sub(r"[^a-zA-Z\u3400-\u9fff]", "", text)


def profiles(folder, link, emit):
    facts = defaultdict(lambda: defaultdict(list))
    for r in rows(folder, "Financial Facts"):
        facts[r["ticker"]][r["fiscalYear"], r["form"]].append(r["accession"])
    for company in rows(folder, "Companies"):
        name = company["ticker"]
        data = facts[name]
        if not data:
            raise ValueError("Missing financial facts " + name)
        lines = [
            f"# {company['name']} · {name}",
            f"SEC 注册号 CIK {company['cik']}",
            "按财年和申报表类型汇总本地 XBRL 事实。申报份数按 accession 去重，修订申报单独计数。"
            "事实行包含不同期间、单位和维度，不能直接相加。这些数据不包含申报书全文。",
            link("Financial Facts", "查阅本地事实表") + "，按 ticker 筛选 " + name + "。",
            "| 财年 | 表格 | 申报份数 | 事实行 |\n|---|---|---:|---:|\n"
            + "\n".join(
                f"| {year} | {form} | {len(set(ids))} | {len(ids)} |"
                for (year, form), ids in sorted(data.items())
            ),
            "来源 " + company["source"],
        ]
        emit("Company Profiles/" + name + ".md", "\n\n".join(lines))


def heritage(folder, link, emit):
    records = list(rows(folder, "World Heritage"))
    for i in range(0, len(records), 30):
        page = records[i : i + 30]
        lines = [f"# 世界遗产 · {i + 1}–{i + len(page)}", link("README.md", "返回地理与旅行")]
        for r in page:
            lines.extend(
                [
                    "## " + " · ".join(filter(None, [r["chinese"], r["name"]])),
                    f"编号 {r['unesco_id']} · {r['states']} · {r['region']} · {r['category']} · "
                    f"{r['inscribed']} · {r['criteria']} · {r['latitude']}, {r['longitude']}",
                    "\n\n".join(filter(None, [r["summary_zh"], r["summary"]]))
                    or "底本无简介，仅收录名录资料。",
                    "来源 " + r["url"],
                ]
            )
        emit(f"世界遗产/{i // 30 + 1:03}.md", "\n\n".join(lines))


def other(folder, source, link, emit):
    if source == "T02":
        profiles(folder, link, emit)
    if source == "P10":
        heritage(folder, link, emit)
    if source == "P08":
        name = "Editions.md"
        emit(name, (folder / name).read_text().replace("[[Texts/", "[[" + PREFIX[source] + "Texts/"))
        name = "Texts/wiki11-0-1.md"
        emit(
            name,
            (folder / name).read_text()
            + "\n"
            + "\n".join("- " + link(f"Texts/wiki11-{i}-1.md", f"卷{i}") for i in range(1, 8)),
        )
    docs = []
    extra = []
    prefix = PREFIX[source]
    for directory in ("Text", "Texts", "Guides", "Company Profiles", "世界遗产"):
        for f in sorted((folder / directory).rglob("*.md")):
            path = f.relative_to(folder).as_posix()
            text = f.read_text()
            if path == "Texts/wiki11-0-1.md":
                continue
            if len(prose(text)) < 75:
                if directory not in ("Text", "Texts"):
                    raise ValueError("Missing body " + path)
                extra.append("## " + path + "\n\n" + text)
                f.unlink()
                continue
            docs.append((path, text.splitlines()[0].lstrip("# ").strip() or f.stem))
    if extra:
        emit("来源附录.md", "# 原站导航、短条目和卷首元数据（不计入正文）\n\n" + "\n\n".join(extra))
    if source.startswith("M"):
        # Preserve original labels when a site cross-reference has no bundled destination.
        def resolve(m):
            target = m[1].split("#")[0]
            if target.startswith(prefix) and (folder / target[len(prefix) :]).is_file():
                return m[0]
            return m[2] or target

        for f in folder.rglob("*.md"):
            old = f.read_text()
            text = re.sub(r"\[\[([^|\]]+)(?:\|([^\]]*))?\]\]", resolve, old)
            if text != old:
                emit(f.relative_to(folder).as_posix(), text)
    intro = ["## 本地阅读"]
    if docs:
        for i in range(0, len(docs), 80):
            part = docs[i : i + 80]
            title = f"{i + 1}–{i + len(part)} · {part[0][1][:42]} 至 {part[-1][1][:42]}"
            listing = "\n".join("- " + link(p, t) for p, t in part)
            if len(docs) <= 80:
                intro.append(listing)
            else:
                path = f"目录/{i // 80 + 1:03}.md"
                emit(path, "# " + title + "\n\n" + link("README.md", "总目录") + "\n\n" + listing)
                intro.append("- " + link(path, title))
    if extra:
        intro.append(link("来源附录.md", f"短条目与底本说明 · {len(extra)} 项，未计入全文"))
    if source == "P08":
        intro.append(link("Editions.md", "易学古籍核读索引") + "。Facsimiles 仅含影印本书目，不含扫描页。")
    if source.startswith("T") or source == "P11":
        intro.append(
            "本地数据集可按下方表名打开。按数据字典核对字段和单位，分析视图使用本地快照。"
            + ("SEC 申报书原件不在本包内。" if source in ("T02", "T03") else "")
        )
        intro.extend(
            "- " + link(f.name, f.stem)
            for f in sorted(folder.glob("*.md"))
            if f.name not in {"README.md", "SOURCES.md", "ATTRIBUTION.md"}
        )
    return "\n\n".join(intro)


def render(folder, source, tables):
    prefix = PREFIX[source]

    def link(path, text):
        return "[[" + prefix + path + "|" + label(text) + "]]"

    def emit(name, text):
        write(folder, name, text)

    if source == "P09":
        intro = literature(folder, emit)
    else:
        intro = other(folder, source, link, emit)
    if tables:
        intro += "\n\n## 本地分析表\n\n" + "\n".join(
            f"- {link(t['name'], t['name'])} · {t['schema']['count']:,} 行" for t in tables
        )
    header, _, provenance = (folder / "README.md").read_text().partition("\n")
    emit("README.md", header + "\n\n" + intro + "\n\n## 来源与使用说明\n\n" + provenance.strip())


def upgrade(path, out, approved):
    previous, m = checked(path, approved)
    if m.get("offline_reading"):
        raise ValueError("Use a pre-reading edition")
    target = out / m["id"]
    shutil.copytree(path, target)
    render(target, m["id"], m["tables"])
    m["offline_reading"] = 1
    m["files"] = {
        f.relative_to(target).as_posix(): digest(f)
        for f in target.rglob("*")
        if f.is_file() and f.name != "manifest.yaml"
    }
    if "package_bytes" in m:
        m["package_bytes"] = sum((target / f).stat().st_size for f in m["files"])
    manifest = target / "manifest.yaml"
    manifest.write_text(encode(m) + "\n")
    version = digest(manifest)
    # This candidate cannot be installed until its digest passes independent
    # review and is pinned in the trusted approval file.
    target.rename(out / (m["id"] + "-" + version[:16]))
    print(m["id"], previous, version, flush=True)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("out", type=Path)
    cli.add_argument("paths", nargs="+", type=Path)
    args = cli.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    for path in args.paths:
        upgrade(path, args.out, json.loads((HERE / "approved.json").read_text()))
