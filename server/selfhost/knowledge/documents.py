"""Source-specific selection rules. Keep external editions separate from redistributable documents."""

import gzip
import json
import posixpath
import re
from urllib.parse import unquote, urljoin
from zipfile import ZipFile

from bs4 import BeautifulSoup
from install import sha
from markdownify import markdownify

ROOT = {
    "M01": "content/handbook/",
    "M02": "",
    "M04": "erpnext_documentation/www/docs/v13/user/manual/en/",
    "M07": "docs/",
    "M08": "",
    "M09": "book/website/",
}
NOTICE = {
    "M01": "GitLab B.V. and contributors, Handbook. CC BY-SA 4.0. This adapted text is shared alike. https://creativecommons.org/licenses/by-sa/4.0/",
    "M04": "ERPNext v13 manual, Frappe Technologies Pvt Ltd and contributors. ERPNext-specific workflows. Text adaptations shared alike. https://creativecommons.org/licenses/by-sa/3.0/",
    "M03": "Official statutory text only. Article 5(1), Copyright Law of the PRC. https://www.gov.cn/guoqing/2021-10/29/content_5647633.htm",
    "M06": "NIST/SEMATECH e-Handbook of Statistical Methods. Unmarked public information only. H. S. Lew (NBS), LEW.DAT. https://www.nist.gov/copyrights-disclaimers",
    "M10": "Contains public sector information licensed under the Open Government Licence v3.0. Crown copyright. https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/",
}
EXCEPTION = re.compile(
    r"(?i)(all rights reserved|no redistribution|non[- ]commercial|by-n[c]|third.party copyright|BEGIN [A-Z ]*PRIVATE KEY|(?:ghp_|glpat-|sk-proj-)[\w-]{18,})"
)


def emit(pkg, path, body, url):
    if not body.strip() or EXCEPTION.search(body):
        pkg.excluded.append(path)
        return
    footer = (
        f"\n\n---\n\nSource · [{pkg.source['name']}]({url}) · {pkg.source['license']} · SHA-256 {sha(body)}"
    )
    pkg.note("Text/" + path, body + footer)


