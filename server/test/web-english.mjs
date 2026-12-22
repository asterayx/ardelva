// 英文界面：用英文浏览器第一次登录的新账号，账号语言定成英文（按 Accept-Language），
// 自动建的内容（手帐文件夹、模板、示例表格、内置技能）都是英文；逐页、逐个设置分栏找还显示中文的界面文字。
//   node test/web-english.mjs
// 只看界面文字：笔记正文、输入框里的内容不算。语言选择里的「中文」是有意用本语言写的，不算。
import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const ALLOWED = new Set(["中文"]);
const PAGES = ["/chat", "/chats", "/notes", "/plan", "/plan/todo", "/plan/calendar", "/plan/mail", "/tables",
  "/memory", "/tasks", "/stats", "/templates", "/skills", "/spaces", "/settings"];

const dev = await startDevServer(Number(process.env.WEB_PORT ?? 18796), "english-tester");
const browser = await launchBrowser();
try {
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1366, height: 820 } });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(dev.base + "/chat");
  await page.locator("input").first().fill(dev.token);
  await page.locator("form button, .login-card button").last().click();
  await page.waitForURL((u) => !/login/.test(u.pathname));
  await page.waitForTimeout(1500);

  const config = await dev.api("GET", "/config");
  assert.equal(config.config.settings.language, "en", "英文浏览器第一次登录：账号语言是英文");
  assert.equal(await page.evaluate(() => document.documentElement.lang), "en");

  const found = new Map();
  const scan = async (where) => {
    const items = await page.evaluate(() => {
      const out = [];
      const visible = (el) => el.getClientRects().length && getComputedStyle(el).visibility !== "hidden";
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const s = n.nodeValue.trim();
        const el = n.parentElement;
        if (!s || !/[\u3400-\u9fff]/.test(s) || !el || !visible(el)) continue;
        if (el.closest(".cm-content, .md, textarea, [contenteditable]")) continue;
        out.push(s);
      }
      for (const el of document.querySelectorAll("[title], [aria-label], [placeholder]")) {
        if (!visible(el)) continue;
        for (const a of ["title", "aria-label", "placeholder"]) {
          const v = el.getAttribute(a);
          if (v && /[\u3400-\u9fff]/.test(v)) out.push(`${a}=${v}`);
        }
      }
      return out;
    });
    for (const s of items) if (!ALLOWED.has(s) && !found.has(s)) found.set(s, where);
  };

  for (const path of PAGES) {
    await page.goto(dev.base + path);
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(800);
    await scan(path);
  }
  // 设置的每个分栏
  await page.goto(dev.base + "/settings");
  await page.waitForTimeout(800);
  const tabs = await page.locator("main .settings-tabs button").allInnerTexts();
  assert.ok(tabs.length >= 8, "设置分栏：" + tabs.join(", "));
  for (const name of tabs) {
    await page.locator("main .settings-tabs button").filter({ hasText: name }).first().click();
    await page.waitForTimeout(700);
    await scan("/settings · " + name.trim());
  }
  const report = [...found].map(([s, where]) => `  ${where}: ${s.slice(0, 80)}`).join("\n");
  assert.equal(found.size, 0, "英文界面里还有中文：\n" + report);
  assert.deepEqual(errors, []);
  console.log(`英文界面：${PAGES.length} 页、${tabs.length} 个设置分栏没有中文 OK`);
} finally {
  await browser.close();
  dev.stop();
}
