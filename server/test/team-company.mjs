// 28 employees + two contractors. Contractors have tokens but never join the organization.
import assert from "node:assert/strict";
import { startDevServer } from "./embed/host.mjs";
const people = Array.from({ length: 30 }, (_, i) => "acct" + i);
const dev = await startDevServer(18877, "owner", Object.fromEntries(people.slice(1).map((id) => [id, id])));
const { api } = dev;
const as = async (i, path, body, expected = 200) => {
  const r = await fetch(dev.base + "/api" + path, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", authorization: "Bearer " + (i ? people[i] : dev.token) },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  assert.equal(r.status, expected, i + " " + path + " " + text.slice(0, 120));
  return JSON.parse(text);
};
try {
  const { org } = await api("POST", "/orgs", { name: "云杉公司" });
  const orgPath = "/o/" + org.id,
    root = orgPath + "/spaces";
  const { code } = await api("POST", orgPath + "/invite-links", { role: "member", days: 1, maxUses: 27 });
  for (let i = 1; i < 28; i++) await as(i, "/orgs/join", { code });
  const groups = {};
  for (const [name, start, end] of [
    ["管理层", 1, 3],
    ["产品", 3, 8],
    ["研发", 8, 16],
    ["销售", 16, 22],
    ["财务", 22, 25],
    ["人事", 25, 28],
  ]) {
    const { id } = await api("POST", orgPath + "/groups", { name });
    groups[name] = "g:" + id;
    await api("PUT", orgPath + "/groups/" + id + "/members", { userIds: people.slice(start, end) });
  }
  const setup = async (name, policies) => {
    const { id } = await api("POST", root, { name });
    const call = (i, op, data, status) => as(i, root + "/" + id + (op ? "/" + op : ""), data, status);
    let version = 1;
    for (const [group, role] of Object.entries(policies))
      await call(0, "access", { version: version++, subject: groups[group], role });
    return call;
  };
  const delivery = await setup("产品交付", { 管理层: "reader", 产品: "editor", 研发: "editor" });
  const crm = await setup("商机管理", { 管理层: "reader", 销售: "editor", 财务: "admin" });
  const hr = await setup("入职资料", { 人事: "editor" });
  const meeting = await delivery(3, "create", { kind: "meeting", title: "交付评审", text: "范围\n\n验收" });
  await delivery(4, "save/" + meeting.id, { rev: 1, text: "范围 A\n\n验收" });
  await delivery(8, "save/" + meeting.id, { rev: 1, text: "范围\n\n验收 B" });
  assert.equal((await delivery(1, "item/" + meeting.id)).text, "范围 A\n\n验收 B");
  await delivery(9, "save/" + meeting.id, { rev: 1, text: "范围 C\n\n验收" }, 409);
  const task = await delivery(3, "create", { kind: "task", title: "首批交付", assignee: people[10] });
  await delivery(10, "task/" + task.id, { rev: 1, assignee: people[10], done: true });
  await delivery(11, "comment/" + task.id, { mention: people[5], text: "已经验收" });
  assert.ok((await delivery(5, "")).notices.some((n) => n.action === "mention"));
  const data = await hr(25, "create", { kind: "note", title: "入职", text: "HR-ONLY-92" });
  await hr(26, "item/" + data.id);
  for (let i = 0; i < 28; i++) {
    const allowed = i === 0 || i >= 25;
    const matches = await as(i, root + "/search", { query: "HR-ONLY-92" });
    assert.equal(matches.length, allowed ? 1 : 0);
  }
  const { id } = await crm(22, "create", {
    kind: "table",
    title: "报价",
    fields: [
      "客户",
      { name: "金额", type: "number" },
      { name: "成本", type: "number" },
      { name: "毛利", type: "formula", formula: "{金额}-{成本}" },
    ],
  });
  const page = "page/" + id,
    cell = "cell/" + id;
  const [name, price, cost, profit] = (await crm(22, page, {})).fields.map((f) => f.id);
  await crm(22, "columns/" + id, {
    ownOnly: true,
    rev: 1,
    approval: { [price]: true },
    access: { [name]: "edit", [price]: "edit", [cost]: "hidden", [profit]: "read" },
  });
  for (let i = 16; i < 22; i++) {
    await crm(i, "addRow/" + id, {});
    const view = await crm(i, page, {});
    assert.equal(view.total, 1);
    assert.deepEqual(
      view.fields.map((f) => f.id),
      [name, price],
    );
    const row = view.rows[0].id;
    await crm(i, cell, { row, field: name, version: 0, value: "客户" + i });
    await crm(i, cell, { row, field: price, version: 0, value: "100000" });
    await crm(i, cell, { row, field: cost, version: 0, value: "30000" }, 403);
  }
  const inbox = await crm(23, page, {});
  assert.equal(inbox.pending.length, 6);
  for (const p of inbox.pending) await crm(23, "acceptCell/" + id, { id: p.id });
  assert.equal((await crm(24, "summary/" + id, { field: price, fn: "sum" })).total, 600000);
  assert.equal((await crm(16, "summary/" + id, { field: price, fn: "sum" })).total, 100000);
  await crm(17, cell, { row: inbox.rows[0].id, field: name, version: 0, value: "越权" }, 404);
  await crm(2, "addRow/" + id, {}, 403);
  await api("DELETE", orgPath + "/members/" + people[16]);
  await crm(16, page, {}, 404);
  assert.equal((await crm(22, page, {})).total, 6);
  for (const i of [28, 29]) {
    await crm(i, page, {}, 404);
    await as(i, root + "/search", { query: "报价" }, 404);
  }
  console.log(
    "✓ 30 accounts: six departments, two outsiders, HR isolation, merged minutes, assigned task, @mention, sales isolation, finance approvals, totals and departure",
  );
} finally {
  dev.stop();
}
