// 两个标签页竞争同一笔记，再用两个独立账号同时操作同名文件。无需外部模型或原生客户端。
import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

// Exercise the direct server editor contract. personal-storage-audit covers replicas.
const dev = await startDevServer(18774, "alice-key", { "bob-key": "bob" }, "PERSONAL_STORAGE=server\n");
let browser;
try {
  browser = await launchBrowser();
  const errors = [];
  const login = async (token, path) => {
    const ctx = await browser.newContext({ locale: "zh-CN" });
    ctx.on("weberror", e => errors.push(e.error().message));
    const page = await ctx.newPage();
    await page.goto(dev.base + path);
    await page.getByPlaceholder("访问令牌").fill(token);
    await page.getByRole("button", { name: "进入", exact: true }).click();
    await page.waitForSelector(".main");
    return page;
  };
  const { note } = await dev.api("PUT", "/notes/file", { path: "共同编辑.md", content: "原文", baseRev: 0 });
  const path = "/notes/" + note.id;
  const a = await login(dev.token, path);
  const b = await a.context().newPage();
  await b.goto(dev.base + path);
  const edit = async (p, text) => {
    await p.locator(".cm-content").getByText("原文").first().click();
    await p.keyboard.press("Control+a");
    await p.keyboard.insertText(text);
  };
  // 第一页保存请求在网络中滞留，第二页先成功，随后放行第一个旧版本。
  const isSave = req => req.url().endsWith("/api/notes/file") && req.method() === "PUT";
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await a.route("**/api/notes/file", async route => { await gate; await route.continue(); });
  const delayed = a.waitForRequest(isSave);
  await edit(a, "甲的版本");
  const req = await delayed;
  const saved = b.waitForResponse(r => isSave(r.request()));
  await edit(b, "乙的版本");
  const response = await saved;
  assert.ok(response.ok());
  assert.notEqual(req.postDataJSON().client, response.request().postDataJSON().client);
  const first = a.waitForResponse(r => isSave(r.request()));
  release();
  const { conflict } = await (await first).json();
  assert.ok(conflict);
  assert.equal((await dev.api("GET", "/notes/file?id=" + note.id)).content, "乙的版本");
  assert.equal((await dev.api("GET", "/notes/file?id=" + conflict.id)).content, "甲的版本");
  await a.locator(".notes-error").filter({ hasText: "另存" }).waitFor();
  console.log("✓ 同账号双标签编辑冲突，两个版本可读，界面提示另存");
  await b.close();
  await a.goto(dev.base + "/chat");
  const bob = await login("bob-key", "/chat");
  const cycles = Number(process.env.WEB_ROUNDS ?? 10);
  const run = (p, name) => p.evaluate(async ({ name, cycles }) => {
    const { NotesAPI } = await import("/web/lib/notes.ts");
    let note;
    for (let i = 0; i < cycles; i++) {
      const content = name + "-" + i;
      const result = await NotesAPI.save({ id: note?.id, path: "同名.md", content, baseRev: note?.rev ?? 0 });
      note = result.note;
      const current = await NotesAPI.read(note.id);
      if (current.content !== content || result.conflict) throw new Error("账号内容不一致");
    }
    return note.id;
  }, { name, cycles });
  const [aliceId, bobId] = await Promise.all([run(a, "Alice"), run(bob, "Bob")]);
  assert.notEqual(aliceId, bobId);
  for (const [p, other] of [[a, bobId], [bob, aliceId]]) {
    const status = await p.evaluate(async id => {
      const { NotesAPI } = await import("/web/lib/notes.ts");
      return NotesAPI.read(id).then(() => 200, e => e.status);
    }, other);
    assert.equal(status, 404);
  }
  assert.deepEqual(errors, []);
  console.log("✓ 两账号并行读写同名笔记，每账号", cycles, "轮，跨账号读取被拒绝");
} finally { await browser?.close(); dev.stop(); }
