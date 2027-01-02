"""Explicit network phase. No service credentials are used."""

import json
import os
import re
import subprocess
import time
from pathlib import Path
from urllib.parse import urlparse

from bs4 import BeautifulSoup
from sec import CIKS, extract

HERE = Path(__file__).resolve().parent
CATALOG_FILE = HERE / "knowledgeCatalog.json"
CATALOG = json.loads((CATALOG_FILE if CATALOG_FILE.is_file() else HERE / "../../src/org/knowledgeCatalog.json").read_text())
SOURCES = {s["id"]: s for s in CATALOG["sources"]}
EXTERNAL = {id for id, src in SOURCES.items() if src.get("install_mode") == "external_install"}


def fetch(url, dest):
    if dest.is_file():
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    args = [
        "curl",
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "-fsSL",
        "--max-time",
        "900",
        "--retry",
        "2",
    ]
    if urlparse(url).hostname in ("www.sec.gov", "data.sec.gov"):
        contact = os.environ.get("SEC_CONTACT", "")
        if not re.fullmatch(r"[^\s@]+@[^\s@]+", contact):
            raise ValueError("set SEC_CONTACT to a monitored email for SEC fair access")
        time.sleep(1)
        args.extend(["-A", "Ardelva Knowledge " + contact])
    tmp = dest.with_suffix(".partial")
    if subprocess.run([*args, url, "-o", str(tmp)], check=False).returncode:
        raise ValueError("download failed: " + url)
    tmp.replace(dest)
    return dest


def sec_download(id, raw):
    notes = id == "T03"
    # Each package can be acquired on its own. Use one snapshot per build.
    for cik, ticker in CIKS.items():
        if cik != 1058057:
            fetch(
                f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik:010d}.json",
                raw.parent / "companyfacts" / (ticker + ".json"),
            )
    url = (
        "https://www.sec.gov/dera/data/financial-statement-and-notes-data-set.html"
        if notes
        else SOURCES[id]["source_url"]
    )
    html = fetch(url, raw / ("notes.html" if notes else "financial.html")).read_text()
    links = sorted(
        set(
            re.findall(
                r'href="(/files/dera/data/financial-statement[-a-z]+/(?:20\d\d)(?:q[1-4]|_\d\d)(?:_notes)?\.zip)"',
                html,
            )
        )
    )
    if not links:
        raise ValueError("SEC index format")
    for link in links:
        if int(Path(link).name[:4]) < 2021 or ("_notes" in link) != notes:
            continue
        file = raw / Path(link).name
        target = file.with_suffix(".json")
        if not target.exists():
            data = extract(fetch("https://www.sec.gov" + link, file))
            tmp = file.with_suffix(".tmp")
            tmp.write_text(json.dumps(data))
            tmp.replace(target)


def links(id):
    if id == "M03":
        return json.loads((HERE / "laws.json").read_text())
    base = SOURCES[id]["source_url"]
    if id == "M05":
        pages = "1-0-introduction 2-0-fundamentals-of-systems-engineering 3-0-nasa-program-project-life-cycle 4-0-system-design-processes 5-0-product-realization 6-0-crosscutting-technical-management system-engineering-handbook-appendix"
        base = "https://www.nasa.gov/reference/"
    if id == "M06":
        pages = "eda/section4/eda4251.htm eda/section4/eda4252.htm eda/section1/eda11.htm ppc/section1/ppc11.htm mpc/section5/mpc51.htm pri/section1/pri11.htm pmc/section3/pmc31.htm apr/section1/apr11.htm pmd/section1/pmd11.htm"
    if id == "M10":
        pages = "design agile-delivery user-research measuring-success the-team technology service-standard helping-people-to-use-your-service"
        base += "/"
    if id == "M11":
        pages = "patterns/circuit-breaker patterns/retry patterns/cache-aside patterns/cqrs patterns/event-sourcing guide/architecture-styles/microservices guide/design-principles/self-healing best-practices/auto-scaling best-practices/background-jobs reference-architectures/hybrid-networking/hybrid-connectivity-options ai-ml/architecture/baseline-microsoft-foundry-chat"
        base = "https://learn.microsoft.com/en-us/azure/architecture/"
    urls = {p.replace("/", "_"): base + p + ("/" if id == "M05" else "") for p in pages.split()}
    if id == "M11":
        for slug in ("design-guides/partition-data", "reliability/disaster-recovery"):
            urls[slug.replace("/", "_")] = "https://learn.microsoft.com/en-us/azure/well-architected/" + slug
    return urls


def acquire(id, raw):
    if id.startswith("P"):
        urls = json.loads((HERE / "personal" / id / "sources.json").read_text())
        for name, url in urls.items():
            fetch(url, raw / id / name)
        return
    if id in ("T02", "T03"):
        return sec_download(id, raw / id)
    if id not in ("M03", "M05", "M06", "M10", "M11"):
        return fetch(SOURCES[id]["download"], raw / (id + ".zip"))
    folder = raw / id
    urls = links(id)
    if id in EXTERNAL:
        from direct import downloader

        if id == "M05":
            import nasa as adapter
        else:
            import azure as adapter
        return adapter.acquire(folder, urls, downloader(id))
    pending = list(urls)
    errors = []
    if id == "M06":
        fetch(SOURCES[id]["source_url"] + "datasets/LEW.DAT", folder / "LEW.DAT")
    for name in pending:
        try:
            path = fetch(urls[name], folder / (name + ".html"))
        except ValueError as e:
            errors.append(str(e))
            continue
        if id == "M10" and "_" not in name:
            soup = BeautifulSoup(path.read_bytes(), "html.parser")
            for a in soup.select("main a[href]"):
                target = a["href"]
                if re.fullmatch("/service-manual/" + name + "/[a-z0-9-]+", target):
                    key = name + "_" + target.split("/")[-1]
                    if key not in urls:
                        urls[key] = "https://www.gov.uk" + target
                        pending.append(key)
    folder.mkdir(exist_ok=True, parents=True)
    (folder / "urls.json").write_text(json.dumps(urls, ensure_ascii=False, indent=2))
    (folder / "errors.json").write_text(json.dumps(errors, ensure_ascii=False, indent=2))
    if errors:
        raise ValueError(errors)
