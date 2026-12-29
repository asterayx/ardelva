// 文件夹菜单和助理面板的浏览器测试；API 用固定响应，真实服务端范围确认见 e2e.mjs。
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import { chromium } from "playwright";

const server = await createServer({ configFile: false, cacheDir: "/tmp/ardelva-folder-ui-vite", plugins: [react()], server: { host: "127.0.0.1", port: 18942, strictPort: true } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined), headless: true, args: ["--no-sandbox"] });
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 850 }, hasTouch:width===390, locale: "zh-CN" });
    const errors = []; const messages = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/api/**", async (route) => {
      const url = new URL(route.request().url());
      let response = {};
      if (url.pathname === "/api/config") response = { config: { settings: {} }, revision: 1 };
      else if (url.pathname === "/api/notes/dir") response = { note: { id: "FOLDER", path: "项目", kind: "dir", rev: 1, seq: 1, title: "项目", tags: [], size: 0 } };
      else if (url.pathname.endsWith("/send")) { messages.push(route.request().postDataJSON().message); response = { ok: true }; }
      else if (url.pathname.includes("suggestions")) response = { suggestions: [], counts: {} };
      await route.fulfill({ json: response });
    });
    await page.goto("http://127.0.0.1:18942/test/folder-ui/index.html");
    await page.locator(".tree-row.dir").click({ button: "right" });
    await page.getByText("用 AI 整理", { exact: true }).click();
    await page.getByText("工作范围：项目（含子文件夹）", { exact: false }).waitFor();
    assert.equal(await page.getByText("云端整理，完成后同步到本机").isVisible(), true);
    assert.equal(await page.getByRole("radio", { name: "写进这篇" }).count(), 0);
    await page.getByPlaceholder("让助理整理这个文件夹…").fill("请检查目录");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.waitForFunction(() => document.querySelector(".composer textarea")?.value === "");
    assert.equal(messages.length, 1);
    assert.deepEqual(messages[0].context.folder, { id: "FOLDER", path: "项目" });
    assert.equal(messages[0].context.note, null);
    await page.evaluate(() => window.renameFolder());
    await page.getByText("工作范围：归档/项目（含子文件夹）", { exact: false }).waitFor();
    await page.evaluate(() => window.deleteFolder());
    await page.getByText("工作文件夹已不存在，请重新选择文件夹。").waitFor();
    assert.equal(await page.getByPlaceholder("让助理整理这个文件夹…").count(), 0);
    await page.goto("http://127.0.0.1:18942/test/folder-ui/index.html?home");
    const home=page.locator(".file-directory");
    const dir=path=>home.locator(`[data-tree-key="dir/${path}"]`);
    const parent=dir("项目"), child=dir("项目/设计"), other=dir("归档");
    const file=home.locator('[title="项目/设计/图纸.md"]');
    const press=el=>width===390?el.tap():el.click();
    await parent.waitFor();
    assert.equal(await parent.locator(".file-date,.file-size").count(),0);
    const x=async loc=>(await loc.locator(".name").boundingBox()).x;
    assert.ok(Math.abs(await x(parent)-await x(home.locator('[title="说明.md"]')))<2);
    await press(parent.locator(".chev"));
    await press(child.locator(".chev"));
    await file.waitFor();
    assert.ok(await file.locator(width===390?".file-date":".file-size").innerText());
    assert.equal(await home.locator(".directory-back").count(),0);
    await press(other.locator(".folder-toggle"));
    await press(parent.locator(".chev"));
    await child.waitFor({state:"detached"});
    assert.equal(await other.locator(".folder-toggle").getAttribute("aria-expanded"),"true");
    await page.reload();
    await parent.waitFor();
    assert.equal(await parent.locator(".folder-toggle").getAttribute("aria-expanded"),"false");
    assert.equal(await other.locator(".folder-toggle").getAttribute("aria-expanded"),"true");
    await press(parent.locator(".folder-toggle"));
    await file.waitFor();
    await press(parent.locator(".name"));
    await home.locator(".directory-back").waitFor();
    await file.waitFor();
    await press(home.locator(".directory-back"));
    await parent.waitFor();
    await file.waitFor();
    await child.locator(".folder-toggle").press("Space");
    await file.waitFor({state:"detached"});
    await child.locator(".folder-toggle").press("Enter");
    await file.waitFor();
    assert.deepEqual(errors, []);
    await page.close();
    console.log(`[folder-ui] ${width}px passed`);
  }
} finally {
  await browser?.close();
  await server.close();
}
