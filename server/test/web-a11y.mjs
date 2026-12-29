// 无障碍：主要页面（浅色、深色）用 axe-core 查 WCAG 2 A/AA，不能有问题；文件树能只用键盘操作。
//   node test/web-a11y.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const axe = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
// 检查脚本（axe）是注入到页面里的，构建产物带的内容安全策略不允许：用开发服务器
const dev = await startDevServer(Number(process.env.WEB_PORT ?? 18798), "a11y-tester", {}, "", { source: true });
const browser = await launchBrowser();
try {
  // 到期日用今天和昨天：「今天到期」「已过期」的日期颜色每次都查到（写死日期时查到哪种要看哪天跑）
  const day = (offset) => { const d = new Date(Date.now() + offset * 86400000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  const { note } = await dev.api("PUT", "/notes/file", { path: "项目/无障碍.md", baseRev: 0, content: `# 无障碍\n\n正文，[[项目]]\n\n- [ ] 准备材料 📅 ${day(0)}\n- [ ] 过期的事 📅 ${day(-1)}\n- [x] 已完成的事\n` });
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1366, height: 820 } });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  await page.goto(dev.base + "/chat");
  await page.locator("input").first().fill(dev.token);
  await page.locator("form button, .login-card button").last().click();
  await page.waitForURL((u) => !/login/.test(u.pathname));

  const found = [];
  for (const scheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const path of ["/chat", "/notes", "/notes/" + note.id, "/plan", "/plan/calendar", "/plan/todo", "/tables", "/memory", "/tasks", "/settings", "/skills", "/stats"]) {
      await page.goto(dev.base + path);
      await page.waitForLoadState("networkidle").catch(() => {});
      await page.waitForTimeout(800);
      await page.addScriptTag({ content: axe });
      const violations = await page.evaluate(async () =>
        (await window.axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa"] } })).violations
          .map((v) => `${v.id}（${v.help}）：${v.nodes.map((n) => n.target.join(" ")).slice(0, 3).join("；")}`));
      for (const v of violations) found.push(`${scheme} ${path} ${v}`);
    }
  }
  await page.emulateMedia({ colorScheme: "light" });
  assert.deepEqual(found, [], "无障碍问题：\n" + found.join("\n"));

  // 文件树只用键盘：Tab 到文件夹名，Enter 展开，再 Enter 打开笔记
  await page.goto(dev.base + "/notes");
  const side = page.getByRole("complementary");
  const folder = side.locator(".tree-row.dir .name[aria-expanded]", { hasText: "项目" });
  await folder.focus();
  assert.equal(await folder.getAttribute("aria-expanded"), "false");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector('.tree-row.dir .name[aria-expanded="true"]'));
  // 展开后文件夹箭头转向下（侧边栏和首页的文件树都是）
  const chevs = await page.locator('.tree-row.dir:has(> .name[aria-expanded="true"]) > .chev').all();
  assert.ok(chevs.length > 0);
  for (const chev of chevs)
    assert.notEqual(await chev.evaluate((el) => getComputedStyle(el).transform), "none");
  const file = side.locator(".tree-row:not(.dir) .name", { hasText: "无障碍" });
  await file.focus();
  await page.keyboard.press("Enter");
  await page.waitForURL((u) => u.pathname === "/notes/" + note.id);
  assert.equal(await file.getAttribute("aria-current"), "page");
  console.log("无障碍：12 个页面（浅色、深色）没有 WCAG 2 A/AA 问题，文件树可用键盘操作 OK");
} finally {
  await browser.close();
  dev.stop();
}
