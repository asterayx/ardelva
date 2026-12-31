import assert from "node:assert/strict";
import { startDevServer } from "./embed/host.mjs";
const { api, base, token, stop } = await startDevServer(18871);
try {
  const bytes = new Uint8Array(540000).fill(7);
  const put = await fetch(base + "/api/notes/blob?path=a.png", {
    method: "PUT",
    headers: { authorization: "Bearer " + token, "content-type": "image/png" },
    body: bytes,
  });
  const file = (await put.json()).note;
  const { note } = await api("PUT", "/notes/file", { path: "test.md", baseRev: 0, content: "![[a.png]]" });
  const ref = { kind: "note", source: note.id };
  const { revision, files } = await api("POST", "/links/preview", ref);
  assert.equal(files.length, 1);
  const body = {
    ...ref,
    revision,
    public: true,
    mode: "fixed",
    files: [files[0].id],
    password: "test-passphrase",
  };
  await assert.rejects(api("POST", "/links", { ...body, files: ["other"] }), /400/);
  const shareKey = (raw) => {
    const u = new URL(raw);
    return u.hash ? u.hash.slice(1) : u.pathname.replace(/^\/l\//, "");
  };
  const { link, url } = await api("POST", "/links", body);
  // 加密链接保持 /l/#<key> 且不向爬虫暴露标题或 OG 图片
  assert.ok(new URL(url).hash.length > 1);
  const key = shareKey(url);
  assert.doesNotMatch(await (await fetch(base + "/l/" + key)).text(), /content="test"/);
  assert.equal((await fetch(base + "/l/og/" + key + ".png")).status, 404);
  const read = (data = {}) =>
    fetch(base + "/api/link/read", { method: "POST", body: JSON.stringify({ key, ...data }) });
  const download = { version: 1, file: files[0].id };
  assert.equal((await read(download)).status, 423);
  assert.equal((await read({ password: "incorrect" })).status, 403);
  const first = await read({ password: body.password });
  assert.equal(first.status, 200);
  const { ticket } = await first.json();
  assert.ok(ticket);
  const live = await api("POST", "/links", { ...body, password: "", mode: "live" });
  const manual = await api("POST", "/links", { ...body, password: "", mode: "publish" });
  const liveKey = shareKey(live.url);
  const manualKey = shareKey(manual.url);
  assert.equal((await read({ key: liveKey, ...download })).status, 200);
  await api("PUT", "/notes/file", { id: note.id, baseRev: note.rev, path: "test.md", content: "新正文" });
  assert.equal((await read({ key: liveKey, ...download })).status, 404);
  assert.equal((await read({ key: manualKey, ...download })).status, 200);
  const latest = await api("POST", "/links/preview", ref);
  await api("POST", "/links/" + manual.link.id + "/publish", {
    ...ref,
    revision: latest.revision,
    version: 1,
    files: [],
  });
  for (const version of [1, 2]) {
    assert.equal((await read({ key: manualKey, ...download, version })).status, 404);
  }
  await api("DELETE", "/notes/file?id=" + file.id);
  assert.deepEqual(new Uint8Array(await (await read({ ...download, ticket })).arrayBuffer()), bytes);
  assert.equal((await read({ ...download, ticket, file: "other" })).status, 404);
  const policy = "/links/" + link.id + "/policy";
  await api("POST", policy, { expires: 0, password: "another-password", policyRev: 1 });
  assert.equal((await read({ ...download, ticket })).status, 423);
  for (let i = 0; i < 5; i++) assert.equal((await read({ password: body.password })).status, 403);
  assert.equal((await read({ password: body.password })).status, 429);
  await api("POST", policy, { expires: Date.now() + 600, password: "", policyRev: 2 });
  assert.equal((await read()).status, 200);
  await new Promise((r) => setTimeout(r, 750));
  assert.equal((await read()).status, 410);
  assert.equal((await read(download)).status, 410);
  await api("POST", policy, { expires: 0, policyRev: 3 });
  assert.equal((await read()).status, 200);
  const path = "/links/" + link.id;
  const updated = await api("POST", path + "/rotate", { policyRev: 4 });
  assert.notEqual(updated.url, url);
  assert.equal((await read()).status, 404);
  assert.equal((await api("POST", path + "/copy", {})).url, updated.url);
  assert.equal((await read({ key: shareKey(updated.url) })).status, 200);
  await assert.rejects(api("POST", path + "/rotate", { policyRev: 4 }), /409/);
  await api("DELETE", "/links/" + link.id);
  assert.equal((await read({ ...download, key: shareKey(updated.url) })).status, 404);
  console.log(
    "✓ protected snapshot, explicit attachment grants, rate limits, ticket rotation, expiry, renewal and revocation",
  );
} finally {
  stop();
}