def repository(pkg, archive):
    z = ZipFile(archive)
    revision = z.comment.decode()
    root = z.namelist()[0]
    base = root + ROOT[pkg.id]
    files = {
        f[len(base) :] for f in z.namelist() if f.startswith(base) and f.endswith(".md") and "/." not in f
    }
    if pkg.id == "M04":
        if "### Documentation License\n\nCC-BY-SA-3.0" not in z.read(root + "README.md").decode():
            raise ValueError("documentation license changed")
        topics = "purchase-order supplier sales-order sales-invoice delivery-note warehouse stock-entry production-plan bill-of-materials material-request routing work-order subcontracting quality-inspection payment-entry asset project purchase-invoice purchase-receipt stock-ledger item"
        files = {k for k in files if k.split("/")[-1][:-3] in topics.split()}
    if not files or not re.fullmatch("[a-f0-9]{40}", revision):
        raise ValueError("unrecognized repository")
    if pkg.id == "M01":
        origin = "https://gitlab.com/gitlab-com/content-sites/handbook/-/blob/"
    else:
        origin = pkg.source["source_url"] + "/blob/"
    origin += revision + "/" + ROOT[pkg.id]
    license_text = NOTICE.get(pkg.id) or z.read(
        root + ("LICENSE.md" if pkg.id == "M09" else "LICENSE")
    ).decode("utf-8-sig")
    if pkg.id == "M07":
        license_text += "\n\nCode samples\n\n" + z.read(root + "LICENSE-CODE").decode()
    for path in sorted(files):
        text = z.read(base + path).decode("utf-8-sig")
        if pkg.id == "M01":
            header = re.match(r"^---\s*\n(.*?)\n---\s*\n", text, re.DOTALL)
            if header:
                title = re.search(r"^title:\s*(.+)", header[1], re.MULTILINE)
                if re.search(r"^draft:\s*true", header[1], re.MULTILINE):
                    pkg.excluded.append(path)
                    continue
                text = ("# " + title[1] + "\n\n" if title else "") + text[header.end() :]
            text = re.sub(r"\{\{[<%].*?[>%]\}\}", "", text)
        if pkg.id == "M09":
            text = re.sub(r"^\([\w.-]+\)=\s*$", "", text, flags=re.MULTILINE)
            text = re.sub(r"^(:{3,})\{(\w+)\}(.*)$", r"**\2** \3", text, flags=re.MULTILINE)
            text = re.sub(r"^:{3,}\s*$", "", text, flags=re.MULTILINE)
            text = re.sub(r"\{(?:ref|doc|term)\}`([^`]+)`", r"\1", text)

        def link(m):
            label, target = m.groups()
            file, sep, fragment = target.partition("#")
            if not file or re.match("^[a-z]+:|^//", file):
                return m[0]
            local = posixpath.normpath(posixpath.join(posixpath.dirname(path), unquote(file)))
            if file.startswith("/handbook/"):
                local = file[10:].rstrip("/")
            for key in (
                local,
                local + ".md",
                local + "/index.md",
                local + "/_index.md",
                local + "/README.md",
            ):
                if key in files and not label.startswith("!"):
                    return "[[" + pkg.prefix + "Text/" + key + sep + fragment + "|" + label[1:-1] + "]]"
            return label + "(" + urljoin(origin + path, target) + ")"

        text = re.sub(r"(!?\[[^\]\n]*\])\(([^)\s]+)\)", link, text)
        # Link only. No third-party image data or embedded web widgets.
        text = re.sub(r"!\[([^\]]*)\]\(", r"[Figure: \1](", text)
        text = re.sub(
            r"<(?:iframe|script)\b.*?</(?:iframe|script)>|<img\b[^>]*>",
            "",
            text,
            flags=re.IGNORECASE | re.DOTALL,
        )
        text = re.sub(r"!\[([^\]\n]*)\]\(", r"[Figure: \1](", text)
        if len(path) > 175 or len(text) > 238000:
            pkg.excluded.append(path)
            continue
        emit(pkg, path, text, origin + path)
    return [archive], revision, license_text


# Version labels identify the captured enactment/amendment, never legal currency.
LAWS = {
    "公司法": ("公司治理", "2023-12-29", "2024-07-01", "二百六十六"),
    "民法典": ("民事合同", "2020-05-28", "2021-01-01", "一千二百六十"),
    "劳动法": ("劳动", "2018-12-29", "", "一百零七"),
    "劳动合同法": ("劳动", "2012-12-28", "2013-07-01", "九十八"),
    "社会保险法": ("社会保障", "2018-12-29", "", "九十八"),
    "企业所得税法": ("税收", "2018-12-29", "", "六十"),
    "增值税法": ("税收", "2024-12-25", "2026-01-01", "三十八"),
    "会计法": ("财务合规", "2024-06-28", "2024-07-01", "五十一"),
    "著作权法": ("知识产权", "2020-11-11", "2021-06-01", "六十七"),
    "专利法": ("知识产权", "2020-10-17", "2021-06-01", "八十二"),
    "反不正当竞争法": ("市场竞争", "2025-06-27", "2025-10-15", "四十一"),
    "对外贸易法": ("国际贸易", "2025-12-27", "2026-03-01", "八十三"),
    "海关法": ("海关", "2021-04-29", "", "一百零二"),
    "网络安全法": ("网络安全", "2025-10-28", "2026-01-01", "八十一"),
    "数据安全法": ("数据安全", "2021-06-10", "2021-09-01", "五十五"),
    "个人信息保护法": ("个人信息", "2021-08-20", "2021-11-01", "七十四"),
    "仲裁法": ("仲裁", "2025-09-12", "2026-03-01", "九十六"),
    "民事诉讼法": ("诉讼", "2012-08-31", "2013-01-01", "二百八十四"),
}


