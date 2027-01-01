"""M05 review edition. Keep the unaltered publication alongside navigable Markdown."""

import json
import re
import shutil
import subprocess
from pathlib import Path
from urllib.parse import urljoin, urlsplit

from bs4 import BeautifulSoup
from markdownify import markdownify

from install import digest

PDF_URL = "https://science.nasa.gov/wp-content/uploads/2023/04/nasa_systems_engineering_handbook_0.pdf"
PDF_SHA = "8eeb4887a4dc57a23049da7dd2ed556833cf98e214b240468d987873164ff688"
REVISION = "NASA/SP-2016-6105 Rev 2"
# This deleted www3.nasa.gov thumbnail was the first half of Table 6.6-1.
REPLACEMENT = "seh_table_6-6_1_p1.jpg"
FIGURES = json.loads(Path(__file__).with_name("nasa-figures.json").read_text())
EXTRA = {name: f"https://www.nasa.gov/general/{name}/" for name in ("references-sited", "bibliography")}
NOTICE = """NASA Systems Engineering Handbook, NASA/SP-2016-6105 Rev 2.
Internal use subject to applicable permissions. No commercial redistribution approval.
Includes the original publication, third-party references, photos and artwork.
The Markdown, indexing and local links are independent conversions. No NASA endorsement.
https://ntrs.nasa.gov/citations/20170001761
https://www.sti.nasa.gov/disclaimers/
https://www.nasa.gov/nasa-brand-center/images-and-media/"""
STARTS = (11, 13, 27, 53, 87, 123, 183, 270, 280)
TITLES = (
    "Introduction",
    "Fundamentals of Systems Engineering",
    "NASA Program/Project Life Cycle",
    "System Design Processes",
    "Product Realization",
    "Crosscutting Technical Management",
    "Appendices A–T",
    "References Cited",
    "Bibliography",
)


# Level-two titles in the official PDF are absent from chapters 5–6 of the HTML.
SUBHEADS = {
    5: (
        "Product Implementation",
        "Product Integration",
        "Product Verification",
        "Product Validation",
        "Product Transition",
    ),
    6: (
        "Technical Planning",
        "Requirements Management",
        "Interface Management",
        "Technical Risk Management",
        "Configuration Management",
        "Technical Data Management",
        "Technical Assessment",
        "Decision Analysis",
    ),
}


def article(file):
    soup = BeautifulSoup(file.read_bytes(), "html.parser")
    body = soup.select_one("main .hds-entry-content, main .entry-content")
    if body is None or len(body.get_text(strip=True)) < 1000:
        raise ValueError(f"missing NASA article: {file.name}")
    return body


def images(body):
    for image in body.select("img"):
        url = urlsplit(image["src"])
        name = Path(url.path).name
        if (
            name not in FIGURES
            or url.scheme != "https"
            or url.netloc not in ("www.nasa.gov", "www3.nasa.gov")
        ):
            raise ValueError("review changed NASA figure inventory")
        yield image, name, url._replace(query="", fragment="").geturl()


def acquire(folder, urls, fetch):
    fetch(PDF_URL, folder / "handbook.pdf")
    for key, url in (urls | EXTRA).items():
        for _, name, source in images(article(fetch(url, folder / (key + ".html")))):
            if name != REPLACEMENT:
                fetch(source, folder / name)


def pdf_text(pdf, first, last):
    return subprocess.check_output(
        ["pdftotext", "-enc", "UTF-8", "-raw", "-f", str(first), "-l", str(last), str(pdf), "-"]
    ).decode()


def catalog(pdf):
    # Use the printed index, not the sometimes abbreviated website captions.
    entries = {}
    for text in pdf_text(pdf, 5, 6).replace("‑", "-").split("\f"):
        for kind, number, title, page in re.findall(
            r"^(Figure|Table) ([\d.A-Z]+-\d+)\s+(.*?)(\d+)\s*(?=\n(?:Figure|Table) |\Z)", text, re.M | re.S
        ):
            label = kind + " " + number
            title = " ".join(title.rstrip(". \n").split())
            entries[kind[0] + number] = (label, title, int(page))
    if len(entries) != 68 or sum(key.startswith("F") for key in entries) != 46:
        raise ValueError("incomplete NASA figure and table index")
    return entries


