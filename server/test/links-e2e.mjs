import assert from "node:assert/strict";
import { startDevServer } from "./embed/host.mjs";
const dev = await startDevServer(18831, "test-owner", { "test-reader": "reader", "test-other": "other" });
const { api, base } = dev;
async function request(path, body, token, expected = 200) {
  const r = await fetch(base + "/api" + path, { method: "POST", headers: {
    "content-type": "application/json", ...(token && { authorization: "Bearer " + token }),
  }, body: JSON.stringify(body) });
  const data = await r.json();
  assert.equal(r.status, expected, JSON.stringify(data).slice(0, 140));
  return data;
}
const shareKey = (raw) => {
  const u = new URL(raw);
  return u.hash ? u.hash.slice(1) : u.pathname.replace(/^\/l\//, "");
};
const read = (item, token, status, extra = {}) => request(token ? "/links/read" : "/link/read",
  { key: shareKey(item.url), viewer: "tester", ...extra }, token, status);
try {
  await request("/link/read", { key: "bad-key" }, null, 404);
  const table = await api("POST", "/tables", { name: "分享测试", columns: [{ name: "公开", type: "text" }, { name: "秘密", type: "number" }] });
  const endpoint = "/tables/" + table.id;
  const inserted = await api("POST", endpoint + "/rows", { rows: [{ 公开: "visible", 秘密: 123 }, { 公开: "filtered", 秘密: 1 }] });
  const v = { ...table.views[0], hidden: [table.columns[1].id], filters: [{ column: table.columns[1].id, op: "gte", value: 100 }] };
  await api("PATCH", endpoint, { views: [v] });
  const target = { kind: "table", source: table.id + ":" + v.id };
  const previewTable = () => api("POST", "/links/preview", target);
  const initial = await previewTable();
  assert.deepEqual(initial.content.table.rows, [["visible"]]);
  assert.deepEqual(initial.content.table.columns, ["公开"]);
  const shareTable = mode => api("POST", "/links", { ...target, mode, public: true, revision: initial.revision });
  const [tl, tf, tp] = await Promise.all(["live", "fixed", "publish"].map(shareTable));
  await api("PATCH", endpoint + "/rows/" + inserted.rows[0].id, { values: { 公开: "new" } });
  await assert.rejects(shareTable("live"), /409/);
  assert.deepEqual((await read(tl)).content.table.rows, [["new"]]);
  assert.deepEqual((await read(tp)).content, initial.content);
  await api("POST", "/links/" + tp.link.id + "/publish", { ...target, version: 1, revision: (await previewTable()).revision });
  assert.deepEqual((await read(tp)).content.table.rows, [["new"]]);
  await api("DELETE", endpoint);
  await api("POST", endpoint + "/restore");
  await read(tl, null, 404);
  assert.deepEqual((await read(tf)).content, initial.content);
  const synced = await api("POST", "/links", { ...target, mode: "live", public: true, revision: (await previewTable()).revision });
  const page = await api("POST", "/personal/tables", { since: 0 });
  const def = page.items.find(item => item.id === table.id);
  const removed = await api("POST", "/personal/tables", { since: page.seq, items: [{ ...def, deleted: true }] });
  await api("POST", "/personal/tables", { since: removed.seq, items: [def] });
  await read(synced, null, 404);
  assert.deepEqual((await previewTable()).content.table.rows, [["new"]]);
  for (const item of [tf, tp]) await api("DELETE", "/links/" + item.link.id);
  console.log("✓ table visibility, stale preview, snapshots and permanent live revocation");

  const path = "内部目录/计划.md";
  const { note } = await api("PUT", "/notes/file", { path, baseRev: 0, content: "---\nprivate: secret\n---\n第一版\n~~~tasks\nsecret\n~~~" });
  const ref = { source: note.id, kind: "note" };
  const preview = () => api("POST", "/links/preview", ref);
  const first = await preview();
  const create = (mode, revision = first.revision, org) => api("POST", "/links", { ...ref, mode, revision, public: !org, org });
  const [live, fixed, publish] = await Promise.all(["live", "fixed", "publish"].map(m => create(m)));
  // 公开未加锁链接采用路径式地址 /l/<key>，社媒爬虫可直接拿到 Open Graph 标题、摘要和动态 1200x630 PNG，且不计入阅读/访问
  assert.ok(new URL(fixed.url).pathname.startsWith("/l/") && !new URL(fixed.url).hash);
  const ogHtml = await (await fetch(fixed.url)).text();
  assert.match(ogHtml, /property="og:title" content="计划"/);
  assert.match(ogHtml, /property="og:description" content="第一版"/);
  assert.match(ogHtml, /name="twitter:card" content="summary_large_image"/);
  const ogImgMatch = /property="og:image" content="([^"]+)"/.exec(ogHtml);
  assert.ok(ogImgMatch);
  const ogImgRes = await fetch(ogImgMatch[1]);
  assert.equal(ogImgRes.status, 200);
  assert.equal(ogImgRes.headers.get("content-type"), "image/png");
  const ogPng = new Uint8Array(await ogImgRes.arrayBuffer());
  assert.equal(Buffer.from(ogPng.subarray(0, 8)).toString("hex"), "89504e470d0a1a0a");
  const ogView = new DataView(ogPng.buffer, ogPng.byteOffset, ogPng.byteLength);
  assert.equal(ogView.getUint32(16, false), 1200);
  assert.equal(ogView.getUint32(20, false), 630);
  // 验证阅读人数（UV）与访问次数（PV）独立计数，且上面的爬虫请求未计入
  const v1 = await read(fixed, null, 200, { visitor: "visitor-alpha-0001" });
  assert.equal(v1.readers, 1);
  assert.equal(v1.visits, 1);
  assert.equal(v1.public, true);
  const v2 = await read(fixed, null, 200, { visitor: "visitor-alpha-0001" });
  assert.equal(v2.readers, 1);
  assert.equal(v2.visits, 2);
  const v3 = await read(fixed, null, 200, { visitor: "visitor-beta-0002" });
  assert.equal(v3.readers, 2);
  assert.equal(v3.visits, 3);
  for (const link of [live, fixed, publish]) {
    assert.equal(new URL(link.url).origin, base);
    const view = await read(link);
    assert.deepEqual(view.content, first.content);
    assert.doesNotMatch(JSON.stringify(view), /secret|内部目录/);
  }
  await api("PUT", "/notes/file", { id: note.id, path, baseRev: note.rev, content: "第二版" });
  await assert.rejects(create("fixed"), /409/);
  assert.equal((await read(live)).content.blocks[0].text, "第二版");
  for (const link of [fixed, publish]) assert.deepEqual((await read(link)).content, first.content);
  const second = await preview();
  const update = { ...ref, revision: second.revision, version: 1 };
  const publishPath = "/links/" + publish.link.id + "/publish";
  await assert.rejects(api("POST", "/links/" + fixed.link.id + "/publish", update), /404/);
  await request(publishPath, update, "test-other", 404);
  const race = await Promise.allSettled([1, 2].map(() => api("POST", publishPath, update)));
  assert.equal(race.filter(r => r.status === "fulfilled").length, 1);
  assert.equal((await read(publish)).content.blocks[0].text, "第二版");
  assert.equal((await api("POST", "/links/" + publish.link.id + "/copy", {})).url, publish.url);
  await api("DELETE", "/links/" + publish.link.id);
  await read(publish, null, 404);
  // 撤销后 OG 页面不得再泄露标题或图片
  const revokedHtml = await (await fetch(publish.url)).text();
  assert.doesNotMatch(revokedHtml, /content="计划"/);
  assert.equal((await fetch(base + "/l/og/" + shareKey(publish.url) + ".png")).status, 404);

  // Markdown 明确声明封面图（frontmatter cover:）时，OG 图片直接返回该库内图片
  const coverPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  await fetch(base + "/api/notes/blob?path=hero-cover.png", {
    method: "PUT",
    headers: { authorization: "Bearer test-owner", "content-type": "image/png" },
    body: coverPng,
  });
  const coverNote = await api("PUT", "/notes/file", {
    path: "封面文章.md",
    baseRev: 0,
    content: "---\ncover: \"![[hero-cover.png]]\"\n---\n这是带明确封面的文章摘要。",
  });
  const coverPreview = await api("POST", "/links/preview", { kind: "note", source: coverNote.note.id });
  assert.equal(coverPreview.defaultCover.kind, "file");
  assert.equal(coverPreview.defaultCover.name, "hero-cover.png");
  const coverLink = await api("POST", "/links", {
    kind: "note",
    source: coverNote.note.id,
    mode: "fixed",
    public: true,
    revision: coverPreview.revision,
  });
  const coverOgRes = await fetch(base + "/l/og/" + shareKey(coverLink.url) + ".png");
  assert.equal(coverOgRes.status, 200);
  assert.deepEqual(Buffer.from(await coverOgRes.arrayBuffer()), coverPng);
  await api("DELETE", "/links/" + coverLink.link.id);
  console.log("✓ live, fixed, manual update, OG cards, explicit cover, UV/PV stats, revoke");

  const chat = await api("POST", "/conversations", { title: "讨论" });
  await api("POST", "/conversations/" + chat.id + "/send", { message: { text: "第一条", contextBlock: "private" } });
  const chatRef = { source: chat.id, kind: "chat" };
  const chatPreview = await api("POST", "/links/preview", chatRef);
  assert.deepEqual(chatPreview.content.blocks, [{ role: "user", text: "第一条" }]);
  const post = { ...chatRef, revision: chatPreview.revision, public: true };
  await assert.rejects(api("POST", "/links", { ...post, mode: "live" }), /400/);
  const snapshot = await api("POST", "/links", { ...post, mode: "fixed" });
  const manual = await api("POST", "/links", { ...post, mode: "publish" });
  await api("PATCH", "/conversations/" + chat.id, { title: "讨论更新" });
  const changed = await api("POST", "/links/preview", chatRef);
  assert.equal((await read(manual)).content.title, "讨论");
  await api("POST", "/links/" + manual.link.id + "/publish", { ...chatRef, version: 1, revision: changed.revision });
  assert.equal((await read(manual)).content.title, "讨论更新");
  assert.equal((await read(snapshot)).content.title, "讨论");
  const key = shareKey(snapshot.url);
  await request("/links/continue", { key, version: 2 }, "test-reader", 409);
  const { id } = await request("/links/continue", { key, version: 1 }, "test-reader");
  assert.notEqual(id, chat.id);
  const cloned = await fetch(base + "/api/conversations/" + id, { headers: { authorization: "Bearer test-reader" } });
  const history = await cloned.json();
  assert.equal(history.conversation.imported, true);
  assert.equal(history.messages[0].text, "第一条");
  assert.ok(!history.messages[0].contextBlock && !history.run);
  await api("DELETE", "/links/" + snapshot.link.id);
  await request("/links/continue", { key, version: 1 }, "test-reader", 404);
  console.log("✓ chat snapshot, no auto-publish, independent copy without tool history");

  await api("DELETE", "/notes/file?id=" + note.id);
  await read(live, null, 404);
  await read(fixed);
  await api("POST", "/notes/trash/restore", { ids: [(await api("GET", "/notes/trash")).entries[0].id] });
  await read(live, null, 404);
  console.log("✓ note deletion permanently revokes live links and preserves snapshots");

  const { org } = await api("POST", "/orgs", { name: "编辑部" });
  const prefix = "/o/" + org.id;
  const { code } = await api("POST", prefix + "/invite-links", { role: "member", days: 1, maxUses: 2 });
  await request("/orgs/join", { code }, "test-reader");
  const internal = await create("live", second.revision, org.id);
  await read(internal, null, 401);
  await read(internal, "test-other", 404);
  await read(internal, "test-reader");
  await read(internal, "test-owner");
  const rows = await api("GET", prefix + "/shares");
  assert.deepEqual(Object.keys(rows[0]).sort(), ["created", "id", "owner", "public", "title"]);
  const memberRequest = method => fetch(base + "/api" + prefix + "/shares" + (method === "DELETE" ? "/" + internal.link.id : ""),
    { method, headers: { authorization: "Bearer test-reader" } });
  for (const method of ["GET", "DELETE"]) assert.equal((await memberRequest(method)).status, 403);
  await read(internal, "test-reader");
  await request("/links", { ...ref, mode: "live", public: true, org: org.id, revision: second.revision }, "test-owner", 403);
  await read(fixed, null, 404);
  await api("DELETE", prefix + "/members/reader");
  await read(internal, "test-reader", 404);
  await api("DELETE", prefix + "/shares/" + internal.link.id);
  await read(internal, "test-owner", 404);
  assert.ok((await api("GET", "/links")).links.find(l => l.id === internal.link.id).inactive);
  await api("PUT", prefix + "/policies", { publicLinks: "on" });
  const external = await api("POST", "/links", { ...ref, mode: "publish", org: org.id, public: true, revision: second.revision });
  await read(external);
  await api("PUT", prefix + "/policies", { publicLinks: "off" });
  await read(external, null, 404);
  await api("PUT", prefix + "/policies", { publicLinks: "on" });
  await read(external);
  await api("POST", "/orgs", { name: "不开启公开分享的团队" });
  await read(external, null, 404);
  assert.equal((await api("GET", "/links")).publicAllowed, false);
  console.log("✓ membership checks, removal, administrator revocation and public policy");
} finally { dev.stop(); }