def law(pkg, name, soup, url):
    category, date, effect, last = LAWS[name]
    full = "中华人民共和国" + name
    first = soup.find(string=re.compile("第一条"))
    article = next(p for p in first.parents if len(p.get_text(strip=True)) > 2000)
    text = article.get_text("\n", strip=True)
    text = re.sub("^新华社北京.*?电|^来源：中国人大网", "", text)
    if full not in soup.get_text(strip=True) or "第" + last + "条" not in text or "施行" not in text:
        raise ValueError("check statutory text " + name)
    status = "历史版本，未核验时效" if name == "民事诉讼法" else "未核验"
    if soup.select_one(".arc_cont") and "全文有效" in soup.get_text():
        status = "全文有效（来源页标注）"
    authority = "全国人民代表大会" if name == "民法典" else "全国人民代表大会常务委员会"
    title = full + " " + date
    emit(
        pkg,
        title + ".md",
        f"# {title}\n\n{status} · {authority} · 中国 · 法律 · 本版施行日期 {effect or '未核验'}\n\n" + text,
        url,
    )
    return [full, category, authority, None, None, effect, None, date, "法律", "中国", status, url]


def build(pkg, raw):
    id = pkg.id
    if id in ROOT:
        return repository(pkg, raw / (id + ".zip"))
    folder = raw / id
    if id in ("M05", "M11"):
        from acquire import links

        if id == "M05":
            import nasa as adapter
        else:
            import azure as adapter
        return adapter.build(pkg, folder, links(id))
    urls = json.loads((folder / "urls.json").read_text())
    files = []
    laws = []
    for key, url in sorted(urls.items()):
        file = folder / (key + ".html")
        if not file.is_file():
            pkg.excluded.append(url)
            continue
        data = file.read_bytes()
        files.append(file)
        soup = BeautifulSoup(gzip.decompress(data) if data.startswith(b"\x1f\x8b") else data, "html.parser")
        if id == "M03":
            laws.append(law(pkg, key, soup, url))
            continue
        selector = {"M06": "body", "M10": "main"}[id]
        body = max(soup.select(selector), key=lambda a: len(a.get_text()))
        for node in body.select("script,style,nav,button,iframe,img,aside,form,svg,map"):
            node.decompose()
        for a in body.select("a[href]"):
            a["href"] = urljoin(url, a["href"])
        if id == "M06":
            for el in body.select("table,tr,td"):
                el.unwrap()
        text = markdownify(str(body), heading_style="ATX", bullets="-")
        if id == "M06" and key == "eda_section4_eda4251.htm":
            text += "\n\n" + pkg.view("LEW", {}, "H. S. Lew · Deflection")
        emit(pkg, key + ".md", text, url)
    if id == "M03":
        pkg.table(
            "Regulation Index",
            "name category authority number published:d effective:d expiry:d version:d level region status url",
            laws,
        )
        pkg.note(
            "Data Dictionary.md",
            "version 为该版通过或修订日期。历史文本不可直接用于当前合规判断。文号、发布、施行、失效等日期未核验时留空。时效仅转录来源明确标注，使用前应核对国家法律法规数据库。",
        )
    if id == "M06":
        data = folder / "LEW.DAT"
        values = data.read_text().splitlines()[25:]
        if len(values) != 200:
            raise ValueError("check LEW.DAT")
        files.append(data)
        pkg.table("LEW", "sequence:i deflection:i", enumerate(map(int, values), 1))
        pkg.note(
            "Data Dictionary.md",
            "LEW.DAT · H. S. Lew (NBS), 1969. Sequence is original observation order, deflection is the reported displacement from center. https://www.itl.nist.gov/div898/handbook/datasets/LEW.DAT",
        )
    if not files:
        raise ValueError("no official documents")
    return files, None, NOTICE.get(id, "Pending rights review. Do not distribute.")
