// 本地诊断。每种部署用独立测试 Worker 和两个独立浏览器配置，不连接在线账号。
// local 必须不上传个人文档。额外打印服务器生成的文档能否在个人库解析，供排查断链。
import assert from "node:assert/strict";
import { startDevServer, launchBrowser } from "./embed/host.mjs";

async function audit(browser, mode, port) {
  const dev = await startDevServer(port, "test-only", {}, "PERSONAL_STORAGE=" + mode + "\n");
  const contexts = [];
  const uploads = [];
  async function signIn() {
    const context = await browser.newContext({ locale: "zh-CN" });
    const page = await context.newPage();
    contexts.push(context);
    context.on("request", req => {
      if (/^\/api\/(notes|tables)(?:\/|$)/.test(new URL(req.url()).pathname) || req.postData()?.includes("private-audit-text"))
        uploads.push(new URL(req.url()).pathname);
    });
    await page.goto(dev.base + "/notes");
    await page.getByPlaceholder("访问令牌").fill(dev.token);
    await page.getByRole("button", { name: "进入", exact: true }).click();
    await page.locator(".shell .main").waitFor();
    await page.waitForFunction(async () => !!(await import("/web/lib/api.ts")).auth.userId);
    return page;
  }
  try {
    const a = await signIn();
    const sibling = await a.context().newPage();
    await sibling.goto(dev.base + "/notes");
    await sibling.locator(".shell .main").waitFor();
    await sibling.waitForFunction(async () => (await import("/web/lib/notes.ts")).useNotes.getState().loaded);
    const result = await a.evaluate(async () => {
      const { api, auth } = await import("/web/lib/api.ts");
      const { note } = await api("PUT", "/notes/file", { path: "独立测试.md", baseRev: 0, content: "- [ ] private-audit-text" });
      const { meeting } = await api("POST", "/meetings", { title: "模拟会议" });
      const { imported } = await api("POST", "/skills/builtin", { id: "internal-comms" });
      let attachStatus = 200;
      try { await api("POST", "/meetings", { noteId: note.id }); }
      catch (err) { attachStatus = err.status; }
      const convId = crypto.randomUUID().toUpperCase();
      await api("POST", "/conversations", { id: convId, title: "模拟对话" });
      let emptyChatStatus = 200;
      try { await api("POST", "/notes/from-chat", { convId }); }
      catch (err) { emptyChatStatus = err.status; }
      const { changes } = await api("GET", "/notes?since=0");
      const visible = id => changes.some(n => !n.deleted && n.id === id);
      return {
        local: auth.localLibrary, own: visible(note.id), meeting: visible(meeting.noteId),
        transcript: visible(meeting.transcriptId), skill: visible(imported[0].id), attachStatus, emptyChatStatus,
      };
    });
    // 第二个标签页不手动刷新，应该能在提交后看到同库的新笔记。
    await sibling.waitForFunction(async () => {
      const { useNotes } = await import("/web/lib/notes.ts");
      return Object.values(useNotes.getState().notes).some(n => n.path === "独立测试.md");
    });
    const b = await signIn();
    result.taskOnSecondDevice = await b.evaluate(async () => {
      const { api } = await import("/web/lib/api.ts");
      const { tasks } = await api("GET", "/notes/tasks?all=1");
      return tasks.some(t => t.path === "独立测试.md");
    });
    console.log(mode, JSON.stringify(result));
    assert.equal(result.own, true);
    assert.equal(result.local, mode === "local");
    if (mode === "local") {
      assert.deepEqual(uploads, []);
      assert.equal(result.taskOnSecondDevice, false);
    } else {
      assert.ok(result.meeting && result.transcript && result.skill && result.taskOnSecondDevice);
      assert.equal(result.attachStatus, 200);
    }
  } finally {
    for (const context of contexts) await context.close();
    dev.stop();
  }
}

const browser = await launchBrowser();
try {
  await audit(browser, "local", 18983);
  await audit(browser, "server", 18984);
} finally {
  await browser.close();
}
