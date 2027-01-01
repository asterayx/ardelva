"""Read-only checks for the first reviewed edition. Run with a regular member token."""

import argparse
import json
import re
from install import api


def check(org, space, personal=False):
    if not re.fullmatch(r"o-[a-z0-9]{20}", org) or not re.fullmatch(r"[a-f0-9-]{36}", space):
        raise ValueError("invalid scope")
    root = f"o/{org}/spaces/{space}"
    room = api(root)
    assert room["role"] == "reader"
    items = {i["title"]: i["id"] for i in room["items"]}
    assert len([t for t in items if t.count("/") == 1 and t.endswith("/README.md")]) == 11

    def find(suffix):
        (item,) = [i for t, i in items.items() if t == suffix or t.endswith("/" + suffix)]
        return item

    def read(suffix):
        item = find(suffix)
        return api(root + "/item/" + item)["text"]

    def query(name, **params):
        data = api(root + "/analytics/" + find(name), params)
        print(name, data["revision"], data["matched"], flush=True)
        return data

    def filters(**options):
        return [dict(column=k, op="eq", value=v) for k, v in options.items()]

    for doc in [
        "people-group/directly-responsible-individuals.md",
        "M02/Text/manager-standards.md",
        "中华人民共和国劳动合同法 2012-12-28.md",
        "selling/sales-order.md",
        "stock/quality-inspection.md",
        "eda_section4_eda4251.htm.md",
    ]:
        assert "Source ·" in read(doc)
    # Member lookups in authentic handbooks, laws, process documentation and engineering guides.
    for path, phrase in [
        ("M02/Text/1-1s.md", "Getting the Most Out of 1:1s"),
        ("M02/Text/hiring.md", "Hiring a New Teammate"),
        ("M02/Text/onboarding.md", "Onboarding Employees"),
        ("M02/Text/giving-feedback.md", "Giving Feedback"),
        ("中华人民共和国个人信息保护法 2021-08-20.md", "敏感个人信息"),
        ("中华人民共和国公司法 2023-12-29.md", "股东会"),
        ("中华人民共和国专利法 2020-10-17.md", "发明专利"),
        ("中华人民共和国著作权法 2020-11-11.md", "信息网络传播权"),
        ("中华人民共和国劳动合同法 2012-12-28.md", "试用期"),
        ("M04/Text/buying/purchase-order.md", "Purchase Order"),
        ("M04/Text/stock/delivery-note.md", "Delivery Note"),
        ("M04/Text/manufacturing/bill-of-materials.md", "Bill Of Materials"),
        ("M07/Text/CI-CD/continuous-integration.md", "Continuous Integration"),
        ("M08/Text/review/developer/handling-comments.md", "reviewer comments"),
        ("M08/Text/review/developer/small-cls.md", "Small CLs"),
        ("M10/Text/agile-delivery.md", "Agile delivery"),
    ]:
        body = read(path)
        assert phrase in body and "Source ·" in body, path
    assert any(
        i["id"] == find("中华人民共和国劳动合同法 2012-12-28.md")
        for i in api(root + "/search", {"query": "劳动合同法"})
    )
    n = dict(id="n", fn="count")
    aggregate = dict(kind="aggregate", metrics=[n, dict(id="sales", fn="sum", columnId="revenue")])
    assert query("Transactions", **aggregate)["rows"] == [dict(n="1067371", sales="19287250.5680")]
    assert (
        query("Transactions", **aggregate, filters=[dict(column="customer", op="empty")])["matched"] == 243007
    )
    assert len(api(root + "/page/" + find("Transactions"), {})["rows"]) > 0
    uk = query("Transactions", **aggregate, filters=filters(country="United Kingdom"))
    assert 0 < int(uk["rows"][0]["n"]) < 1067371
    monthly = dict(
        version=1,
        source=dict(kind="table", tableId=find("Transactions")),
        query=dict(**aggregate, groupBy=[dict(columnId="date", bucket="month")]),
        presentation=dict(kind="chart", chartType="line"),
    )
    chart = api(root + "/renderView/" + find("Transactions"), {"spec": monthly})
    assert len(chart["data"]["chart"]["labels"]) == 25
    for table, count in [
        ("Regulation Index", 18),
        ("LEW", 200),
        ("Financial Facts", 96619),
        ("Additional EDGAR Facts", 6010),
        ("Companies", 10),
        ("Financial Notes", 264549),
        ("Observations", 954408),
        ("Economies", 266),
        ("Indicators", 138),
    ]:
        assert query(table, kind="aggregate", metrics=[n])["matched"] == count
    revenue = query(
        "Financial Facts",
        kind="rows",
        filters=filters(
            accession="0001045810-25-000023", tag="Revenues", fiscalYear=2025, asOf="2025-01-31", quarters=4
        )
        + [dict(column="segments", op="empty")],
    )["rows"]
    assert len(revenue) == 1 and revenue[0]["value"] == "130497000000.0000"
    gdp = query(
        "Observations", kind="rows", filters=filters(economy="VNM", indicator="NY.GDP.MKTP.CD", year=2024)
    )["rows"]
    assert len(gdp) == 1 and gdp[0]["raw"] == "476324572783.8072"
    joined = query(
        "Observations",
        kind="aggregate",
        metrics=[n],
        filters=filters(economy="VNM", indicator="NY.GDP.MKTP.CD", year=2024),
        join=dict(tableId=find("Economies"), left="economy", right="economy"),
        groupBy=[dict(columnId="right.name")],
    )
    assert len(joined["rows"]) == 1
    for title in [
        "GDP",
        "Trade",
        "Industry",
        "Investment",
        "Infrastructure",
        "Population",
        "Education",
        "Energy",
        "Business Segments",
        "Income Statements",
        "Cash Flow Statements",
        "Balance Sheets",
        "R&D Expenditure",
        "Capital Expenditure",
        "eda_section4_eda4251.htm",
    ]:
        spec = json.loads(read(title + ".md").split("```view\n")[1].split("\n")[0])
        data = api(root + "/renderView/" + items[spec["source"]["tableId"]], {"spec": spec})
        assert data["source"]["revision"] and data["markdown"]
    if personal:
        from personal.acceptance import scenarios

        scenarios(items, read, query, filters)
    print("Public Library checks passed")


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--org", required=True)
    cli.add_argument("--space", required=True)
    cli.add_argument("--personal", action="store_true")
    args = cli.parse_args()
    check(args.org, args.space, args.personal)
