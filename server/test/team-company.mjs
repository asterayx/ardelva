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
  const review = "review/" + id,
    history = "activity/" + id,
    row = inbox.rows[0].id;
  const msg = await crm(16, review, {
    rev: 2,
    row,
    field: name,
    action: "change",
    text: "请更名",
    version: inbox.rows[0].versions[name],
  });
  await crm(17, history, { row }, 404);
  await crm(22, review, { rev: 2, row, field: cost, action: "change", text: "机密审核", version: 0 });
  assert.ok(!JSON.stringify(await crm(16, history, { row })).includes("机密审核"));
  await crm(22, "resolveReview/" + id, { row, field: name, reply: msg.id });
  await crm(22, cell, { row, field: name, version: inbox.rows[0].versions[name], value: "新客户" });
  const changes = await crm(16, history, { row, action: "change" });
  assert.equal(changes.events[0].resolved, 1);
  assert.equal(changes.events[0].stale, true);
  await crm(16, review, { row, field: name, rev: 2, action: "agree", version: 0 }, 409);
  const r = await delivery(3, "review/" + meeting.id, {
    rev: 3,
    text: "更新预算",
    action: "change",
    mention: people[4],
  });
  await delivery(4, "review/" + meeting.id, { rev: 3, reply: r.id, text: "收到", action: "review" });
  await delivery(1, "review/" + meeting.id, { rev: 3, action: "agree" }, 403);
  assert.equal(
    (await delivery(4, "activity/" + meeting.id, { author: people[3], action: "change" })).events[0].id,
    r.id,
  );
  await crm(22, "batch/" + id, { edits: [{ row, field: name, version: 0, value: "旧值" }] }, 409);
  assert.ok(!(await crm(16, history, {})).events.some((e) => e.body === "机密审核"));
  assert.ok(!(await crm(17, history, {})).events.some((e) => e.target === row));
  const teamSheet = await crm(22, "detail/" + id);
  const endorsement = await crm(22, review, { action: "agree", rev: 2, tableVersion: teamSheet.tableVersion });
  await crm(22, "append/" + id, { rows: [{ [name]: "新增一" }, { [name]: "新增二" }] });
  await crm(22, review, { action: "agree", rev: 2, tableVersion: teamSheet.tableVersion }, 409);
  assert.ok((await crm(22, history, {})).events.find((r) => r.id === endorsement.id).stale);
  const more = (await crm(22, page, {})).rows.slice(-2);
  const updates = more.map((r, i) => ({ row: r.id, field: name, version: 0, value: "更新" + i }));
  await crm(22, "batch/" + id, { edits: [updates[0], { ...updates[1], version: 7 }] }, 409);
  assert.equal((await crm(22, page, {})).rows.at(-2).cells[name], "新增一");
  await crm(22, "batch/" + id, { edits: updates });
  assert.equal((await crm(22, page, {})).rows.at(-2).cells[name], "更新0");
  await crm(16, "append/" + id, { rows: [{ [price]: "1000" }] }, 403);
  const source = await setup("跨部门项目", { 产品: "admin" });
  const child = await setup("交付项目", {});
  const link = await child(0, "");
  const upper = (await source(0, "")).id;
  await child(3, "parent", { parent: upper, version: 1, inherit: true }, 404);
  await child(0, "parent", { parent: upper, version: 1, inherit: true });
  assert.equal((await child(3, "")).role, "editor");
  await source(0, "parent", { parent: link.id, version: (await source(0, "")).version, inherit: true }, 400);
  const directory = root + "/directory";
  const parent = groups["产品"].slice(2),
    group = groups["研发"].slice(2);
  await as(8, directory, { group, parent }, 403);
  await as(0, directory, { group, parent });
  assert.equal((await child(8, "")).role, "editor");
  await as(0, directory, { group: parent, parent: group }, 400);
  await as(0, directory, { user: people[8], from: group, group: groups["财务"].slice(2) });
  await child(8, "", undefined, 404);
  await child(0, "parent", { parent: upper, version: (await child(0, "")).version, inherit: false });
  await child(3, "", undefined, 404);
  const pending = await crm(16, "create", { kind: "task", title: "跟进", assignee: people[16] });
  await crm(0, "handover", { from: people[16], to: people[17], version: (await crm(0, "")).version });
  assert.equal((await crm(17, "detail/" + pending.id)).assignee, people[17]);
  assert.equal((await crm(16, page, {})).total, 0);
  assert.equal((await crm(17, page, {})).total, 2);
  assert.equal((await crm(17, history, { action: "handover" })).events.length, 1);
  assert.equal((await crm(18, history, { action: "handover" })).events.length, 0);
  await crm(16, history, { row }, 404);
  await crm(17, history, { row });
  console.log("✓ review history, stale versions, atomic batch, department/space inheritance, transfer");
  await api("DELETE", orgPath + "/members/" + people[16]);
  await crm(16, page, {}, 404);
  assert.equal((await crm(22, page, {})).total, 8);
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
