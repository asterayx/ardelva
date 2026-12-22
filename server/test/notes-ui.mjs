// 网页笔记页的几处界面回归：最后一行的「…」菜单、助理开着时的大纲按钮、待办日期选「今天」、标签页的超长标题。
import assert from "node:assert/strict";
import { startDevServer, launchBrowser } from "./embed/host.mjs";

const dev = await startDevServer(19121);
const browser = await launchBrowser();
try {
  const put = (path, content) => dev.api("PUT", "/notes/file", { path, baseRev: 0, content });
  await put("品牌规范.md", "# 品牌规范\n\n说明\n\n## Logo 使用规则\n\n- a\n\n## 模板\n\n- b\n");
  await put("待办.md", "# 待办\n\n- [ ] 第一\n- [ ] 第二\n");
  const long = "清晨的阳光穿过薄薄的云层洒在安静的山间小路上".repeat(12);
  await put("文档/长.md", `---\ntags: [长标题]\n---\n# ${long}\n\n正文\n`);
  for (let i = 0; i < 30; i++) await put(`资料${String(i).padStart(2, "0")}.md`, `# 资料${i}\n`);

  const page = await browser.newPage({ viewport: { width: 1400, height: 700 }, locale: "zh-CN" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(dev.base + "/notes");
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await page.getByRole("button", { name: "进入", exact: true }).click();
  const side = page.locator(".sidebar");
  await side.getByText("品牌规范", { exact: true }).first().waitFor();

  // #162 文件树最后一行的菜单向上弹，整个留在可滚动区域里
  const last = side.locator(".tree-row").last();
  await last.scrollIntoViewIfNeeded();
  await last.hover();
  await last.locator(".row-menu > button").click();
  const menu = side.locator(".pop-menu");
  await menu.waitFor();
  const box = await menu.evaluate((m) => {
    const r = m.getBoundingClientRect();
    let top = 0, bottom = innerHeight;
    for (let p = m.parentElement; p; p = p.parentElement) {
      if (!/auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowY)) continue;
      const c = p.getBoundingClientRect();
      top = Math.max(top, c.top); bottom = Math.min(bottom, c.bottom);
    }
    return { top: r.top, bottom: r.bottom, clipTop: top, clipBottom: bottom };
  });
  assert.ok(box.bottom <= box.clipBottom + 1 && box.top >= box.clipTop - 1, "最后一行的菜单被裁掉：" + JSON.stringify(box));
  await menu.getByRole("button", { name: "重命名", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  // 上面的行照旧向下弹
  const first = side.locator(".tree-row").first();
  await first.scrollIntoViewIfNeeded();
  await first.hover();
  await first.locator(".row-menu > button").click();
  await menu.waitFor();
  assert.equal(await menu.evaluate((m) => m.classList.contains("up")), false);
  await page.keyboard.press("Escape");

  // #164 标签页里超长的标题最多两行
  await side.getByText("标签", { exact: true }).click();
  await side.getByText("长标题", { exact: true }).click();
  const hit = side.locator(".notes-hit");
  await hit.waitFor();
  assert.ok((await hit.boundingBox()).height < 130, "超长标题没有折叠");
  await side.getByText("文件", { exact: true }).click();

  // #170 宽屏：大纲在右侧栏；助理面板开着时右侧让给了助理，按钮改为弹出大纲
  await side.getByText("品牌规范", { exact: true }).first().click();
  await page.locator(".notes-outline").getByText("Logo 使用规则").waitFor();
  const outline = page.getByRole("button", { name: "大纲", exact: true });
  await outline.click();
  await page.locator(".notes-outline").waitFor({ state: "detached" });
  await outline.click();
  await page.locator(".notes-outline").waitFor();
  await page.keyboard.press("Control+l");
  await page.locator(".agent-panel").waitFor();
  await page.locator(".notes-outline").waitFor({ state: "detached" });
  await outline.click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "模板", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => localStorage.getItem("ardelva.notes.outline")), "1", "助理开着时不该改掉大纲栏的开关");
  await page.keyboard.press("Control+l");
  await page.locator(".notes-outline").waitFor();

  // #171 还没有日期的待办：日期选择器空着打开，选今天能写进去
  await side.getByText("待办", { exact: true }).first().click();
  await page.locator(".cm-content").getByText("第一").click();
  await page.evaluate(() => { HTMLInputElement.prototype.showPicker = function () { window.__picker = this; }; });
  await page.locator(".format-bar .due-btn").click();
  const today = await page.evaluate(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  });
  assert.equal(await page.evaluate(() => window.__picker.value), "", "预先填了日期，点「今天」不会触发 change");
  await page.evaluate((d) => { window.__picker.value = d; window.__picker.dispatchEvent(new Event("change")); }, today);
  await page.waitForFunction((d) => document.querySelector(".cm-content").innerText.includes("第一 📅 " + d), today);
  // 已有日期的待办：打开时带着原来的日期
  await page.locator(".format-bar .due-btn").click();
  assert.equal(await page.evaluate(() => window.__picker.value), today);

  // 新建空白页：输标题、回车，接着打字写进标题下面的正文（光标不能停在开头，把字打到「# 标题」前面）
  await page.goto(dev.base + "/notes");
  await page.locator(".notes .topbar").getByRole("button", { name: "新建页面", exact: true }).click();
  await page.getByRole("dialog").getByPlaceholder("标题").fill("会后想法");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.classList.contains("cm-content") && /会后想法/.test(document.activeElement.textContent));
  await page.keyboard.type("第一句正文");
  await page.locator(".cm-line").filter({ hasText: "第一句正文" }).waitFor();
  const lines = await page.locator(".cm-line").allTextContents();
  assert.equal(lines[0].replace(/^#\s*/, ""), "会后想法", "正文跑到了标题前面：" + JSON.stringify(lines));
  assert.ok(lines.slice(1).includes("第一句正文"), "正文没写到标题下面：" + JSON.stringify(lines));

  assert.deepEqual(errors, []);
  console.log("[notes-ui] passed");
} finally {
  await browser.close();
  dev.stop();
}
