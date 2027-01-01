"""Convert an explicitly licensed selection from Microsoft Learn, including diagrams."""

import json
import re
import shutil
from urllib.parse import urljoin, urlsplit
from xml.etree import ElementTree

from bs4 import BeautifulSoup
from direct import allowed
from install import sha
from markdownify import markdownify

NOTICE = """© Microsoft Corporation and respective contributors. All rights reserved.
https://learn.microsoft.com/en-us/legal/termsofuse
Use only within the scope of your separate permission for these documents and images.
Where explicitly applicable, CC BY 4.0 https://creativecommons.org/licenses/by/4.0/
Selection, local conversion to Markdown and link adjustments by Ardelva Knowledge.
No endorsement. No approval for commercial redistribution."""
PREFIX = "https://learn.microsoft.com/en-us/azure/"


def article(path, url):
    soup = BeautifulSoup(path.read_bytes(), "html.parser")
    canonical = soup.select_one('link[rel="canonical"]')
    sections = soup.select("main .content")
    heading = soup.select_one("main h1")
    if not heading or not canonical or canonical.get("href") != url or not sections:
        raise ValueError("review changed Microsoft Learn URL or page " + url)
    body = max(sections, key=lambda a: len(a.get_text()))
    if len(body.get_text(strip=True)) < 1000:
        raise ValueError("incomplete article " + url)
    for tag in body.select("script,style,nav,button,iframe,form,svg,map,img[role=presentation]"):
        tag.decompose()
    credits = []
    for name in ("author", "ms.author", "updated_at", "gitcommit"):
        tag = soup.select_one(f'meta[name="{name}"]')
        if tag and tag.get("content"):
            credits.append(name + " · " + tag["content"])
    return heading.get_text(" ", strip=True), body, credits


def media(body, url):
    for img in body.select("img"):
        src = allowed("M11", urljoin(url, img["src"]))
        ext = urlsplit(src).path.lower().split(".")[-1]
        if not src.startswith(PREFIX) or ext not in ("svg", "png", "jpg", "jpeg"):
            raise ValueError("review changed diagram source " + src)
        yield img, src, "diagram-" + sha(src)[:20] + "." + ext


def validate(file):
    data = file.read_bytes()
    if file.suffix == ".svg":
        if re.search(rb"<!ENTITY", data, re.IGNORECASE):
            raise ValueError("unexpected SVG entities")
        root = ElementTree.fromstring(data)
        if root.tag != "{http://www.w3.org/2000/svg}svg":
            raise ValueError("invalid SVG")
        for tag in root.iter():
            if tag.tag.split("}")[-1].lower() in ("script", "iframe", "object", "embed") or any(
                k.lower().startswith("on")
                or (k.split("}")[-1].lower() == "href" and not v.startswith(("#", "data:image/")))
                for k, v in tag.attrib.items()
            ):
                raise ValueError("review active SVG " + file.name)
    elif not data.startswith(b"\x89PNG\r\n\x1a\n" if file.suffix == ".png" else b"\xff\xd8\xff"):
        raise ValueError("invalid image " + file.name)


def acquire(folder, urls, fetch):
    for key, url in urls.items():
        _, body, _ = article(fetch(url, folder / (key + ".html")), url)
        for _, src, name in media(body, url):
            validate(fetch(src, folder / name))


def build(pkg, folder, urls):
    assets = pkg.folder / "Assets"
    assets.mkdir()
    inputs = []
    records = []
    guide = ["# Azure Architecture Center · Microsoft Learn", NOTICE]
    local = {url: key + ".md" for key, url in urls.items()}
    for key, url in urls.items():
        path = folder / (key + ".html")
        title, body, credits = article(path, url)
        inputs.append(path)
        for link in body.select("a[href]"):
            target = urljoin(url, link["href"])
            if urlsplit(target).scheme not in ("https", "http", "mailto"):
                del link["href"]
            else:
                link["href"] = local.get(target, target)
        markers = {}
        for img, src, name in media(body, url):
            file = folder / name
            validate(file)
            if not (assets / name).exists():
                shutil.copyfile(file, assets / name)
                inputs.append(file)
            alt = img.get("alt") or title
            records.append({"article": url, "source": src, "file": "Assets/" + name, "alt": alt})
            marker = f"LEARNIMAGE{len(markers):03}END"
            label = re.sub(r"[\[\]|\r\n]", " ", alt)
            markers[marker] = f"\n\n![{label}](../Assets/{name})\n\n"
            if img.parent.name == "a":
                img.parent.unwrap()
            img.replace_with(marker)
        text = markdownify(str(body), heading_style="ATX", bullets="-")
        for marker, replacement in markers.items():
            if text.count(marker) != 1:
                raise ValueError("lost Microsoft Learn diagram")
            text = text.replace(marker, replacement)
        pkg.note(
            "Text/" + local[url],
            "\n\n".join(
                [f"# {title}", f"[目录](../Guide.md) · [Microsoft Learn]({url})", *credits, text, NOTICE]
            ),
        )
        guide.append(f"- [{title}](Text/{local[url]}) · [原文]({url})")
    if not records:
        raise ValueError("missing Microsoft Learn diagrams")
    (pkg.folder / "images.json").write_text(json.dumps(records, ensure_ascii=False, indent=2) + "\n")
    pkg.note("Guide.md", "\n\n".join([*guide, "[图片出处](images.json)"]))
    return inputs, None, NOTICE
