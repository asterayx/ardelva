// Exercise real authentication, Org transactions, retrieval and the analytical binding.
// External providers are replaced only by a loopback HTTP fixture.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { knowledgeManager, plan } from "../selfhost/knowledge/manager.mjs";
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { launchBrowser } from "./embed/host.mjs";
import { teamHost } from "./team-host.mjs";

if (process.env.TEAM_HOST !== "vps") process.env.TEAM_HOST = "selfhost";
const stateDirectory = process.env.TEAM_HOST === "vps" ? "node-v1" : "state";
const users = { a: "alice", b: "bob", c: "carol" };
const dev = await teamHost(18770, "owner", users, true);
const calls = [];
const completions = [];
const secret = randomUUID();
const model = createServer(async (req, res) => {
  req.setEncoding("utf8");
  let raw = "";
  for await (const bytes of req) raw += bytes;
  const data = JSON.parse(raw);
  calls.push([req.url, req.headers.authorization, data.input ?? data.documents]);
  res.setHeader("content-type", "application/json");
  if (req.url.endsWith("/embeddings"))
    return res.end(JSON.stringify({ data: data.input.map((_, index) => ({ index, embedding: [1, 0] })) }));
  if (req.url.endsWith("/rerank"))
    return res.end(
      JSON.stringify({ results: data.documents.map((_, index) => ({ index, relevance_score: 1 })) }),
    );
  completions.push({key:req.headers.authorization, data});
  res.end(
    JSON.stringify({
      choices: [{ message: { role: "assistant", content: req.headers.authorization === "Bearer personal" ? "个人答复" : "授权资料" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 15, completion_tokens: 5 },
    }),
  );
});
const hash = (text) => createHash("sha256").update(text).digest("hex");
function note(path, text) {
  return { path, text, hash: hash(text) };
}
const call = async (token, method, path, data, status = 200) => {
  const r = await fetch(dev.base + "/api" + path, {
    method,
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify(data),
  });
  const body = await r.text();
  assert.equal(r.status, status, path + " " + body.slice(0, 180));
  assert.ok(!body.includes(secret));
  return JSON.parse(body);
};
const post = (token, path, data, status) => call(token, "POST", path, data, status);
const get = (token, path, status) => call(token, "GET", path, undefined, status);
try {
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  assert.equal((await get("owner", "/orgs")).canInitializeKnowledge, true);
  assert.ok(!(await get("a", "/orgs")).canInitializeKnowledge);
  await post("a", "/orgs/knowledge", {}, 403);
  const [{ org }, retry] = await Promise.all([1, 2].map(() => post("owner", "/orgs/knowledge", {})));
  assert.equal(retry.org.id, org.id);
  assert.equal(org.name, "Ardelva Knowledge");
  assert.ok(!(await get("a", "/orgs")).communityAvailable);
  await post("a", "/orgs/community", {}, 404);
  const o = "/o/" + org.id,
    k = o + "/knowledge";
  assert.equal((await get("owner", o)).policies.apiMode, "free");
  const { space, sources } = await get("owner", k);
  assert.equal(sources.length, 19);
  assert.ok(!(await get("owner", "/orgs")).canInitializeKnowledge);
  await post("owner", k + "/M05/part", {}, 403);
  await post("owner", k + "/M04/part", { part: 0, payload: "[" }, 400);
  await post(
    "owner",
    k + "/M04/part",
    { part: 0, payload: JSON.stringify([{ ...note("x.md", "abc"), text: "tampered" }]) },
    400,
  );
  const p = o + "/spaces/" + space;
  const q = p + "/knowledge/" + space,
    question = { text: "采购流程", scope: "current" };
  const { code } = await post("owner", o + "/invite-links", { role: "member", days: 1, maxUses: 2 });
  for (const member of ["a", "b"]) await post(member, "/orgs/join", { code });
  await get("c", p, 404);
  const room = await get("a", p);
  assert.equal(room.role, "reader");
  assert.equal(room.items.filter((i) => i.title.endsWith("/README.md")).length, 11);
  await get("a", k, 403);
  const manager = k + "/manager";
  assert.equal((await get("owner", o)).canManageKnowledge, true);
  assert.ok(!(await get("a", o)).canManageKnowledge);
  await get("a", manager, 403);
  await post("a", manager, {action:"uninstall"}, 403);
  await post("a", manager, {action:"cleanup"}, 403);
  await post("owner", manager, {action:"history",selection:[]}, 400);
  const { packs, credential } = await get("owner", manager);
  assert.equal(credential.configured, false);
  const testOnly = { action:"credential", operation:"test", revision:credential.revision };
  await post("a", manager, {...testOnly, token:secret}, 403);
  await post("owner", manager, testOnly, 400);
  await post("owner", manager, {...testOnly, repository:"other/repo",token:secret}, 400);
  await post("owner", manager, {...testOnly, token:"bad token"}, 400);
  await post("owner", manager, {...testOnly, token:secret, revision:"stale"}, 409);
  await post("owner", manager, {action:"history",selection:[packs[0]],keep:0}, 400);
  await post("owner", manager, {action:"cleanup",selection:[packs[0]]}, 400);
  assert.deepEqual((await get("a","/skills/knowledge")).libraries, []);
  assert.equal(packs.length, 11);
  assert.equal(packs.flatMap(p => p.items).length, 17);
  assert.ok(!packs.some(p => p.items.some(s => ["M05","M11"].includes(s.id))));
  const {pack,revision} = packs.find(p => p.pack === "08");
  await post("owner", manager, {action:"install", selection:[{pack,revision}]}, 409);
  await post("owner", manager, {action:"../install", selection:[{pack,revision}]}, 400);
  await post("owner", manager, {action:"uninstall", selection:[{pack,revision},{pack,revision}]}, 400);
  const all = plan(sources, () => true);
  const latest = all.find(p => p.pack === "08").items[0].latest;
  const state = [{ id:"P08", category:"08", mode:"bundled", version:latest, enabled:1 }];
  const active = plan(state, () => true)[0];
  assert.deepEqual(active.allowed, ["verify","rollback","uninstall"]);
  assert.deepEqual(plan(state, () => false)[0].allowed, ["uninstall"]);
  state[0].version = active.items[0].prior;
  assert.ok(plan(state, () => true)[0].allowed.includes("update"));
  await post("a", k + "/M04/part", {}, 403);
  await post("b", k + "/M04/publish", {}, 403);
  await post("a", o + "/config/ops", { ops: [], baseRev: 0 }, 403);
  await post("b", p + "/create", { kind: "note", title: "unauthorized" }, 403);
  assert.deepEqual(
    sources.filter((s) => s.mode === "external_install").map((s) => s.id),
    ["M05", "M11"],
  );
  for (const id of ["M05", "M11"]) {
    const root = k + "/" + id,
      version = hash("test-" + id);
    const confirmation = { source: id, version, basis: "TEST-ONLY", use: "internal" };
    const text = "external " + id;
    const part = { part: 0, payload: JSON.stringify([note("Guide.md", text)]), confirmation };
    const file = {
      part: 1,
      path: "Assets/test.png",
      payload: Buffer.from(text).toString("base64"),
      hash: hash(text),
      confirmation,
    };
    await post("owner", root + "/part", { ...part, confirmation: undefined }, 403);
    await post("owner", root + "/part", { ...part, confirmation: { ...confirmation, source: "M04" } }, 403);
    await post(
      "owner",
      root + "/part",
      { ...part, payload: JSON.stringify([{ ...note("bad.md", "bad"), object: { id: "untrusted" } }]) },
      400,
    );
    await post("owner", root + "/file", { ...file, hash: hash("invalid") }, 400);
    await post("owner", root + "/file", { ...file, path: "Assets/../file.png" }, 400);
    await post("a", root + "/file", file, 403);
    const upload = async () => [
      (await post("owner", root + "/part", part)).hash,
      (await post("owner", root + "/file", file)).hash,
    ];
    const publication = { previous: null, enabled: 0, version, confirmation, parts: await upload() };
    const visible = async () => (await get("a", p)).items.filter((i) => i.title.includes("/" + id + "/"));
    assert.equal((await visible()).length, 0);
    await post("owner", root + "/publish", { ...publication, confirmation: undefined }, 403);
    await post("owner", root + "/publish", { ...publication, version: hash("other") }, 403);
    await post(
      "owner",
      root + "/publish",
      { ...publication, confirmation: { ...confirmation, basis: "CHANGED" } },
      409,
    );
    await post("a", root + "/publish", publication, 403);
    assert.equal((await visible()).length, 0);
    assert.equal((await post("owner", root + "/publish", publication)).assets, 2);
    const items = await visible();
    const asset = items.find((i) => i.kind === "file"),
      guide = items.find((i) => i.kind === "note");
    assert.equal((await get("a", p + "/file/" + asset.id)).bytes, file.payload);
    assert.equal((await get("a", p + "/item/" + guide.id)).text, text);
    await get("c", p + "/file/" + asset.id, 404);
    await post("a", p + "/delete/" + asset.id, { rev: 1 }, 403);
    await post("owner", root + "/disable", { version, previous: version, enabled: 1 });
    await get("a", p + "/file/" + asset.id, 404);
    await get("a", p + "/item/" + guide.id, 404);
    await post("owner", root + "/publish", { ...publication, previous: version, parts: await upload() });
    assert.equal((await get("a", p + "/file/" + asset.id)).bytes, file.payload);
    await post("owner", root + "/disable", { version, previous: version, enabled: 1 });
  }
  const push = async (entries, previous = null, enabled = 0, status = 200) => {
    const payload = JSON.stringify(entries);
    const { hash: part } = await post("owner", k + "/M04/part", { part: 0, payload });
    assert.equal(hash(payload), part);
    const version = hash(part);
    await post("owner", k + "/M04/publish", { parts: [part], version, previous, enabled }, status);
    return version;
  };
  const table = execFileSync(
    "python3",
    ["-B", "selfhost/analytics/synthetic.py", join(dev.data, stateDirectory), org.id, space, "1000"],
    { encoding: "utf8" },
  ).trim();
  const entries = [note("Procedure.md", "采购流程 供应商"), { path: "Orders", revision: table, hash: table }];
  entries.push(note("README.md","ERPNext"));
  const version = await push(entries);
  const libraries=(await get("a","/skills/knowledge")).libraries;
  assert.equal(libraries[0].space,space);
  assert.deepEqual(libraries[0].packs.map(p=>p.id),["03"]);
  assert.equal(libraries[0].packs[0].entries[0].sourceName,"ERPNext Business Knowledge");
  assert.deepEqual((await get("c","/skills/knowledge")).libraries,[]);
  assert.ok((await post("owner", k + "/index", {})).processed > 0);
  assert.equal((await post("owner", k + "/index", {})).processed, 0);
  const items = async () => (await get("a", p)).items;
  const doc = (await items()).find((i) => i.title.endsWith("/Procedure.md"));
  const sheet = (await items()).find((i) => i.title.endsWith("/Orders"));
  await push(entries, version, 1);
  await push([note("Procedure.md", "uncommitted"), note("Procedure.md", "duplicate")], version, 1, 409);
  const detail = p + "/item/" + doc.id;
  assert.equal((await get("a", detail)).text, entries[0].text);
  assert.equal((await get("a", detail)).rev, 1);
  assert.ok((await post("a", p + "/search", { query: "供应商" })).some((i) => i.id === doc.id));
  for (const op of ["save", "delete"])
    await post("a", p + "/" + op + "/" + doc.id, { rev: 1, text: "x" }, 403);
  await post("a", p + "/addRow/" + sheet.id, {}, 403);
  await post("a", p + "/publishSnapshot/" + sheet.id, { revision: table }, 403);
  assert.equal(
    (
      await post("b", p + "/analytics/" + sheet.id, {
        kind: "aggregate",
        metrics: [{ fn: "count", id: "n" }],
      })
    ).matched,
    1000,
  );
  await call("a", "PUT", "/notes/file", { path: "report.md", baseRev: 0, content: "个人成果" });
  const baseURL = "http://127.0.0.1:" + model.address().port + "/v1";
  const provider = {
    id: "MODEL",
    name: "Local",
    format: "openai",
    baseURL,
    model: "mock",
    maxTokens: 512,
    stream: false,
    extraHeaders: "",
    authStyle: "bearer",
  };
  const ops = [
    { op: "put", coll: "providers", item: provider },
    { op: "select", providerID: "MODEL" },
  ];
  await post("a", "/config/ops", { ops, secrets: { "provider.MODEL": "personal" } });
  const daily = "/conversations/" + randomUUID().toUpperCase();
  const sendDaily = async (text) => {
    await post("a", daily+"/send", {message:{
      id:randomUUID().toUpperCase(),role:"user",text,toolCalls:[],createdAt:Date.now(),isError:false,isNote:false,
    }});
    for(let i=0;i<100;i++){
      await sleep(250);
      const chat = await get("a",daily);
      if(!chat.run && chat.messages?.length) return chat.messages.at(-1);
    }
    assert.fail("Daily turn timed out");
  };
  // The user's personal provider has the very same ID as the org provider.
  const policy = (token, apiMode, status) => call(token, "PUT", o+"/policies", {apiMode}, status);
  await policy("a", "separate", 403);
  await policy("owner", "managed", 400);
  const freeAnswer = await post("a", q, question);
  assert.equal(freeAnswer.answer, "个人答复");
  assert.ok(freeAnswer.sources.some(x=>x.id===doc.id));
  assert.equal((await sendDaily("@企业运营 采购流程")).text,"个人答复");
  assert.ok(JSON.stringify(completions.at(-1).data).includes(sheet.id));
  assert.ok(calls.length >= 2 && calls.every(([,key])=>key==="Bearer personal"));
  assert.equal((await get("owner",o+"/usage")).total.runs,0);
  assert.equal((await policy("owner","separate")).policies.apiMode,"separate");
  calls.length = 0;
  // Missing org credentials/model must never enable a personal fallback.
  assert.match((await sendDaily("@企业运营 采购流程")).text,/没有可用的模型/);
  await post("a", q, question, 409);
  assert.equal(calls.length, 0);
  await post("owner", o + "/config/ops", {
    baseRev: (await get("owner",o+"/config")).rev,
    ops: [
      ...ops,
      ...["openaiEmbedding", "rerankAPI"].map((kind, i) => ({
        op: "put",
        coll: "services",
        item: { kind, id: i ? "RERANK" : "EMBED", name: kind, model: "mock", baseURL, extraHeaders: "" },
      })),
    ],
    secrets: { "provider.MODEL": secret, "service.EMBED": secret, "service.RERANK": secret },
  });
  await post("owner", "/orgs/knowledge", {});
  assert.equal((await get("owner", k)).space, space);
  for (let i = 0; i < 80; i++) {
    if (!(await get("owner", o + "/index-status")).pending) break;
    await sleep(250);
  }
  for (const member of ["a", "b"]) {
    const answer = await post(member, q, question);
    assert.ok(answer.sources.some((x) => x.id === doc.id));
    assert.deepEqual(answer.methods, ["全文", "向量", "重排"]);
    assert.equal(answer.answer, "授权资料");
  }
  assert.ok(calls.length >= 6 && calls.every(([, key]) => key === "Bearer " + secret));
  assert.equal((await get("owner", o + "/usage")).total.runs, 2);
  await post("a",q,{...question,previous:freeAnswer.previous},409);
  const spaceHistory = () => get("a",p+"/knowledge-history").then(r=>r.turns.length);
  const before = await spaceHistory();
  const privateText = "private-" + randomUUID();
  assert.equal((await sendDaily(privateText)).text, "个人答复");
  const queryMarker = "采购流程 供应商";
  const reply = await sendDaily("@企业运营 " + queryMarker);
  assert.equal(reply.text,"授权资料");
  const orgRequest = completions.at(-1);
  assert.equal(orgRequest.key,"Bearer "+secret);
  assert.deepEqual(orgRequest.data.tools.map(t=>t.function.name),["company_search"]);
  assert.ok(!JSON.stringify(orgRequest.data).includes(privateText));
  assert.ok(JSON.stringify(orgRequest.data).includes(sheet.id));
  assert.equal(await spaceHistory(), before);
  assert.equal((await sendDaily("个人问题")).text,"个人答复");
  assert.equal(completions.at(-1).key,"Bearer personal");
  assert.doesNotMatch(JSON.stringify(completions.at(-1).data.messages),/授权资料|采购流程/);
  assert.equal((await get("owner",o+"/usage")).total.runs,3);
  console.log("Daily scoped turn isolated org routing, quota and history passed");
  await post("a","/config/ops",{ops:["openaiEmbedding","rerankAPI"].map((kind,i)=>({
    op:"put",coll:"services",item:{kind,id:i?"RERANK":"EMBED",name:kind,model:"mock",baseURL,extraHeaders:""}
  })),secrets:{"service.EMBED":"private-embed","service.RERANK":"private-rerank"}});
  await policy("owner","free");
  for (const run of [()=>post("a",q,question),()=>sendDaily("@企业运营 "+queryMarker)]) {
    calls.length=0;
    await run();
    assert.equal(completions.at(-1).key,"Bearer personal");
    for(const api of ["/embeddings","/rerank"])
      assert.ok(calls.some(([url,key])=>url.endsWith(api) && key==="Bearer "+secret),api);
    for (const [,key,body] of calls) {
      if (key==="Bearer private-embed") assert.doesNotMatch(JSON.stringify(body),/采购流程|供应商|授权资料|企业运营/);
      assert.notEqual(key,"Bearer private-rerank");
    }
  }
  await policy("owner","separate");
  console.log("Personal inference shares only the organization's embedding and reranker");
  // Use R4's byline and concordance format. A mention is not a byline, and
  // works sharing a tune must survive both ranking and model output limits.
  const ci = "诗词曲赋/全宋詞/";
  const ref = n => "[[09. Chinese Literature/P09/" + ci + "000" + n + ".md|" + n + "]]";
  const work = (author, opening, n) => "## 满江红\n\n全宋詞 · 宋 · " + author +
    " · 原序 " + n + " · ci.song.0.json\n\n" + opening + "，下句。\n\n";
  const poems = [
    note("README.md","中国古典文学"),
    note(ci + "索引-001.md", "- 岳飞　" + ref(1) + "\n- 苏轼　" + ref(2) + "、" + ref(3) +
      "\n- 李清照　" + ref(3) + "、" + ref(4)),
    note(ci + "0001.md", work("岳飞", "怒发冲冠", 1) + work("岳飞", "遥望中原", 2)),
    note(ci + "0002.md", work("他人", "提及苏轼", 3) + work("苏轼", "甲篇", 4)),
    note(ci + "0003.md", work("苏轼", "乙篇", 5) + work("李清照", "丙篇", 6)),
  ];
  const ciRoot = k + "/P09";
  const {hash:ciPart} = await post("owner", ciRoot + "/part", {part:0, payload:JSON.stringify(poems)});
  const ciVersion = hash(ciPart);
  await post("owner", ciRoot + "/publish", {parts:[ciPart], version:ciVersion, previous:null, enabled:0});
  const compare = await sendDaily("@中国古典文学 把岳飞 苏轼和王安石写过的相同词牌找到 再把词全文列出来");
  assert.equal(compare.text,"授权资料");
  const comparison = completions.at(-1);
  assert.equal(comparison.key,"Bearer "+secret);
  const prompt = JSON.stringify(comparison.data.messages);
  assert.match(prompt,/王安石/);
  assert.doesNotMatch(prompt,/采购流程|个人问题/);
  assert.ok(!prompt.includes(sheet.id));
  const direct = await sendDaily("@中国古典文学 岳飞的《满江红》全文");
  assert.match(direct.text,/怒发冲冠[\s\S]+遥望中原/);
  assert.equal(completions.at(-1),comparison);
  const askCi = text => post("a", q, {text, scope:"current"});
  const yue = await askCi("把岳飞的所有词都列出来");
  assert.deepEqual(yue.methods, ["作者索引"]);
  assert.equal(yue.partial, false);
  assert.match(yue.answer, /满江红》 · 怒发冲冠[\s\S]+满江红》 · 遥望中原/);
  const stream = await fetch(dev.base + "/api" + q, {
    method:"POST", headers:{authorization:"Bearer a", accept:"application/x-ndjson", "content-type":"application/json"},
    body:JSON.stringify({text:"把苏轼的词列出来", scope:"current", previous:yue.previous}),
  });
  assert.equal(stream.status, 200);
  const events = (await stream.text()).trim().split("\n").map(s => JSON.parse(s));
  const su = events.at(-1);
  assert.ok(su.done);
  assert.equal(su.text, events.map(e => e.delta || "").join(""));
  assert.match(su.text, /甲篇[\s\S]+乙篇/);
  assert.doesNotMatch(su.text, /提及苏轼|岳飞|丙篇/);
  const citations = events.find(e => e.meta).meta.sources;
  assert.deepEqual(citations, events.find(e => e.phase === "generating").sources);
  assert.deepEqual(citations.map(s => s.title.split("/").at(-1)), ["索引-001.md","0002.md","0003.md"]);
  const full = await askCi("岳飞的《满江红》全文");
  assert.match(full.answer, /\*\*1\. 《满江红》 · 岳飞\*\*\n\n怒发冲冠，下句。/);
  assert.match(full.answer, /\*\*2\. 《满江红》 · 岳飞\*\*\n\n遥望中原，下句。/);
  assert.doesNotMatch(full.answer, /原序|ci\.song|\.md/);
  const incomplete = await askCi("李清照有多少首词？");
  assert.equal(incomplete.partial, true);
  assert.match(incomplete.answer, /不能据此确定总数/);
  assert.doesNotMatch(incomplete.answer, /丙篇/);
  assert.equal((await askCi("赏析岳飞的词")).answer, "授权资料");
  await post("owner", ciRoot + "/disable", {version:ciVersion,previous:ciVersion,enabled:1});
  assert.equal((await askCi("把岳飞的所有词都列出来")).answer, "授权资料");
  const stale = packs.find(p => p.pack === "03");
  await post("owner", manager, {action:"uninstall", selection:[stale]}, 409);
  const fresh = (await get("owner", manager)).packs.find(p => p.pack === "03");
  await post("owner", manager, {action:"uninstall", selection:[fresh]}, 202);
  for (let i = 0; i < 60 && (await get("owner", manager)).job.state === "running"; i++) await sleep(100);
  assert.equal((await get("owner", manager)).job.state, "done");
  assert.deepEqual((await get("a","/skills/knowledge")).libraries,[]);
  await get("a", detail, 404);
  await push([note("Procedure.md", "采购流程 第二版"), entries[1]], version, 0);
  assert.equal((await get("a", detail)).text, "采购流程 第二版");
  await call("owner", "DELETE", o + "/members/alice");
  await get("a", detail, 404);
  await post("a", q, question, 403);
  console.log("knowledge permissions, updates and organization services passed");
} finally {
  model.close();
  model.closeAllConnections();
  await dev.stop();
}
const occupied = await teamHost(18771, "owner", users, true);
try {
  const { org } = await occupied.api("POST", "/orgs", { name: "Existing" });
  await assert.rejects(occupied.api("POST", "/orgs/knowledge", {}), /409/);
  assert.equal((await occupied.api("GET", "/o/" + org.id)).name, "Existing");
} finally {
  await occupied.stop();
}
const multi = await teamHost(18772, "owner", users, true, { single: false, curated: true });
try {
  await assert.rejects(multi.api("POST", "/orgs", { name: "Ardelva Knowledge" }), /403/);
  const { org: customer } = await multi.api("POST", "/orgs", { name: "Existing organization" });
  const { org } = await multi.api("POST", "/orgs/knowledge", {});
  assert.notEqual(org.id, customer.id);
  assert.equal(org.id, "o-ardelvaknowledge0001");
  assert.equal(org.name, "Ardelva Community");
  assert.equal((await multi.api("POST", "/orgs", { knowledge: true })).org.id, org.id);
  const catalog = await multi.api("GET", "/o/" + org.id + "/knowledge");
  assert.equal(catalog.sources.length, 19);
  assert.equal(catalog.canManageCredentials, true);
  await checkManagerSelection(multi, org.id);
  const asMember = (path, method = "GET") => fetch(multi.base + "/api" + path, {
    method, headers: {authorization:"Bearer a","content-type":"application/json"},
    body: method === "POST" ? "{}" : undefined,
  });
  assert.equal((await (await asMember("/orgs")).json()).communityAvailable, true);
  const joined = await asMember("/orgs/community", "POST");
  assert.equal(joined.status, 200);
  assert.deepEqual((await joined.json()).org, {...org,role:"member"});
  assert.equal((await asMember("/o/"+customer.id)).status, 404);
  const listing = await (await asMember("/o/"+org.id+"/spaces")).json();
  assert.equal(listing.spaces[0].role, "reader");
  const source = "/o/"+org.id+"/knowledge/M04";
  const payload = JSON.stringify(Array.from({length:100},(_,i)=>note("Guide-"+i+".md","body-"+i)));
  const {hash:part}=await multi.api("POST",source+"/part",{part:0,payload});
  await multi.api("POST",source+"/publish",{parts:[part],version:hash(part),previous:null,enabled:0});
  const folder="/o/"+org.id+"/spaces/"+listing.spaces[0].id+"?page=1";
  const page=async suffix=>(await asMember(folder+suffix)).json();
  const firstPage=await page("");
  assert.equal(firstPage.items.length,100);
  assert.equal(firstPage.more,true);
  const preview=await page("&batch=1&overview=1");
  assert.equal(preview.items.length,8);
  assert.equal(preview.more,false);
  const full=await page("&batch=1&since="+encodeURIComponent(preview.itemCursor));
  assert.equal(full.unchanged,false);
  assert.equal(full.more,false);
  assert.ok(full.items.length>100);
  const visible=full.items.filter(i=>!i.deleted&&!/^(技能|模板)\//.test(i.title));
  assert.deepEqual(preview.items.map(i=>i.id),visible.slice(0,8).map(i=>i.id));
  assert.equal(preview.overview.notes+preview.overview.tables+preview.overview.files,visible.length);
  assert.ok(Array.isArray(preview.overview.topics) && preview.overview.topics.length >= 1);
  assert.ok(Array.isArray(preview.overview.recentItems) && preview.overview.recentItems.length > 0);
  assert.equal(preview.overview.recentItems.some(i=>/(^|\/)readme\.md$/i.test(i.title)), false);
  assert.ok(preview.overview.recent30d > 0 && typeof preview.overview.updated === "number");
  assert.ok(preview.search && preview.search.indexed === true && preview.search.eligible > 0);
  assert.equal(full.search, undefined);
  const unchangedNoSearch = await page("&batch=1&since="+encodeURIComponent(full.itemCursor));
  assert.equal(unchangedNoSearch.unchanged,true);
  assert.equal(unchangedNoSearch.search, undefined);
  const unchangedConditional = await page("&batch=1&since="+encodeURIComponent(full.itemCursor)+"&search=changed");
  assert.equal(unchangedConditional.unchanged,true);
  assert.equal(unchangedConditional.search, undefined);
  const unchangedExplicitSearch = await page("&batch=1&since="+encodeURIComponent(full.itemCursor)+"&search=1");
  assert.equal(unchangedExplicitSearch.unchanged,true);
  assert.ok(unchangedExplicitSearch.search && unchangedExplicitSearch.search.eligible > 0);
  assert.deepEqual(firstPage.items.concat((await page("&start=100")).items),full.items);
  assert.equal((await asMember("/o/"+org.id+"/knowledge/index","POST")).status,403);
  assert.equal((await multi.api("GET", "/o/" + customer.id)).policies.teamPersonalApi, "on");
  assert.equal((await multi.api("GET", "/o/" + org.id)).policies.apiMode, "free");
  assert.equal((await multi.api("GET", "/o/" + org.id + "/spaces")).spaces.length, 1);
  await assert.rejects(multi.api("GET", "/o/" + customer.id + "/knowledge"), /404/);
  await multi.api("POST", "/o/" + org.id + "/knowledge/index", {});
} finally {
  await multi.stop();
}
const managed = await teamHost(18773, "owner", { member: "member" }, true, { managed: true });
try {
  const { org } = await managed.api("POST", "/orgs/knowledge", {});
  const o = "/o/" + org.id;
  const { space } = await managed.api("GET", o + "/knowledge");
  const { code } = await managed.api("POST", o + "/invite-links", { role: "member", days: 1, maxUses: 1 });
  const res = await fetch(managed.base + "/api/orgs/join", {
    method: "POST",
    headers: { authorization: "Bearer member", "content-type": "application/json" },
    body: JSON.stringify({ code }),
  });
  assert.ok(res.ok);
  const revision = execFileSync(
    "python3",
    ["-B", "selfhost/analytics/synthetic.py", join(managed.data, stateDirectory), org.id, space, "1000"],
    { encoding: "utf8" },
  ).trim();
  const base = o + "/spaces/" + space + "/";
  const { id } = await managed.api("POST", base + "create", { kind: "table", title: "Orders", revision });
  const sum = {
    kind: "aggregate",
    metrics: [
      { fn: "count", id: "n" },
      { fn: "sum", columnId: "amount", id: "sales" },
    ],
  };
  const expected = (await managed.api("POST", base + "analytics/" + id, sum)).rows[0];
  const route = o + "/knowledge/P08";
  const root = "Skills/p08-test/";
  const marker = "sample_for_company_skill";
  const payload = JSON.stringify([
    note(root + "SKILL.md", "---\nname: 测试技能\ndescription: 测试\n---\n读取 scripts/run.py"),
    note(root + "scripts/run.py", "# " + marker + "\ndef calculate(n): return n + 1"),
    note("Templates/P08/test.md", "copy to personal library"),
    note("README.md","周易 知识包检索标记"),
    {path:"SampleLedger",revision,hash:revision},
  ]);
  const { hash: part } = await managed.api("POST", route + "/part", { part: 0, payload });
  const version = hash(part);
  await managed.api("POST", route + "/publish", { parts: [part], version, previous: null, enabled: 0 });
  const entries = async () => {
    const response = await fetch(managed.base + "/api" + o + "/spaces/" + space, {
      headers: { authorization: "Bearer member" },
    });
    assert.equal(response.status, 200);
    return (await response.json()).items;
  };
  const skill = (await entries()).find((item) => item.title === root + "SKILL.md");
  assert.ok(skill);
  const ledger=(await entries()).find(i=>i.title.endsWith("/SampleLedger"));
  assert.ok(ledger);
  const { checkAgent } = await import("./analytics-agent.mjs");
  const previous = await checkAgent(managed, {
    org: org.id,
    space,
    id,
    revision,
    sum,
    expected,
    managed: true,
    skills: [{ id: skill.id, marker }],
    packTable:ledger.id,
    sandbox: Boolean(process.env.SELFHOST_SANDBOX_IMAGE),
  });
  await managed.api("POST", route + "/disable", { version, previous: version, enabled: 1 });
  assert.ok(previous);
  const headers = { authorization: "Bearer member", "content-type": "application/json" };
  const history = await fetch(managed.base + "/api" + base + "knowledge-history", { headers });
  assert.equal(history.status, 200);
  assert.equal((await history.json()).turns.length, 0);
  const resume = await fetch(managed.base + "/api" + base + "knowledge/" + space, {
    method: "POST", headers, body: JSON.stringify({ scope: "current", text: "继续", previous }),
  });
  assert.equal(resume.status, 409);

  assert.ok(
    !(await entries()).some((item) => item.title.startsWith(root) || item.title.startsWith("Templates/P08/")),
  );
} finally {
  await managed.stop();
}

// Run only on hosts explicitly configured for the local image.
if (process.env.SELFHOST_SANDBOX_IMAGE) {
  const { sandboxBinding } = await import("../selfhost/sandbox.mjs");
  const binary = process.env.WRANGLER_DOCKER_BIN || "docker";
  const docker = (...args) => execFileSync(binary, args, { encoding: "utf8" }).trim();
  const host = process.env.DOCKER_HOST || docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}");
  const image = docker("--host", host, "image", "inspect", "--format", "{{.Id}}", "--", process.env.SELFHOST_SANDBOX_IMAGE);
  const sandbox = sandboxBinding(image, host, binary);
  const call = (key, action, file = "", body = "", seconds = 10) => sandbox(
    new Request("http://sandbox/" + action, {
      method: "POST", body,
      headers: { box: key.repeat(64), run: "job", file: encodeURIComponent(file), seconds: String(seconds) },
    }),
  );
  try {
    for (const key of ["a", "b"]) assert.equal(await (await call(key, "prepare")).json(), true);
    assert.equal((await call("a", "read", "/workspace/../etc/passwd")).status, 400);
    const file = "/workspace/input/例.txt";
    assert.ok((await call("a", "write", file, "样例")).ok);
    assert.equal(await (await call("a", "read", file)).text(), "样例");
    assert.deepEqual(await (await call("b", "list", "/workspace/input")).json(), []);
    // The full image runs as an unprivileged user even when the build host has umask 0077.
    const smoke = await call("a", "run", "", [
      "import os, pathlib",
      "if os.environ.get('PLAYWRIGHT_BROWSERS_PATH'):",
      "    import pandas, openpyxl, matplotlib, pymupdf",
      "    assert pathlib.Path('/opt/print-web/index.html').read_bytes()",
      "    assert pandas.Series([225, 100]).mul(89).div(100).tolist() == [200.25, 89.0]",
    ].join("\n"), 60);
    const report = await smoke.json();
    assert.equal(report.exitCode, 0, report.stderr);
    const run = await call("a", "run", "", "import time; time.sleep(5)", 1);
    assert.equal((await run.json()).timedOut, true);
    assert.equal((await call("a", "read", file)).status, 410);
    const pending = call("b", "run", "", "import time; time.sleep(15)");
    await sleep(500);
    assert.ok((await call("b", "abort")).ok);
    assert.equal((await pending).ok, false);
    assert.equal((await call("b", "list")).status, 410);
    console.log("Docker session isolation, timeout and cancellation passed");
  } finally {
    await sandbox.stop();
  }
}

// Exercise the launcher independently of the network and of any real deployment secrets.
{
  const data = mkdtempSync(join(tmpdir(), "knowledge-credentials-"));
  const file = join(data, "knowledge", ".github-token");
  const candidate = randomUUID(), replacement = randomUUID();
  let owner = true, probeCount = 0, onProbe;
  const manage = knowledgeManager(data, "http://127.0.0.1", {
    repository:"org/repo",
    async authorize(url, options) {
      if (options.method === "POST") assert.equal(options.body, "{}");
      return Response.json({canManageCredentials:owner,sources:[{id:"P08",mode:"bundled",category:"08"}]});
    },
    async probe({repository,token}) {
      assert.equal(repository, "org/repo");
      probeCount++;
      await onProbe?.();
      return token === "bad" ? {code:"access"} : {code:"ok",count:11,tag:"test"};
    },
  });
  const server = createServer((req,res)=>manage(req,res,"test"));
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  try {
    const call = async (body, status=200) => {
      const res = await fetch("http://127.0.0.1:"+server.address().port, body && {
        method:"POST", body:JSON.stringify({action:"credential",...body}),
      });
      assert.equal(res.status,status);
      assert.equal(res.headers.get("cache-control"),"no-store");
      const raw = await res.text();
      assert.ok(!raw.includes(candidate) && !raw.includes(replacement));
      return JSON.parse(raw);
    };
    const initial = (await call()).credential;
    const save = {operation:"save",revision:initial.revision,token:candidate};
    owner=false;
    assert.equal((await call()).credential,undefined);
    await call(save,403);
    owner=true;
    await call({...save,repository:"override/repo"},400);
    assert.equal(probeCount,0);
    await call({...save,operation:"test"});
    assert.ok(!existsSync(file));
    onProbe = async () => { await call(save,409); owner=false; };
    await call(save,403);
    assert.ok(!existsSync(file));
    owner=true;
    onProbe=undefined;
    const saved=(await call(save)).credential;
    assert.equal(statSync(file).mode & 0o777,0o600);
    assert.equal(readFileSync(file,"utf8"),candidate);
    assert.ok((await call()).packs[0].allowed.includes("install"));
    await call({operation:"test",revision:saved.revision});
    await call({...save,token:"bad",revision:saved.revision},422);
    assert.equal(readFileSync(file,"utf8"),candidate);
    const rotated=(await call({...save,token:replacement,revision:saved.revision})).credential;
    assert.equal(readFileSync(file,"utf8"),replacement);
    await call({operation:"remove",revision:saved.revision},409);
    const archive=join(data,"knowledge","P01.tar.gz");
    writeFileSync(archive,"offline");
    await call({operation:"remove",revision:rotated.revision});
    assert.equal((await call()).credential.configured,false);
    assert.ok(!(await call()).packs[0].allowed.includes("install"));
    assert.ok(!existsSync(file));
    assert.equal(readFileSync(archive,"utf8"),"offline");
    console.log("Release credential access, validation, rotation, conflict and removal passed");
  } finally {
    server.close();
    rmSync(data,{recursive:true,force:true});
  }
}

// Drive the shipped client. Simulate the release transport and asynchronous
// completion so CI never needs a private token or the production corpus.
async function checkManagerSelection(host, org) {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ locale: "zh-CN", viewport: {width:390, height:850} });
    const path = "/o/" + org + "/knowledge/manager";
    const status = await host.api("GET", path);
    const button = name => page.getByRole("button", { name, exact:true });
    await page.route("**/api" + path, route => {
      if (route.request().method() === "GET") {
        if (status.job) status.job.state = "done";
        return route.fulfill({ json:status });
      }
      const body = route.request().postDataJSON();
      if (body.action === "credential" && body.operation === "save") {
        status.credential.configured = true;
        for (const pack of status.packs) {
          pack.allowed = ["install","verify"];
          for (const item of pack.items) item.ready = true;
        }
        return route.fulfill({ json:{ tag:"test", count:11 } });
      }
      if (body.action === "install") {
        const packs = body.selection.map(s => s.pack);
        status.job = { action:"install", state:"running", started:Date.now(), packs };
        for (const pack of status.packs.filter(p => packs.includes(p.pack))) {
          pack.allowed = ["verify","uninstall"];
          for (const item of pack.items) item.current = item.latest;
        }
        return route.fulfill({ status:202, json:{ job:status.job, packs:status.packs } });
      }
      return route.abort();
    });
    await page.goto(host.base+"/chat");
    const login = page.getByPlaceholder("访问令牌");
    await login.fill(host.token);
    await button("进入").click();
    await login.waitFor({state:"hidden"});
    await page.goto(host.base+"/org/"+org+"?tab=knowledge");
    await button("配置凭据").click();
    const token = page.getByPlaceholder("GitHub 只读令牌");
    assert.equal(await token.getAttribute("type"), "password");
    await token.fill(randomUUID());
    await button("验证并保存").click();
    await page.getByText(/凭据已验证并保存/).waitFor();
    const boxes = page.locator(".km-row input");
    await boxes.nth(0).check();
    await button("安装").click();
    await button("安装").last().click();
    await page.locator(".km-row[data-installed=true][data-selected=false]").waitFor();
    assert.equal(await boxes.nth(0).isChecked(), false);
    await boxes.nth(1).check();
    assert.ok(await button("安装").isEnabled());
    await boxes.nth(0).check();
    assert.ok(await button("安装 · 1").isEnabled());
    await page.getByRole("button",{name:/全选待安装/}).click();
    assert.equal(await page.locator(".km-row input:checked").count(),10);
    assert.equal(await boxes.nth(0).isChecked(),false);
    assert.ok(await page.locator(".km").evaluate(el => el.scrollWidth <= el.clientWidth+2));
  } finally {
    await browser.close();
  }
}
