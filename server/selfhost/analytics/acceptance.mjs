// Runs against the authenticated Ardelva API. Values are obtained at runtime.
// Reference JSON is generated independently with test/analytics-reference.py.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";

export async function retailAcceptance({ post, stage }) {
  const revision = await stage("retail.py", process.env.RETAIL_ZIP);
  const { id } = await post("create", { kind: "table", title: "Online Retail II", revision });
  const expected = JSON.parse(readFileSync(process.env.RETAIL_REFERENCE, "utf8"));
  const query = async (body) => {
    const start = performance.now();
    const result = await post("analytics/" + id, body);
    console.log(body.groupBy ?? body.kind, result.matched, result.executionMs, performance.now() - start);
    assert.equal(result.revision, revision);
    return result;
  };
  const metrics = [
    { id: "transactions", fn: "count" },
    { id: "sales", fn: "sum", columnId: "revenue" },
  ];
  const summary = { kind: "aggregate", metrics };
  const all = await query({
    ...summary,
    metrics: [...metrics, { id: "customers", fn: "count_distinct", columnId: "customer" }],
  });
  assert.deepEqual(all.rows, [
    { transactions: String(expected.count), sales: expected.sales, customers: String(expected.customers) },
  ]);
  const missing = await query({ ...summary, filters: [{ column: "customer", op: "empty" }] });
  assert.equal(missing.matched, expected.missing);
  const cancelled = await query({
    ...summary,
    filters: [{ column: "invoice", op: "starts_with", value: "C" }],
  });
  assert.equal(cancelled.matched, expected.cancelled);
  assert.equal(cancelled.rows[0].sales, expected.cancellations);
  const ranking = [{ column: "sales", desc: true }];
  const known = { column: "customer", op: "not_empty" };
  for (const [k, ref] of Object.entries(expected.groups)) {
    const columnId = k === "month" ? "date" : k;
    const result = await query({
      ...summary,
      groupBy: [k === "month" ? { columnId, bucket: "month" } : { columnId }],
      filters: k === "customer" ? [known] : [],
      sorts: ranking,
      limit: 100,
    });
    const values = new Map(result.rows.map((r) => [r[columnId], r.sales]));
    for (const [key, value] of ref) assert.equal(values.get(key), value, k + " " + key);
  }
  const rfm = {
    kind: "aggregate",
    filters: [
      known,
      { column: "quantity", op: "gt", value: 0 },
      { column: "price", op: "gt", value: 0 },
      { column: "invoice", op: "not_starts_with", value: "C" },
    ],
    groupBy: [{ columnId: "customer" }],
    metrics: [
      { id: "last", fn: "max", columnId: "date" },
      { id: "freq", fn: "count_distinct", columnId: "invoice" },
      metrics[1],
    ],
    scores: [
      { id: "R", metric: "last" },
      { id: "F", metric: "freq" },
      { id: "M", metric: "sales" },
    ],
    sorts: ranking,
    limit: 20,
  };
  const customers = await query(rfm);
  assert.deepEqual(
    customers.rows.map((r) => [r.customer, r.last, Number(r.freq), r.sales]),
    expected.rfm,
  );
  console.log("RFM", customers.total, customers.rows[0]);
  const first = await post("page/" + id, {});
  const end = await post("page/" + id, { offset: 1067350 });
  assert.equal(end.rows.at(-1).id, "1067371");
  assert.equal((await post("page/" + id, { offset: 50, after: first.analytics.after })).rows[0].id, "51");
  const filtered = await query({
    kind: "rows",
    filters: [
      { column: "country", op: "eq", value: "United Kingdom" },
      { column: "customer", op: "eq", value: "13085" },
      { column: "date", op: "gte", value: "2009-12-01T00:00:00" },
      { column: "date", op: "lt", value: "2010-01-01T00:00:00" },
    ],
    sorts: [{ column: "revenue", desc: true }],
  });
  assert.ok(filtered.rows.length);
  const report = [
    "# Online Retail II",
    all.source,
    all.license,
    "交易金额（GBP）= Quantity × Price，含负数、取消单和重复行，未扣除成本。",
    "共 " +
      all.matched +
      " 条，金额 " +
      all.rows[0].sales +
      " GBP。已知客户 " +
      all.rows[0].customers +
      " 人，缺失客户编号 " +
      missing.matched +
      " 条。",
    "发票号以 C 开头的记录 " + cancelled.matched + " 条，交易金额 " + cancelled.rows[0].sales + " GBP。",
  ];
  for (const [q, presentation] of [
    [
      { kind: "rows", columns: ["invoice", "date", "country", "revenue"], pageSize: 10 },
      { kind: "table", title: "交易明细" },
    ],
    [
      { ...summary, metrics: [metrics[1]], groupBy: [{ columnId: "date", bucket: "month" }] },
      { kind: "chart", chartType: "line", title: "月度交易金额（GBP）" },
    ],
    [
      { ...summary, metrics: [metrics[1]], groupBy: [{ columnId: "country" }], groupLimit: 10 },
      { kind: "chart", chartType: "bar", title: "国家交易金额前十（GBP）" },
    ],
  ]) {
    const spec = { version: 1, source: { kind: "table", tableId: id }, query: q, presentation };
    const rendered = await post("renderView/" + id, { spec });
    assert.ok(rendered.markdown.includes(revision));
    report.push("```view\n" + JSON.stringify(spec) + "\n```", rendered.markdown);
  }
  await post("create", { kind: "note", title: "Retail analysis", text: report.join("\n\n") });
  if (process.env.RETAIL_REPORT) writeFileSync(process.env.RETAIL_REPORT, report.join("\n\n"));
  return id;
}
