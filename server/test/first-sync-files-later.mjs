// 网页个人知识库第一次同步：笔记先提交、页面先能打开，附件在下一轮下载（core/sync.ts 的 filesLater）。
// 附件下载卡住时，笔记列表和笔记正文照样能读；放开后附件也到本机。
import assert from "node:assert/strict";
import { startDevServer, launchBrowser } from "./embed/host.mjs";

const dev = await startDevServer(19248, "files-later", {}, "PERSONAL_STORAGE=sync\n");
const browser = await launchBrowser();
const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1280, height: 800 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
const gate = Promise.withResolvers();
let downloads = 0;
try {
  await dev.api("PUT", "/notes/file", { path: "资料/说明.md", baseRev: 0, content: "# 说明\n\n![](图.png)\n" });
  const res = await fetch(`${dev.base}/api/notes/blob?path=${encodeURIComponent("资料/图.png")}&baseRev=0`, {
    method: "PUT", headers: { authorization: `Bearer ${dev.token}`, "content-type": "image/png" }, body: new Uint8Array([137, 80, 78, 71, 1, 2, 3]),
  });
  assert.equal(res.status, 200, await res.text());

  // 附件下载一直等着，直到测试放开
  await page.route(/\/api\/notes\/raw\?/, async (route) => { downloads++; await gate.promise; await route.continue(); });
  await page.goto(dev.base + "/notes");
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await page.getByRole("button", { name: "进入", exact: true }).click();

  const home = page.locator(".notes-home");
  await home.getByText("资料", { exact: true }).waitFor({ timeout: 30000 });
  const read = () => page.evaluate(async () => {
    const { api } = await import("/web/lib/api.ts");
    const note = await api("GET", "/notes/file?path=" + encodeURIComponent("资料/说明.md"));
    const list = await api("GET", "/notes");
    return { content: note.content, files: JSON.stringify(list).match(/资料\/图\.png/g)?.length ?? 0, keys: Object.keys(list) };
  });
  const before = await read();
  assert.equal(before.content, "# 说明\n\n![](图.png)\n", "附件还没下载时笔记已经能读");
  assert.equal(before.files, 0, "附件还没到本机：" + before.keys);
  assert.ok(downloads >= 1, "下一轮已经开始下载附件");

  gate.resolve();
  let after;
  for (let i = 0; i < 60 && !(after = await read()).files; i++) await new Promise((r) => setTimeout(r, 500));
  assert.ok(after.files > 0, "放开后附件也到了本机");
  assert.deepEqual(errors, []);
  console.log("first-sync-files-later: 附件下载卡住时笔记照样能打开；放开后附件到本机 OK");
} finally {
  gate.resolve();
  await browser.close();
  dev.stop();
}
