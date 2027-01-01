import { promisify } from "node:util";
import { retailAcceptance } from "../selfhost/analytics/acceptance.mjs";
import { teamHost } from "./team-host.mjs";
import { execFileSync, execFile } from "node:child_process";
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
if (process.env.TEAM_HOST !== "vps") process.env.TEAM_HOST = "selfhost";
const clients = Array.from({ length: 20 }, (_, i) => "reader" + i);
const dev = await teamHost(
  Number(process.env.TEST_PORT ?? 18896),
  "director",
  { member: "sales", ...Object.fromEntries(clients.map((k) => [k, k])) },
  true,
);
const { api } = dev;
try {
  const { org } = await api("POST", "/orgs", { name: "Analytics" });
  const root = "/o/" + org.id;
  const { code } = await api("POST", root + "/invite-links", { role: "member", days: 1, maxUses: 21 });
  const space = (await api("POST", root + "/spaces", { name: "Sales" })).id;
  const base = root + "/spaces/" + space + "/";
  const post = (op, data) => api("POST", base + op, data);
  const member = async (op, body, status = 200, token = "member") => {
    const res = await fetch(dev.base + "/api" + (op === "join" ? "/orgs/join" : base + op), {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    assert.equal(res.status, status, text.slice(0, 150));
    return JSON.parse(text);
  };
  await member("join", { code });
  const count = Number(process.env.ROWS ?? 1000);
  const scope = [dev.state, org.id, space];
  const stage = (script, ...args) =>
    execFileSync("python3", ["-B", "selfhost/analytics/" + script, ...scope, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }).trim();
  const browse = () => api("GET", base.slice(0, -1));
  const samples = [];
  async function sample() {
    const t = performance.now();
    await browse();
    samples.push(performance.now() - t);
  }
  function stats(name, values) {
    const sorted = [...values].sort((a, b) => a - b);
    console.log(
      name,
      values.length,
      ...[0.5, 0.95, 0.99].map((p) => sorted[Math.ceil(values.length * p) - 1]?.toFixed(2)),
    );
  }
  for (let i = 0; i < 30; i++) await sample();
  stats("before", samples.splice(0));
  let importing = true;
  const seed = new Promise((resolve, reject) => {
    execFile(
      "python3",
      ["-B", "selfhost/analytics/synthetic.py", ...scope, String(count)],
      (err, out, log) => {
        importing = false;
        console.log(log);
        if (err) reject(err);
        else resolve(out.trim());
      },
    );
  });
  while (importing) {
    await sample();
    await new Promise((r) => setTimeout(r, 200));
  }
  const revision = await seed;
  stats("during import", samples.splice(0));
  const create = { kind: "table", title: "Sales Data", revision };
  const { id } = await post("create", create);
  const page = "page/" + id,
    query = "analytics/" + id;
  const cold = performance.now();
  const first = await post(page, {});
  console.log("first page after publish", performance.now() - cold);
  assert.equal(first.total, count);
  assert.equal(first.rows.length, 50);
  assert.equal((await post(page, { after: first.analytics.after, offset: 50 })).rows[0].id, "51");
  assert.equal((await post(page, { offset: count - 50 })).rows.at(-1).id, String(count));
  await assert.rejects(post("append/" + id, { rows: [{}] }));
  await member(query, {}, 404);
  await post("access", { subject: "*", role: "reader", version: 1 });
  await member("create", { ...create, title: "Copy" }, 403);
  // A page request made with an old admin cursor must clear the form even
  // when it has no keyset and the selected column is now hidden.
  await member(page, { cursor: first.cursor, filters: [{ column: "cost", op: "gt", value: "0" }] }, 409);
  assert.equal((await member(query, { limit: 1 })).columns.length, 4);
  await member(query, { sorts: [{ column: "internal" }] }, 400);
  await member(query, { filters: [{ column: "cost", op: "gt", value: 0 }] }, 400);
  await member(query, { kind: "aggregate", metrics: [{ id: "v", columnId: "cost", fn: "sum" }] }, 400);
  const sum = {
    kind: "aggregate",
    metrics: [
      { fn: "count", id: "n" },
      { fn: "sum", columnId: "amount", id: "sales" },
    ],
  };
  const result = await post(query, sum);
  assert.equal(result.rows[0].n, String(count));
  if (count % 10000 === 0) assert.equal(result.rows[0].sales, (count * 4899.5).toFixed(2));
  const monthly = { ...sum, groupBy: [{ columnId: "date", bucket: "month" }] };
  const view = await post("renderView/" + id, {
    spec: {
      version: 1,
      source: { kind: "table", tableId: id },
      query: monthly,
      presentation: { kind: "chart", chartType: "line" },
    },
  });
  assert.equal(view.data.chart.labels.length, 12);
  assert.ok(view.markdown.includes(revision));
  const average = await member("renderView/" + id, {
    spec: {
      version: 1,
      source: { kind: "table", tableId: "sales data" },
      query: {
        kind: "aggregate",
        groupBy: [{ columnId: "country" }],
        groupLimit: 2,
        metrics: [{ id: "average", columnId: "amount", fn: "avg" }],
      },
      presentation: { kind: "chart", chartType: "bar" },
    },
  });
  assert.deepEqual(average.data.chart.labels, ["C49", "C48"]);
  assert.equal(average.data.chart.more, 48);
  assert.equal(average.data.chart.rows, count);
  if (count === 1000 || count % 10000 === 0)
    assert.equal(average.data.chart.series[0].values[0], count === 1000 ? 424 : 4924);
  assert.ok(average.markdown.includes(revision));
  const dim = join(dev.data, "dim.csv"),
    schema = join(dev.data, "dim.json");
  writeFileSync(dim, "Country,Market\nC1,East\nC2,West\n");
  writeFileSync(
    schema,
    JSON.stringify({
      count: 2,
      source: "Synthetic",
      license: "CC0",
      unique: ["code"],
      columns: [
        { id: "code", name: "Country", type: "string" },
        { id: "market", name: "Market", type: "string" },
      ],
    }),
  );
  const other = await post("create", {
    ...create,
    title: "Regions",
    revision: stage("stage.py", schema, dim),
  });
  const joined = {
    ...sum,
    join: { tableId: other.id, left: "country", right: "code" },
    groupBy: [{ columnId: "right.market" }],
  };
  assert.equal((await post(query, joined)).rows.length, 3);
  console.log("verified", count, revision, result.rows);
  if (count === 1000) {
    const { checkAgent } = await import("./analytics-agent.mjs");
    await checkAgent(dev, { org: org.id, space, id, revision, sum, expected: result.rows[0] });
  }
  if (process.env.ANALYTICS_BROWSER) {
    const { launchBrowser } = await import("./embed/host.mjs");
    const browser = await launchBrowser();
    try {
      const tab = await browser.newPage({ locale: "zh-CN" });
      tab.setDefaultTimeout(30000);
      tab.on("pageerror", (e) => console.error(e));
      const url = dev.base + "/spaces?" + new URLSearchParams({ org: org.id, space, item: id });
      await tab.goto(url);
      await tab.getByPlaceholder("访问令牌").fill(dev.token);
      await tab.getByRole("button", { name: "进入", exact: true }).click();
      await tab
        .locator(".team-scope,.network-grid")
        .first()
        .waitFor()
        .catch(async (e) => {
          console.log((await tab.locator("body").innerText()).slice(0, 700));
          throw e;
        });
      const start = performance.now();
      await tab.goto(url);
      const grid = tab.locator(".network-grid");
      const firstCell = grid.locator("tbody td").first();
      await firstCell
        .filter({ hasText: /^1$/ })
        .waitFor()
        .catch(async (e) => {
          console.log((await tab.locator("body").innerText()).slice(0, 700));
          throw e;
        });
      console.log("browser navigation to first paint", performance.now() - start);
      // Keep automation overhead in the original metric. Separately observe
      // the actual browser event to first frame containing the requested row.
      await grid.evaluate((el) => {
        window.pageTimings = [];
        el.addEventListener(
          "click",
          (event) => {
            if (event.target.closest("button")?.textContent !== "下一页") return;
            const start = performance.now();
            const target = Number(el.querySelector("tbody td").textContent) + 50;
            function frame() {
              if (Number(el.querySelector("tbody td")?.textContent) === target)
                window.pageTimings.push(performance.now() - start);
              else requestAnimationFrame(frame);
            }
            requestAnimationFrame(frame);
          },
          true,
        );
      });
      const timings = [];
      for (let i = 1; i <= Math.min(20, Math.floor((count - 1) / 50)); i++) {
        const stamp = performance.now();
        await grid.getByRole("button", { name: "下一页", exact: true }).click();
        await firstCell.filter({ hasText: new RegExp("^" + (50 * i + 1) + "$") }).waitFor();
        timings.push(performance.now() - stamp);
      }
      stats("browser next", timings);
      await tab.waitForFunction((n) => window.pageTimings.length === n, timings.length);
      stats("browser click to frame", await tab.evaluate(() => window.pageTimings));
      const jump = grid.getByLabel("跳至页码");
      await jump.fill(String(Math.ceil(count / 50)));
      await jump.press("Enter");
      await grid
        .locator("tbody tr")
        .last()
        .locator("td")
        .first()
        .filter({ hasText: new RegExp("^" + count + "$") })
        .waitFor();
      await grid.getByRole("button", { name: "+ 筛选" }).click();
      const field = grid.getByLabel("字段", { exact: true });
      const contains = grid.locator('option[value="contains"]');
      assert.equal(await contains.count(), 1);
      await field.selectOption("amount");
      assert.equal(await contains.count(), 0);
      await field.selectOption("country");
      await grid.locator("form input[required]").fill("C3");
      await grid.getByRole("button", { name: "应用", exact: true }).click();
      await firstCell.filter({ hasText: /^4$/ }).waitFor();
      const download = tab.waitForEvent("download");
      await grid.getByRole("button", { name: "导出当前页 CSV" }).click();
      assert.equal(await (await download).failure(), null);
      if (count === 1000) {
        const apply = grid.getByRole("button", { name: "应用", exact: true });
        const values = grid.locator("form input[required]");
        const remove = grid.locator("form").getByRole("button", { name: "删除" });
        const alert = tab.getByRole("alert").filter({ hasText: "分析查询无效" });
        const csv = grid.getByRole("button", { name: "导出当前页 CSV" });
        for (const [column, invalid, valid, previous, expected] of [
          ["amount", "oops", "0", "4", /^104$/],
          ["date", "2025-02-31", "2025-10-01", "104", /^154$/],
        ]) {
          await grid.getByRole("button", { name: "+ 筛选" }).click();
          await field.nth(1).selectOption(column);
          await grid.getByLabel("筛选", { exact: true }).nth(1).selectOption("gte");
          await values.nth(1).fill(invalid);
          const rejected = tab.waitForResponse((r) => r.url().endsWith("/page/" + id) && r.status() === 400);
          await apply.click();
          await rejected;
          await alert.waitFor();
          assert.equal(await values.first().inputValue(), "C3");
          assert.equal(await values.nth(1).inputValue(), invalid);
          assert.equal(await firstCell.innerText(), previous);
          assert.ok(await csv.isDisabled());
          await values.nth(1).fill(valid);
          await apply.click();
          await firstCell.filter({ hasText: expected }).waitFor();
          await alert.waitFor({ state: "hidden" });
          assert.ok(await csv.isEnabled());
          await remove.nth(1).click();
        }
        // Hold back the directory update to exercise the stale cursor path.
        const next = grid.getByRole("button", { name: "下一页", exact: true });
        await remove.click();
        await apply.click();
        await firstCell.filter({ hasText: /^1$/ }).waitFor();
        await next.click();
        await firstCell.filter({ hasText: /^51$/ }).waitFor();
        await tab.route(
          "**/page/" + id,
          (route) => route.fulfill({ status: 409, json: { error: "版本已变化" } }),
          { times: 1 },
        );
        await next.click();
        await firstCell.filter({ hasText: /^1$/ }).waitFor();
        await grid.locator("button.dt-th").filter({ hasText: "Amount" }).click();
        await grid.locator('th[aria-sort="ascending"]').waitFor();
        await tab.route("**/page/" + id, (route) => route.fulfill({ status: 403, json: { error: "权限已撤销" } }));
        await next.click();
        await tab.getByRole("alert").filter({ hasText: "权限已撤销" }).waitFor();
        assert.equal(await grid.count(), 0);
      }
    } finally {
      await browser.close();
    }
  }
  if (process.env.RETAIL_ZIP) {
    const retailId = await retailAcceptance({
      post,
      stage: async (script, ...args) => {
        const result = await promisify(execFile)("python3", [
          "-B",
          "selfhost/analytics/" + script,
          ...scope,
          ...args,
        ]);
        console.log(result.stderr);
        return result.stdout.trim();
      },
    });
    if (process.env.ANALYTICS_BROWSER) {
      const { retailBrowser } = await import("./analytics-retail-browser.mjs");
      await retailBrowser(dev, org.id, space, retailId);
    }
  }
  if (count >= 1200000) {
    for (const token of clients) await member("join", { code }, 200, token);
    const bench = async (name, fn, n = 20) => {
      const times = [],
        database = [],
        overhead = [];
      for (let i = 0; i < n; i++) {
        const start = performance.now();
        const result = await fn();
        const elapsed = performance.now() - start;
        times.push(elapsed);
        if (result.executionMs !== undefined) {
          database.push(result.executionMs);
          overhead.push(elapsed - result.executionMs);
        }
      }
      if (database.length) {
        stats(name + " database", database);
        stats(name + " other", overhead);
      }
      times.sort((a, b) => a - b);
      console.log(name, ...[0.5, 0.95, 0.99].map((p) => times[Math.ceil(n * p) - 1].toFixed(2)));
    };
    const country = { ...sum, groupBy: [{ columnId: "country" }] };
    for (const [name, path, body] of [
      ["first", page, {}],
      ["next", page, { after: first.analytics.after, offset: 50 }],
      ["deep", page, { offset: count - 50 }],
      ["exact", query, { filters: [{ column: "customer", op: "eq", value: "102" }] }],
      ["sorted", page, { sort: "amount", desc: true }],
      ["sum", query, sum],
      ["country", query, country],
      ["month", query, monthly],
      ["join", query, joined],
    ])
      await bench(name, () => post(path, body));
    for (const n of [5, 10, 20]) {
      const times = [];
      for (let i = 0; i < 5; i++)
        await Promise.all(
          clients.slice(0, n).map(async (token) => {
            const t = performance.now();
            await member(query, country, 200, token);
            times.push(performance.now() - t);
          }),
        );
      stats("concurrent " + n, times);
    }
    const start = performance.now(),
      times = [];
    const duration = Number(process.env.ANALYTICS_SECONDS ?? 0) * 1000;
    while (performance.now() - start < duration) {
      const t = performance.now();
      const q = [sum, country, monthly, joined][times.length % 4];
      const [res] = await Promise.all([member(query, q, 200, clients[times.length % 20]), sample()]);
      assert.equal(res.matched, count);
      times.push(performance.now() - t);
      if (times.length % 100 === 0) stats("elapsed " + (performance.now() - start), times);
    }
    if (duration) {
      stats("sustained", times);
      stats("during queries", samples);
    }
  }
  if (count === 1000) {
    await promisify(execFile)(
      process.execPath,
      [
        "--import",
        "tsx",
        "selfhost/analytics/export.mjs",
        dev.base,
        org.id,
        space,
        id,
        join(dev.data, "sales.csv"),
      ],
      { env: { ...process.env, ARDELVA_TOKEN: dev.token } },
    );
    assert.equal(
      (await import("node:fs")).readFileSync(join(dev.data, "sales.csv"), "utf8").split("\r\n").length,
      1002,
    );
    const replacement = stage("synthetic.py", "1001");
    const publish = "publishSnapshot/" + id;
    await member(publish, { revision: replacement, previous: revision }, 403);
    await assert.rejects(post(publish, { revision: replacement, previous: "obsolete" }));
    await post(publish, { revision: replacement, previous: revision });
    await assert.rejects(post(page, { after: first.analytics.after, offset: 50 }));
    assert.equal((await post(page, {})).total, 1001);
    assert.equal((await post(publish, { revision: replacement, previous: revision })).rev, 2);
  }
  await post("access", { subject: "*", role: "remove", version: 2 });
  await member(query, {}, 404);
} finally {
  await dev.stop();
}
