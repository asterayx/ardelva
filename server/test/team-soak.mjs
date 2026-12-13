// 200 local identities in a temporary workerd org. Default duration excludes seed time.
import assert from "node:assert/strict";
import { teamHost } from "./team-host.mjs";
const people = Array.from({ length: 200 }, (_, i) => "acct" + i);
const dev = await teamHost(18882, "owner", Object.fromEntries(people.slice(1).map((id) => [id, id])));
const { api } = dev;
const as = async (i, path, body, expected = 200) => {
  const r = await fetch(dev.base + "/api" + path, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", authorization: "Bearer " + (i ? people[i] : dev.token) },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  dev.track?.(body, text);
  assert.equal(r.status, expected, i + " " + path + " " + text.slice(0, 120));
  return JSON.parse(text);
};
try {
  const { org } = await api("POST", "/orgs", { name: "云杉公司" });
  const orgPath = "/o/" + org.id,
    root = orgPath + "/spaces";
  const { code } = await api("POST", orgPath + "/invite-links", { role: "member", days: 1, maxUses: 199 });
  for (let i = 1; i < 200; i += 10)
    await Promise.all(people.slice(i, i + 10).map((_, j) => as(i + j, "/orgs/join", { code })));
  const groups = [];
  for (let i = 0; i < 12; i++) {
    const { id } = await api("POST", orgPath + "/groups", { name: "部门" + i });
    groups.push(id);
    await api("PUT", orgPath + "/groups/" + id + "/members", {
      userIds: people.filter((_, j) => j > 0 && j % 12 === i),
    });
    if (i) await as(0, root + "/directory", { group: id, parent: groups[Math.floor((i - 1) / 3)] });
  }
  // The same person can have a private notebook and a second company.
  const second = await as(1, "/orgs", { name: "海棠公司" });
  const other = "/o/" + second.org.id + "/spaces";
  const privateRoom = await as(1, other, { name: "独立项目" });
  const foreign = other + "/" + privateRoom.id;
  const marker = await as(1, foreign + "/create", { kind: "note", title: "隔离标记", text: "restricted" });
  console.log("200 accounts, 2 organizations, 12 departments");
  const tables = [],
    rooms = [];
  for (let i = 0; i < 50; i++) {
    const { id } = await as(0, root, { name: "项目" + i });
    const base = root + "/" + id + "/";
    rooms.push(id);
    if (i % 5) await as(0, base + "parent", { parent: rooms[i - (i % 5)], version: 1, inherit: true });
    else await as(0, base + "access", { subject: "g:" + groups[0], role: "editor", version: 1 });
    for (let j = 0; j < 2; j++) {
      const { id: table } = await as(0, base + "create", {
        kind: "table",
        title: "订单" + j,
        fields: [
          "客户",
          { name: "应收", type: "number" },
          { name: "实收", type: "number" },
          { name: "余额", type: "formula", formula: "{应收}-{实收}" },
        ],
      });
      const page = base + "page/" + table;
      const [name, a, b, c] = (await as(1, page, {})).fields.map((f) => f.id);
      const n = i === 0 ? 10000 : i === 49 ? 0 : 5000;
      for (let start = 0; start < n; start += 500)
        await as(0, base + "append/" + table, {
          rows: Array.from({ length: 500 }, (_, k) => ({
            [name]: "客户" + (start + k),
            [a]: "10000",
            [b]: "100",
          })),
        });
      const data = await as(2, page, { offset: n - 50 });
      assert.equal(data.total, n);
      if (n === 10000) await as(0, base + "addRow/" + table, {}, 400);
      if (n) tables.push({ page, cell: base + "cell/" + table, n, b, c });
    }
    if (i % 5 === 0) console.log(i + 1, "spaces", Date.now());
  }
  console.log("50 spaces, 100 tables, 500000 rows");
  const started = Date.now(),
    duration = Number(process.env.SOAK_SECONDS ?? 1800) * 1000;
  let rounds = 0,
    checks = 0;
  do {
    const before = Date.now();
    await Promise.all(
      people.map(async (_, i) => {
        const { page, cell, n, b, c } = tables[(i + rounds) % tables.length];
        const offset = (i * 50) % n;
        const first = await as(i, page, { offset });
        assert.equal(first.total, n);
        const row = first.rows[Math.floor(i / tables.length)];
        assert.equal(+row.cells[c], 10000 - Number(row.cells[b]));
        if ((i + rounds) % 5 === 0) {
          const value = String(200 + rounds);
          await as(i, cell, { row: row.id, field: b, value, version: row.versions[b] ?? 0 });
          const delta = await as(i, page, { offset, cursor: first.cursor });
          assert.equal(+delta.rows.find((r) => r.id === row.id).cells[c], 10000 - Number(value));
          checks++;
        }
      }),
    );
    const outsider = 2 + (rounds % 198);
    await as(outsider, foreign + "/item/" + marker.id, undefined, 404);
    assert.equal((await as(1, foreign)).items[0].id, marker.id);
    assert.equal((await as(outsider, "/orgs")).orgs.length, 1);
    rounds++;
    console.log({ rounds, checks, ms: Date.now() - before, elapsed: Date.now() - started });
    await new Promise((r) => setTimeout(r, Math.max(0, Math.min(15000, duration - (Date.now() - started)))));
  } while (Date.now() - started < duration);
  console.log("PASS", rounds, checks, Date.now() - started);
} finally {
  await dev.stop();
}