def link(target, label, base, media):
    # Keep off-site citations. Resolve old NASA /seh/ references locally when possible.
    ref = re.fullmatch(r"(fig(?:ure)?|table)\s*([A-Z0-9.]+-\d+)", label.replace("‑", "-"), re.I)
    if ref:
        key = ref[1][0].upper() + ref[2].upper()
        if key in media:
            return "../Assets/" + media[key][0]
    url = urlsplit(urljoin(base, target))
    if url.hostname in {"nasa.gov", "www.nasa.gov"} and url.path.startswith("/seh/"):
        slug = url.path.split("/")[-1].lower()
        if slug in EXTRA:
            return "08.md" if slug == "references-sited" else "09.md"
        if slug.startswith("appendix"):
            return "07.md"
        if re.match(r"[1-6]-", slug):
            return f"0{slug[0]}.md"
    return url.geturl() if url.scheme in ("http", "https", "mailto") else ""


def build(pkg, folder, urls):
    pdf = folder / "handbook.pdf"
    if digest(pdf) != PDF_SHA:
        raise ValueError("review NASA PDF edition and printed page offsets")
    assets = pkg.folder / "Assets"
    assets.mkdir()
    shutil.copyfile(pdf, pkg.folder / "handbook.pdf")
    index = catalog(pdf)
    inputs = [pdf]
    sections = []
    sources = []
    media = {}
    seen = set()
    for key, url in (urls | EXTRA).items():
        file = folder / (key + ".html")
        inputs.append(file)
        body = article(file)
        sections.append((url, body))
        for img, name, source in images(body):
            if name in seen:
                raise ValueError("duplicate NASA image " + name)
            seen.add(name)
            ids = FIGURES[name].split(",")
            if name == REPLACEMENT:
                dest = "table-6-6-1-page-156.png"
                subprocess.run(
                    [
                        "pdftoppm",
                        "-png",
                        "-singlefile",
                        "-r",
                        "180",
                        "-f",
                        "166",
                        "-l",
                        "166",
                        str(pdf),
                        str(assets / Path(dest).stem),
                    ],
                    check=True,
                )
                source = PDF_URL + "#page=166"
            else:
                dest = name
                file = folder / name
                signature = b"\x89PNG\r\n\x1a\n" if name.endswith(".png") else b"\xff\xd8\xff"
                if not file.read_bytes().startswith(signature):
                    raise ValueError("bad NASA image: " + name)
                shutil.copyfile(file, assets / dest)
                inputs.append(file)
            for ident in ids:
                media.setdefault(ident, []).append(dest)
            sources.append(
                dict(
                    ids=ids, file="Assets/" + dest, source=source, original=img["src"], alt=img.get("alt", "")
                )
            )
    if seen != FIGURES.keys() or set(media) != set(index) | {"J-cover"}:
        raise ValueError("incomplete NASA image set")
    (pkg.folder / "images.json").write_text(json.dumps(sources, indent=2, ensure_ascii=False) + "\n")
    front = ["# Front matter", "[目录](../Guide.md) · [NASA 原版](../handbook.pdf)"]
    for page, title in [
        (2, "Cover credits"),
        (8, "Preface"),
        (9, "Acknowledgments"),
        (10, "Acknowledgments (continued)"),
    ]:
        content = pdf_text(pdf, page, page).strip()
        if not content:
            raise ValueError("missing NASA front matter")
        if page != 2:
            content = content.split("HANDBOOK", 1)[-1].strip()
        front.extend([f"## [{title}](../handbook.pdf#page={page})", content])
    pkg.note("Text/00.md", "\n\n".join(front))
    guide = [
        f"# {REVISION} · 图文版",
        "限获准的内部用途，未获商业再分发批准。正文与图表保留英文原文。NASA 未为本转换版背书。",
        "[完整原版 PDF · 297 页](handbook.pdf) · [图表索引](Text/Illustrations.md) · [图片出处](images.json)",
        "[封面及版权信息、前言与致谢](Text/00.md) · [原版目录](handbook.pdf#page=3) · [专栏索引](handbook.pdf#page=7)",
    ]
    for n, ((url, body), title, start) in enumerate(zip(sections, TITLES, STARTS, strict=True), 1):
        guide.append(f"- [{title}](Text/{n:02}.md) · [PDF {start}](handbook.pdf#page={start})")
        for tag in body.select("script, style, iframe, form, button"):
            tag.decompose()
        for heading in body.select("h1,h2,h3,h4,h5,h6"):
            num = re.match(r"\d+(?:\.\d+)+", heading.get_text(strip=True))
            heading.name = "h" + str(min(6, num[0].count(".") + 1) if num else max(2, int(heading.name[1])))
        for a in body.select("a[href]"):
            a["href"] = link(a["href"], a.get_text(strip=True), url, media)
        inserts = {}
        for img, name, _ in images(body):
            fig = img.find_parent("figure")
            caption = fig.find("figcaption")
            ids = FIGURES[name].split(",")
            dest = "table-6-6-1-page-156.png" if name == REPLACEMENT else name
            label = " / ".join(index[k][0] if k in index else "Appendix J · Title page" for k in ids)
            page = index[ids[0]][2] + 10 if ids[0] in index else 235
            part = media[ids[0]]
            if len(part) > 1:
                page += part.index(dest)
                label += f" · {part.index(dest) + 1}/{len(part)}"
            text = caption.get_text(" ", strip=True) if caption else img.get("alt", "")
            text = text or index[ids[0]][1]
            marker = f"NASAIMAGE{len(inserts):03}END"
            inserts[marker] = (
                f"\n\n![{label}](../Assets/{dest})\n\n**[{label}](../handbook.pdf#page={page})** · {text}\n\n"
            )
            fig.replace_with(marker)
        text = markdownify(str(body), heading_style="ATX", bullets="-")
        for marker, value in inserts.items():
            if text.count(marker) != 1:
                raise ValueError("lost NASA illustration")
            text = text.replace(marker, value)
        for pos, subheading in enumerate(SUBHEADS.get(n, ()), 1):
            start_of_section = f"### {n}.{pos}.1 "
            if text.count(start_of_section) != 1:
                raise ValueError("review changed NASA section headings")
            text = text.replace(start_of_section, f"## {n}.{pos} {subheading}\n\n" + start_of_section)
        text = re.sub(r"\n{3,}", "\n\n", text)
        header = f"# {title}\n\n[目录](../Guide.md) · [PDF](../handbook.pdf#page={start}) · [NASA]({url})"
        pkg.note(f"Text/{n:02}.md", header + "\n\n" + text)
    guide.extend(
        [
            "## 核对说明",
            "网页图表按原位嵌入，表 6.6-1 旧图链接失效，第一页取自原书印刷页 156。多页表格按序列出。正式引文和版式请以原 PDF 为准。",
            "[NASA 官方 PDF](" + PDF_URL + ")",
        ]
    )
    pkg.note("Guide.md", "\n\n".join(guide))
    lines = ["# Figures and tables", "[目录](../Guide.md)"]
    for ident, (label, title, page) in index.items():
        files = " · ".join(f"[{i}](../Assets/{file})" for i, file in enumerate(media[ident], 1))
        lines.append(f"- [{label}](../handbook.pdf#page={page + 10}) · {title} · p. {page} · {files}")
    pkg.note("Text/Illustrations.md", "\n\n".join(lines))
    return inputs, REVISION, NOTICE
