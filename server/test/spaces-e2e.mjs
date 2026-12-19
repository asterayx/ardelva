import assert from "node:assert/strict";
import http from "node:http";
import { startDevServer } from "./embed/host.mjs";
const dev = await startDevServer(18872, "team-owner", { "member-token": "member", "guest-token": "guest" }, "ORG_INTERNAL_AI_URLS=http://127.0.0.1:18873/v1\n");
let input, onRequest;
const llm = http.createServer((req, res) => {
  let data = "";
  req.on("data", (d) => (data += d));
  req.on("end", async () => {
    input = data;
    await onRequest?.();
    if (JSON.parse(data).stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('data: {"choices":[{"delta":{"content":"团队答复"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "团队答复" } }] }));
    }
  });
});
await new Promise((r) => llm.listen(18873, "127.0.0.1", r));
try {
  const { api } = dev;
  const { org } = await api("POST", "/orgs", { name: "studio" });
  const prefix = "/o/" + org.id;
  const { code } = await api("POST", prefix + "/invite-links", { role: "member", days: 1, maxUses: 5 });
  const call = async (token, path, data, status = 200) => {
    const r = await fetch(dev.base + "/api" + path, {
      method: data ? "POST" : "GET",
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify(data),
    });
    const result = await r.json();
    assert.equal(r.status, status, path + " " + JSON.stringify(result).slice(0, 150));
    return result;
  };
  for (const name of ["member", "guest"]) await call(name + "-token", "/orgs/join", { code });
  const base = prefix + "/spaces";
  const { id } = await call("member-token", base, { name: "Design" });
  const req = (token) => (op, data, status) => call(token, base + "/" + id + (op ? "/" + op : ""), data, status);
  const owner = req("member-token"),
    user = req("team-owner"),
    guest = req("guest-token");
  await user("", undefined, 404);
  const across = (query, token = "team-owner") => call(token, base + "/search", { query });
  await owner("create", { title: "ownerOnly", kind: "note" });
  const first = await call("member-token", base + "/" + id + "?page=1");
  assert.equal(first.items.length, 1);
  const poll = "?page=1&since=" + encodeURIComponent(first.itemCursor);
  const unchanged = await call("member-token", base + "/" + id + poll);
  assert.equal(unchanged.unchanged, true);
  assert.deepEqual(unchanged.items, []);
  await call("guest-token", base + "/" + id + poll, undefined, 404);
  assert.deepEqual(await across("ownerOnly"), []);
  await user("request", {});
  assert.equal((await owner("")).pending.length, 1);
  await owner("access", { subject: "u:tester", role: "editor", version: 1 });
  await owner("access", { subject: "u:guest", role: "reader", version: 2 });
  await guest("create", { title: "test", kind: "note" }, 403);
  await user("access", { subject: "*", role: "admin", version: 3 }, 403);
  console.log("✓ private space, admin isolation, access request, role enforcement");
  const create = (kind, extra = {}) =>
    owner("create", { title: "Project " + kind, kind, ...extra }).then((r) => r.id);
  const note = await create("note", { text: "A\nB\nC" });
  await owner("save/" + note, { rev: 1, text: "D\nB\nC" });
  assert.equal((await user("save/" + note, { rev: 1, text: "A\nB\nE" })).merged, true);
  assert.equal((await user("item/" + note)).text, "D\nB\nE");
  await user("save/" + note, { rev: 1, text: "X\nB\nC" }, 409);
  assert.equal((await user("version/" + note + "/1")).text, "A\nB\nC");
  await guest("create", { kind: "file", title: "denied", bytes: btoa("not permitted") }, 403);
  await owner("create", { kind: "file", title: "invalid", bytes: "bad" }, 400);
  const file = await create("file", { bytes: btoa("file bytes") });
  const binary = btoa(String.fromCharCode(0, 255, 32, 1).repeat(120001));
  const large = await create("file", { bytes: binary, key: "u/other/att" });
  assert.equal((await guest("file/" + large)).bytes, binary);
  assert.equal(atob((await user("file/" + file)).bytes), "file bytes");
  await owner("delete/" + file, { rev: 1 });
  await user("file/" + file, undefined, 404);
  await owner("restore/" + file, { rev: 2 });
  assert.equal(atob((await user("file/" + file)).bytes), "file bytes");
  console.log("✓ three-way merge, overlapping edit, file, trash and restore");
  const table = await create("table", { fields: ["项目", "金额"] });
  await owner("addRow/" + table, {});
  const getSheet = async (u) => (await u("item/" + table)).sheet;
  const { fields, rows } = await getSheet(owner);
  const [a, b] = fields.map((f) => f.id);
  const row = rows[0].id,
    edit = (who, field, value, status) => who("cell/" + table, { row, field, version: 0, value }, status);
  await Promise.all([edit(owner, a, "a"), edit(user, b, "sensitive")]);
  const conflict = await edit(user, a, "b", 409);
  assert.equal(conflict.current, "a");
  const rev = Math.max(...Object.values((await getSheet(owner)).rows[0].versions));
  await owner("deleteRow/" + table, { row, deleted: 0, rev: 0 }, 409);
  await owner("deleteRow/" + table, { row, deleted: 0, rev });
  assert.equal((await getSheet(user)).rows.length, 0);
  await edit(user, a, "hidden", 409);
  const deleted = (await getSheet(owner)).rows[0].deleted;
  await owner("restoreRow/" + table, { row, deleted, rev });
  assert.equal((await getSheet(user)).rows[0].cells[b], "sensitive");
  await owner("columns/" + table, { rev: 1, access: { [a]: "read", [b]: "hidden" } });
  assert.doesNotMatch(JSON.stringify(await getSheet(user)), /sensitive|金额/);
  assert.deepEqual(await user("search", { query: "sensitive" }), []);
  assert.deepEqual(await across("sensitive"), []);
  assert.equal((await across("sensitive", "member-token"))[0].item.id, table);
  assert.deepEqual(
    (await user("")).people
      .filter((p) => p.canEdit)
      .map((p) => p.id)
      .sort(),
    ["member", "tester"],
  );
  await edit(user, a, "x", 403);
  await owner("columns/" + table, { rev: 2, access: { [a]: "edit", [b]: "hidden" }, ownOnly: true });
  assert.equal((await getSheet(user)).rows.length, 0);
  await edit(user, a, "x", 404);
  await user("view/" + table, { query: "personal" });
  assert.equal((await getSheet(owner)).view, "");
  console.log("✓ independent fields, conflict, hidden fields, row isolation, search and views");
  const message={text:"comment",mention:"member",operation:crypto.randomUUID()};
  await user("comment/"+note,message);
  await user("comment/"+note,message);
  await user("comment/"+note,{...message,text:"changed"},409);
  assert.equal((await user("item/"+note)).comments.length,1);
  assert.equal((await owner("")).notices.length, 1);
  await owner("seen", {});
  const resolve={comment:message.operation,operation:crypto.randomUUID(),version:0,resolved:true};
  await owner("resolve/"+note,resolve);
  await owner("resolve/"+note,resolve);
  assert.equal((await user("item/"+note)).comments[0].resolved,1);
  await owner("resolve/"+note,{...resolve,operation:crypto.randomUUID(),version:1,resolved:false});
  await owner("resolve/"+note,resolve);
  assert.equal((await user("item/"+note)).comments[0].resolved,0);
  const thread=await create("note",{title:"分页讨论"});
  const firstComment=crypto.randomUUID();
  await owner("comment/"+thread,{operation:firstComment,text:"开始"});
  for(let i=0;i<50;i++)await owner("comment/"+thread,{text:"回复"+i,reply:firstComment,operation:crypto.randomUUID()});
  const newest=await user("detail/"+thread);
  assert.equal(newest.commentCount,51);
  assert.equal(newest.comments.length,50);
  assert.equal(newest.comments[0].quoted,"开始");
  await owner("comment/"+thread,{text:"新增消息",operation:crypto.randomUUID()});
  const older=await user("detail/"+thread+"?commentsBefore="+newest.commentsBefore);
  assert.deepEqual(older.comments.map(c=>c.id),[firstComment]);
  assert.equal(older.commentsBefore,null);
  assert.equal(older.text,undefined);
  const task = await create("task", { assignee: "tester", due: "2027-02-03" });
  let taskItem = await owner("item/" + task);
  assert.match(taskItem.text, /^- \[ \] Project task @/);
  assert.match(taskItem.text, /📅 2027-02-03/);
  await owner("save/" + task, { rev: 1, text: "- [x] Review @member 📅 2027-03-04\n\nDetails" });
  taskItem = await owner("item/" + task);
  assert.equal(taskItem.done, true);
  assert.equal(taskItem.assignee, "member");
  assert.equal(taskItem.due, "2027-03-04");
  await owner("save/" + task, { rev: 1, text: "- [ ] stale @tester" }, 409);
  await guest("save/" + task, { rev: 2, text: "- [ ] forbidden @tester" }, 403);
  await owner("save/" + task, { rev: 2, text: "- [ ] invalid @unknown" }, 400);
  await owner("task/" + task, { rev: 2, assignee: "tester", due: "", done: false });
  taskItem = await owner("item/" + task);
  assert.match(taskItem.text, /^- \[ \] @\S+ Review/);
  assert.ok(!taskItem.text.includes("📅"));
  assert.equal(taskItem.assignee, "tester");
  await create("meeting", { text: "private meeting" });
  const memory = await create("memory", { text: "agreed policy" });
  await owner("approve/" + memory, { rev: 1 });
  const unapproved=await create("memory", { text: "not yet approved" });
  const chat = await create("chat");
  await user("ask/" + chat, { text: "help" }, 409);
  await user("answer/" + chat, { text: "query", answer: "fake" }, 403);
  assert.equal((await user("item/" + chat)).comments.length, 0);
  const pid = crypto.randomUUID().toUpperCase();
  const provider = {
    id: pid,
    name: "团队模型",
    format: "openai",
    baseURL: "http://127.0.0.1:18873/v1",
    model: "org-model",
    maxTokens: 1000,
    stream: true,
    extraHeaders: "",
    anthropicVersion: "",
    authStyle: "bearer",
    thinkingSummary: false,
    effort: "",
    refusalFallback: false,
    serverWebSearch: false,
  };
  await api("POST", prefix + "/config/ops", {
    baseRev: 0,
    ops: [
      { op: "put", coll: "providers", item: provider },
      { op: "select", providerID: pid },
    ],
    secrets: { ["provider." + pid]: "test-only" },
  });
  // 同一用户有个人核心记忆，另一个可读空间也有批准的记忆。
  await api("POST", "/memory", { content: "privateOrchid", core: true });
  const other = await api("POST", base, { name: "Other" });
  const otherRoom = base + "/" + other.id;
  const otherMemory = await api("POST", otherRoom + "/create", {
    title: "Other rule", kind: "memory", text: "otherOrchid",
  });
  await api("POST", otherRoom + "/approve/" + otherMemory.id, { rev: 1 });
  assert.equal((await user("item/" + unapproved)).text, "not yet approved");
  await user("approve/" + unapproved, { rev: 1 }, 403);
  await user("ask/" + chat, { text: "help", sources: [note, unapproved, otherMemory.id] });
  assert.match(input, /agreed policy/);
  assert.doesNotMatch(input, /sourceRevisions/);
  assert.doesNotMatch(input, /not yet approved|private meeting|sensitive|privateOrchid|otherOrchid/);
  assert.equal((await user("item/" + chat)).comments.at(-1).text, "团队答复");
  // A private summary never enters team chat, and hidden fields cannot be submitted to the provider.
  const stats = await user("analyze/" + table, { fn: "count" });
  assert.equal(stats.answer, "团队答复");
  assert.doesNotMatch(input, /sensitive|agreed policy|private meeting/);
  const sent = input;
  await user("analyze/" + table, { fn: "sum", field: b }, 400);
  assert.equal(input, sent);
  assert.equal((await user("item/" + chat)).comments.length, 2);
  await user("review/"+note,{rev:3,text:"review-one",action:"change"})
  await user("synthesize/"+unapproved,{mode:"log"},403)
  await guest("synthesize/"+note,{mode:"log"},403)
  await user("evidence/"+note,{mode:"log"},403)
  const summary=await user("synthesize/"+note,{mode:"open"})
  assert.equal(summary.answer,"团队答复")
  assert.match(input,/review-one/)
  await user("synthesize/"+note,{mode:"diff"})
  assert.match(input,/previous/)
  const kb=await api("POST",base,{name:"知识共享"})
  const source=await api("POST",base+"/"+kb.id+"/create",{kind:"note",title:"文档",text:"selected-evidence"})
  const knowledge={mode:"knowledge",sources:[{space:kb.id,id:source.id},{space:id,id:note}],question:"提炼要点"}
  await owner("synthesize/"+note,knowledge,403)
  await user("synthesize/"+note,knowledge)
  assert.match(input,/selected-evidence/)
  assert.doesNotMatch(input,/sensitive|private meeting|not yet approved/)
  assert.equal((await user("item/"+note)).comments.filter(c=>c.ai).length,0)
  // 模型收到上下文后、回复之前撤销批准，不允许把过期回答写进讨论。
  onRequest = () => owner("approve/" + memory, { rev: 2 });
  await user("ask/" + chat, { text: "before withdrawal" }, 409);
  onRequest = undefined;
  assert.match(input, /agreed policy/);
  // The existing AI reply depended on the withdrawn memory. Only the original
  // human question survives. The new in-flight question never committed.
  const afterWithdrawal = (await user("item/" + chat)).comments;
  assert.deepEqual(afterWithdrawal.map(c => [c.ai,c.text]), [[0,"help"]]);
  await user("ask/" + chat, { text: "after withdrawal", sources: [memory] });
  assert.doesNotMatch(input, /agreed policy|团队答复/);
  await owner("approve/" + memory, { rev: 3 });
  await owner("save/" + memory, { rev: 4, text: "updated policy" });
  await user("ask/" + chat, { text: "after edit" });
  assert.doesNotMatch(input, /updated policy|agreed policy/);
  await owner("approve/" + memory, { rev: 5 });
  await user("ask/" + chat, { text: "approved again" });
  assert.match(input, /updated policy/);
  const personal = await api("GET", "/memory");
  assert.equal(personal.conversationChunks, 0);
  const hits = await api("POST", "/memory/search", { query: "privateOrchid otherOrchid policy" });
  assert.deepEqual(hits.hits.map(h => h.memory?.content), ["privateOrchid"]);
  assert.deepEqual(personal.memories.map(m => m.content), ["privateOrchid"]);
  assert.doesNotMatch(JSON.stringify(personal.pending), /policy|团队答复/);
  console.log("✓ personal and space memory isolation, withdrawal during generation, reapproval");
  const group = await api("POST", prefix + "/groups", { name: "Design" });
  const groupPath = prefix + "/groups/" + group.id + "/members";
  await api("PUT", groupPath, { userIds: ["guest"] });
  await owner("access", { version: 3, subject: "g:" + group.id, role: "editor" });
  assert.equal((await guest("")).role, "editor");
  await api("PUT", groupPath, { userIds: [] });
  assert.equal((await guest("")).role, "reader");
  await guest("comment/" + note, { text: "no" }, 403);
  await api("DELETE", prefix + "/members/guest");
  await guest("item/" + note, undefined, 404);
  await guest("search", { query: "Project" }, 404);
  await owner("access", { version: 4, subject: "u:tester", role: "owner" });
  assert.equal((await user("")).role, "owner");
  assert.equal((await owner("")).role, "admin");
  await owner("archive", { version: 5 }, 403);
  await user("archive", { version: 5 });
  assert.deepEqual(await across("Project"), []);
  await user("", undefined, 403);
  await owner("access", { version: 6, subject: "*", role: "editor" }, 403);
  await user("archive", { version: 6 });
  assert.equal((await user("")).role, "owner");
  console.log("✓ notification, tasks, meeting, approved memory, isolated mock AI, removal and archive");
} finally {
  llm.close();
  dev.stop();
}
