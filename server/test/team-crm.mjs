// Isolated local org. No production credentials, model calls or shared test databases.
import assert from "node:assert/strict";
import { teamHost } from "./team-host.mjs";
const sizes = process.env.CRM_LOAD ? [30, 100, 200] : [5];
const users = Array.from({ length: Math.min(199, sizes.at(-1)) }, (_, i) => "employee" + i);
const dev = await teamHost(18876, "director", Object.fromEntries(users.map((u) => ["key-" + u, u])));
const { api } = dev;
// The owner is seat 200 and participates in the measured load.
const credential = (user) => user && user !== "tester" ? "key-" + user : dev.token;
async function request(user, path, data, code = 200) {
  const r = await fetch(dev.base + "/api" + path, {
    method: data ? "POST" : "GET",
    headers: { authorization: "Bearer " + credential(user), "content-type": "application/json" },
    body: JSON.stringify(data),
  });
  const text = await r.text();
  dev.track?.(data,text)
  assert.equal(r.status, code, path + " " + text.slice(0, 180));
  return JSON.parse(text);
}
try {
  const { org } = await api("POST", "/orgs", { name: "本地验收" });
  const orgPath = "/o/" + org.id;
  const { code } = await api("POST", orgPath + "/invite-links", {
    role: "member",
    days: 1,
    maxUses: users.length,
  });
  for (let i = 0; i < users.length; i += 10)
    await Promise.all(users.slice(i, i + 10).map((u) => request(u, "/orgs/join", { code })));
  console.log("joined", users.length);
  const root = orgPath + "/spaces";
  const room = (await api("POST", root, { name: "销售" })).id;
  const url = root + "/" + room + "/";
  const call = (op, data, status) => request(null, url + op, data, status);
  const member = (op, data, status) => request(users[0], url + op, data, status);
  await call("access", { subject: "*", role: "editor", version: 1 });
  const customers = await api("POST", "/tables", {
    name: "客户",
    columns: [
      { name: "客户名称", type: "text" },
      { name: "成本", type: "number" },
    ],
  });
  await api("POST", "/tables/" + customers.id + "/rows", {
    rows: Array.from({ length: 200 }, (_, i) => ({ 客户名称: "企业" + i, 成本: 730000 + i })),
  });
  const orders = await api("POST", "/tables", {
    name: "订单",
    columns: [
      { name: "订单号", type: "text" },
      { name: "合同", type: "number" },
      { name: "回款", type: "number" },
      { name: "未收", type: "formula", formula: "{合同}-{回款}" },
      {
        name: "回款率",
        type: "formula",
        formula: "IF({合同}=0,0,{回款}/{合同})",
        format: { style: "percent", decimals: 1 },
      },
      { name: "状态", type: "select", choices: [{ name: "确认", color: "green" }] },
      { name: "截止", type: "date" },
      { name: "负责人", type: "text" },
      { name: "备注", type: "text" },
      { name: "归档", type: "checkbox" },
      { name: "产品", type: "multi", choices: [{ name: "服务", color: "blue" }] },
    ],
  });
  const column = (t, c) => api("POST", "/tables/" + t.id + "/columns", { column: c });
  await column(orders, { name: "客户", type: "relation", single: true, target: { table: customers.id } });
  await column(orders, { name: "毛利", type: "formula", formula: "{合同}-SUM({客户.成本})" });
  await column(customers, { name: "收入", type: "formula", formula: "SUM({订单.合同})" });
  const count = process.env.CRM_LOAD ? 1000 : 120;
  for (let start = 0; start < count; start += 100)
    await api("POST", "/tables/" + orders.id + "/rows", {
      rows: Array.from({ length: Math.min(100, count - start) }, (_, j) => ({
        订单号: "SO-" + (start + j),
        合同: 1000000,
        回款: 600000,
        客户: "企业" + ((start + j) % 200),
        状态: "确认",
        截止: "2027-03-05",
        负责人: users[(start + j) % users.length],
        产品: ["服务"],
        归档: false,
        备注: "联系客户",
      })),
    });
  const seq = (await api("GET", "/tables")).seq;
  const ids = [orders.id, customers.id];
  await call("copyTables", { seq: seq - 1, ids }, 409);
  await call("copyTables", { seq, ids: ids.slice(0, 1) }, 400);
  assert.equal((await request(null, root + "/" + room)).items.length, 0);
  const {
    tables: [table, clients],
  } = await call("copyTables", { seq, ids });
  const path = "page/" + table,
    cell = "cell/" + table;
  const first = await call(path, {});
  assert.equal(first.total, count);
  assert.equal(first.rows.length, 50);
  const key = (name) => first.fields.find((f) => f.name === name).id;
  const [paid, due, ratio, profit, contract] = ["回款", "未收", "回款率", "毛利", "合同"].map(key);
  const r = first.rows[0];
  assert.equal(r.cells[due], "400000");
  assert.equal(r.display[ratio], "60.0%");
  assert.equal(r.cells[profit], "270000");
  assert.equal((await call(path, { offset: 50 })).rows[0].cells[key("订单号")], "SO-50");
  assert.equal((await call(path, { query: "SO-19" })).rows[0].cells[key("订单号")], "SO-19");
  const current = await call(path, { cursor: first.cursor });
  assert.equal(current.unchanged, true);
  const write = { row: r.id, field: paid, value: "900000", version: 0 };
  await member(cell, { ...write, value: "bad" }, 400);
  await member(cell, { ...write, field: due }, 403);
  await member(cell, write);
  const diff = await call(path, { cursor: first.cursor });
  assert.equal(diff.delta, true);
  assert.equal(diff.rows.length, 1);
  assert.equal(diff.rows[0].cells[due], "100000");
  console.log(
    "payload bytes",
    Buffer.byteLength(JSON.stringify(first)),
    Buffer.byteLength(JSON.stringify(current)),
    Buffer.byteLength(JSON.stringify(diff)),
  );
  const other = await call("page/" + clients, {});
  const hidden = other.fields.find((f) => f.name === "成本").id;
  const revenue = other.fields.find((f) => f.name === "收入").id;
  assert.equal(other.rows[0].cells[revenue], String(Math.ceil(count / 200) * 1000000));
  const before = await member(path, {});
  await call("columns/" + clients, {
    rev: 1,
    access: Object.fromEntries(other.fields.map((f) => [f.id, f.id === hidden ? "hidden" : "edit"])),
  });
  const filtered = await member(path, { cursor: before.cursor });
  assert.ok(!JSON.stringify(filtered).includes("毛利"));
  assert.ok(!JSON.stringify(filtered).includes("270000"));
  await member("summary/" + table, { field: profit, fn: "sum" }, 400);
  assert.deepEqual(await member("search", { query: "270000" }), []);
  await call("columns/" + table, {
    rev: 1,
    access: Object.fromEntries(first.fields.map((f) => [f.id, "edit"])),
    approval: { [contract]: true },
  });
  const proposal = { row: r.id, field: contract, value: "1200000", version: 0 };
  assert.equal((await member(cell, proposal)).pending, true);
  const p = (await call(path, {})).pending[0];
  await member("acceptCell/" + table, { id: p.id }, 403);
  await call("acceptCell/" + table, { id: p.id });
  assert.equal((await call(path, {})).rows[0].cells[due], "300000");
  assert.equal(
    (await call("page/" + clients, { cursor: other.cursor })).rows[0].cells[revenue],
    String(Math.ceil(count / 200) * 1000000 + 200000),
  );
  assert.equal((await member("summary/" + table, { field: contract, fn: "sum" })).total, count * 1000000 + 200000);
  console.log(
    "✓ atomic migration, relation, formulas, typed validation, delta, derived ACLs, approval and totals",
  );
  const dates = await call("create", {
    kind: "table",
    title: "合同到期",
    fields: ["客户", { type: "date", name: "截止" }],
  });
  const datePage = "page/" + dates.id;
  await member("addRow/" + dates.id, {});
  const dated = await call(datePage, {});
  const [client, dueDate] = dated.fields;
  await call("columns/" + dates.id, {
    rev: 1,
    remind: dueDate.id,
    access: { [client.id]: "edit", [dueDate.id]: "edit" },
  });
  const dueInput = {
    field: dueDate.id,
    row: dated.rows[0].id,
    value: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
    version: 0,
  };
  await member("cell/" + dates.id, dueInput);
  await member("cell/" + dates.id, dueInput);
  assert.equal((await request(users[0], root + "/" + room)).notices.filter((n) => n.action === "due").length, 1);
  await call("addField/" + dates.id, {
    rev: 2,
    field: { name: "倒计时", type: "formula", formula: 'DATEDIF(TODAY(),{截止},"day")' },
  });
  await call(
    "addField/" + dates.id,
    { rev: 3, field: { name: "错误", type: "formula", formula: "{错误}+1" } },
    400,
  );
  const configured = await call(datePage, {});
  assert.equal(configured.fields.length, 3);
  const permissions = Object.fromEntries(configured.fields.map((f) => [f.id, "edit"]));
  const oldPage = await request(users[1], url + datePage, {});
  await call("columns/" + dates.id, { rev: 3, ownOnly: true, access: permissions });
  assert.equal((await request(users[1], url + datePage, { cursor: oldPage.cursor })).rows.length, 0);
  assert.equal((await member(datePage, {})).total, 1);
  console.log("✓ automatic deadline notices, deduplication, cycle rejection and row scope");
  const another=await api("POST",root,{name:"隔离空间"});
  await request(null,root+"/"+another.id+"/create",{title:"越界测试",kind:"table",fields:["名称",{type:"relation",name:"客户",target:{table:clients}}]},400);
  await request(null,root+"/"+another.id+"/create",{title:"单独保留",kind:"table",fields:["名称"]});
  assert.equal((await request(null,root+"/"+another.id)).items.length,1);
  const currentOrder=(await call(path,{})).rows[1];
  const requestChange={row:currentOrder.id,field:contract,value:"1450000",version:0};
  await member(cell,requestChange);
  const review=(await call(path,{})).pending[0];
  await call(cell,{...requestChange,value:"1100000"});
  await call("acceptCell/"+table,{id:review.id},409);
  const protectedPage=await call(path,{});
  assert.equal(protectedPage.rows[1].cells[contract],"1100000");
  assert.equal(protectedPage.pending[0].id,review.id);
  await call("rejectCell/"+table,{id:review.id});
  await call(cell,{...requestChange,value:"1000000",version:protectedPage.rows[1].versions[contract]});
  console.log("✓ blocked cross-space relation and stale approval");
  const all = [];
  for (let i = 0; i <= sizes.at(-1); i += 50) all.push(...(await call(path, { offset: i })).rows);
  for (const n of sizes) {
    const active = [...users, "tester"].slice(0, n);
    assert.equal(active.length, n);
    const batch = async (label, fn) => {
      const start = performance.now();
      const res = await Promise.all(
        active.map(async (u, i) => {
          const t = performance.now();
          const r = await fn(u, i);
          return { ms: performance.now() - t, r };
        }),
      );
      const times = res.map((r) => r.ms).sort((a, b) => a - b);
      const q = (p) => Math.round(times[Math.ceil(n * p) - 1]);
      console.log(
        JSON.stringify({
          n,
          label,
          p50: q(0.5),
          p95: q(0.95),
          p99: q(0.99),
          batchMs: Math.round(performance.now() - start),
        }),
      );
      return res.map((x) => x.r);
    };
    const cursors = await batch("page", (u, i) =>
      request(u, url + path, { offset: Math.floor(i / 50) * 50 + 1, limit: 50 }).then((x) => x.cursor),
    );
    const delta = (u, i) => request(u, url + path, { offset: Math.floor(i / 50) * 50 + 1, cursor: cursors[i] });
    assert.ok((await batch("unchanged", delta)).every((r) => r.unchanged));
    await batch("write", (u, i) =>
      request(u, url + cell, {
        field: paid,
        row: all[i + 1].id,
        version: all[i + 1].versions[paid] ?? 0,
        value: String(n * 1000 + i),
      }),
    );
    const updates = await batch("delta", delta);
    assert.ok(updates.every((r) => r.delta));
    for (let i = 0; i < n; i += 50) {
      const rows = (await call(path, { offset: i + 1 })).rows;
      for (let j = 0; j < Math.min(50, n - i); j++) {
        const r = rows[j];
        assert.equal(r.cells[due], String(1000000 - n * 1000 - i - j));
        all[i + 1 + j] = r;
      }
    }
    const same = all[1];
    const results = await batch("contended", async (u, i) => {
      const res = await fetch(dev.base + "/api" + url + cell, {
        method: "POST",
        headers: { authorization: "Bearer " + credential(u), "content-type": "application/json" },
        body: JSON.stringify({
          row: same.id,
          field: key("备注"),
          value: u + n,
          version: same.versions[key("备注")] ?? 0,
        }),
      });
      const data = await res.json();
      if (res.status === 409) assert.ok(data.current && data.version);
      return res.status;
    });
    assert.equal(results.filter((v) => v === 200).length, 1);
    assert.equal(results.filter((v) => v === 409).length, n - 1);
    console.log("✓ verified", n, "writes and", n - 1, "expected conflicts");
    all[1] = (await call(path, {})).rows[1];
    // Run controls after all measured writes. Rotate the order to spread warm-up effects.
    if (n === 200 && process.env.TEAM_CONTROLS === "1") {
      const { cursor } = await request(active[0], url + path, { offset: 1, limit: 50 });
      const controls = [
        async () => {
          const health = await batch("health", (u) => request(u, "/health"));
          assert.ok(health.every((r) => r.ok));
        },
        async () => {
          const lists = await batch("spaceList", (u) => request(u, root));
          lists.forEach((r, i) => {
            assert.equal(r.actor, active[i]);
            assert.deepEqual(r.spaces.map((s) => s.id), [room]);
          });
        },
        async () => {
          const pages = await batch("samePage", (u) => request(u, url + path, { cursor, offset: 1, limit: 50 }));
          assert.ok(pages.every((r) => r.unchanged));
        },
      ];
      for (let round = 0; round < controls.length; round++) {
        for (let i = 0; i < controls.length; i++) await controls[(i + round) % controls.length]();
      }
    }
  }
} finally {
  await dev.stop();
}
