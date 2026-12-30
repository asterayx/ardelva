// 网页视觉对照：同一份数据，在几种环境（桌面、手机、深色、英文）下把主要页面各截一张图到 WEB_SHOTS 目录。
// 在两个版本上各跑一遍（比如 demo 和功能分支），再逐张对比，看全局样式的改动有没有带来不该有的变化：
//   WEB_SHOTS=/tmp/shots/branch node test/web-visual.mjs
// 对话用固定的内容顶替服务器的回答（不调模型），其余页面是真实的本地服务。只截图，不做断言。
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const out = process.env.WEB_SHOTS;
if (!out) throw new Error("WEB_SHOTS=<目录>");
mkdirSync(out, { recursive: true });

const NOW = 1_797_000_000_000;
// 两个版本先后截图，不能因为时间不同而不同：浏览器时钟固定在一个时刻；服务器生成的时间、随机编号统一换成固定文字；
// 同一毫秒建的示例内容在服务器上按随机编号排序，截图前按标题排一下
const CLOCK = new Date(2026, 11, 21, 10, 0, 0);
async function steady(page) {
  await page.evaluate(() => {
    // 服务器写的修改时间是真实时间（「12/29 13:28」），不在下面那几种元素里的也要统一：
    // 两组截图不在同一分钟截（旧版那组可能来自缓存）时，不能因此每张都算有变化
    const all = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = all.nextNode(); n; n = all.nextNode()) {
      if (/\d:\d{2}/.test(n.nodeValue)) n.nodeValue = n.nodeValue.replace(/\b\d{1,2}\/\d{1,2},? \d{1,2}:\d{2}(\s?[AP]M)?/g, "12/21 10:00");
    }
    for (const el of document.querySelectorAll("small, time, dd, .doc-meta")) {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        n.nodeValue = n.nodeValue.replace(/\b\d{1,2}:\d{2}(\s?[AP]M)?/g, "10:00").replace(/\bsample:[\w-]+(:\d+)?/g, "sample:0000");
      }
    }
    const rows = [...document.querySelectorAll(".team-row")];
    const parent = rows[0]?.parentElement;
    if (parent && rows.every((r) => r.parentElement === parent)) {
      const anchor = rows.at(-1).nextSibling;
      for (const r of rows.sort((x, y) => x.textContent.localeCompare(y.textContent))) parent.insertBefore(r, anchor);
    }
  });
}
const message = (id, role, text, more = {}) => ({ id, role, text, toolCalls: [], isError: false, isNote: false, createdAt: NOW, ...more });
const wide = "| 客户 | 地区 | 负责人 | 阶段 | 金额（万元） | 预计签约 | 下一步动作 | 备注 |\n|---|---|---|---|---|---|---|---|\n" +
  Array.from({ length: 60 }, (_, i) => `| ${["华东机械", "东方航空配件", "南天物流", "恒泰集团"][i % 4]} | ${["华东", "华南", "华北"][i % 3]} | 刘洋 | 方案报价 | ${18 + i * 7} | 2027-03-${String(1 + (i % 28)).padStart(2, "0")} | 安排技术交流 | 预算待批 |`).join("\n");
const CONV = {
  A: { id: "AAAAAAAA-0000-4000-8000-000000000001", title: "季度商机梳理", messages: [
    message("M1", "user", "把这个季度的商机整理成表，再给一段结论。"),
    message("M2", "assistant", `## 结论\n\n本季度**在谈商机 60 个**，集中在华东。需要关注的有三点：\n\n1. 方案报价阶段停留时间偏长\n2. 两个大单预算待批\n3. 华北覆盖不足\n\n> 数据截至今天，金额为预估。\n\n${wide}\n\n\`\`\`sql\nSELECT region, SUM(amount) FROM deals GROUP BY region;\n\`\`\`\n\n行内代码 \`deals.amount\`，[链接](https://example.com)。`),
  ] },
  B: { id: "AAAAAAAA-0000-4000-8000-000000000002", title: "周报草稿", messages: [
    message("M3", "user", "帮我写这周的周报。"),
    message("M4", "assistant", "请求失败：模型服务暂时不可用（503）", { isNote: true, noteKind: "error" }),
  ] },
};
const summaries = Object.values(CONV).map((c, i) => ({ id: c.id, title: c.title, preview: c.messages.at(-1).text.slice(0, 60), createdAt: NOW - i * 3600_000, updatedAt: NOW - i * 3600_000, run: null, subject: null }));

const dev = await startDevServer(Number(process.env.WEB_PORT ?? 18790), "visual-tester", {}, "PERSONAL_STORAGE=sync\n");
const browser = await launchBrowser();
try {
  const { note } = await dev.api("PUT", "/notes/file", { path: "项目/春季发布计划.md", baseRev: 0, content:
    `# 春季发布计划\n\n这是一段正文，用来看**粗体**、*斜体*、\`行内代码\`和[[周会纪要]]的样子。\n\n## 待办\n\n- [ ] 准备发布说明 📅 2026-12-18\n- [x] 确认时间表\n- [ ] 联系设计 #发布\n\n## 进度\n\n| 模块 | 负责人 | 状态 | 说明 |\n|---|---|---|---|\n| 编辑器 | 王强 | 进行中 | 表格和公式 |\n| 同步 | 李娜 | 已完成 | 三端一致 |\n\n> 引用：先看结论，再看细节。\n\n\`\`\`ts\nconst done = tasks.filter((t) => t.done).length;\n\`\`\`\n` });
  await dev.api("PUT", "/notes/file", { path: "周会纪要.md", baseRev: 0, content: "# 周会纪要\n\n- [ ] 跟进报价 📅 2026-12-17\n- [ ] 整理材料\n" });
  // 附件预览：一张固定的 SVG
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 240" width="800" height="240"><rect width="800" height="240" rx="24" fill="#147d80"/><circle cx="140" cy="120" r="60" fill="#f4d58d"/><rect x="250" y="80" width="420" height="24" rx="12" fill="#ffffff"/><rect x="250" y="130" width="300" height="24" rx="12" fill="#cfe8e6"/></svg>';
  const blob = await fetch(dev.base + "/api/notes/blob?path=" + encodeURIComponent("项目/发布海报.svg"), { method: "PUT", headers: { authorization: "Bearer " + dev.token, "content-type": "image/svg+xml" }, body: svg })
    .then((r) => r.ok ? r.json() : null, () => null);
  if (!blob) console.log("附件没传上");
  let tableId = null;
  try {
    const table = await dev.api("POST", "/tables", { name: "迭代计划", columns: [{ name: "需求", type: "text" }, { name: "费用", type: "number" }, { name: "阶段", type: "select", choices: [{ name: "开发中" }, { name: "已完成" }] }] });
    await dev.api("POST", `/tables/${table.id}/rows`, { rows: Array.from({ length: 12 }, (_, i) => ({ 需求: "记录 " + (i + 1), 费用: i * 10, 阶段: i % 2 ? "开发中" : "已完成" })) });
    tableId = table.id;
  } catch (e) { console.log("表格没建成：", e.message); }

  const pages = [
    ["chat-new", "/chat"],
    ["chat-answer", "/c/" + CONV.A.id],
    ["chat-failed", "/c/" + CONV.B.id],
    ["chats-list", "/chats"],
    ["notes-root", "/notes"],
    ["note-editor", "/notes/" + note.id],
    ["plan-today", "/plan"],
    ["plan-todo", "/plan/todo"],
    ["plan-calendar", "/plan/calendar"],
    ["spaces", "/spaces"],
    ...(tableId ? [["table", "/tables/" + tableId]] : []),
    ["memory", "/memory"],
    ...(blob ? [["attachment-preview", "/notes/" + blob.note.id]] : []),
    ["plan-mail", "/plan/mail"],
    ["stats", "/stats"],
    ["templates", "/templates"],
    ["skills", "/skills"],
    ["tasks", "/tasks"],
    ["settings", "/settings"],
  ];
  const variants = [
    ["desktop", { viewport: { width: 1366, height: 768 }, locale: "zh-CN", colorScheme: "light" }],
    ["mobile", { viewport: { width: 390, height: 844 }, locale: "zh-CN", colorScheme: "light", hasTouch: true, isMobile: true }],
    ["desktop-dark", { viewport: { width: 1366, height: 768 }, locale: "zh-CN", colorScheme: "dark" }],
    ["mobile-dark", { viewport: { width: 390, height: 844 }, locale: "zh-CN", colorScheme: "dark", hasTouch: true, isMobile: true }],
    ["desktop-en", { viewport: { width: 1366, height: 768 }, locale: "en-US", colorScheme: "light" }],
    ["mobile-en", { viewport: { width: 390, height: 844 }, locale: "en-US", colorScheme: "light", hasTouch: true, isMobile: true }],
  ];
  for (const [name, options] of process.env.WEB_PHASE === "2" ? [] : variants) { // WEB_PHASE=2：只跑第二轮
    const context = await browser.newContext({ ...options, reducedMotion: "reduce", deviceScaleFactor: 1 });
    const page = await context.newPage();
    await page.clock.setFixedTime(CLOCK);
    page.setDefaultTimeout(15000);
    // 对话：列表和内容用固定的（新旧两种接口形状都答）
    await page.route(/\/api\/conversations(\?.*)?$/, (route) => {
      if (route.request().method() !== "GET") return route.continue();
      return route.fulfill({ json: /[?&]limit=/.test(route.request().url()) ? { conversations: summaries, next: null } : summaries });
    });
    for (const c of Object.values(CONV)) {
      await page.route(new RegExp(`/api/conversations/${c.id}(\\?.*)?$`), (route) => route.request().method() !== "GET" ? route.continue()
        : route.fulfill({ json: { conversation: { id: c.id, title: c.title, createdAt: NOW, updatedAt: NOW, subject: null }, messages: c.messages, run: null, more: false } }));
    }
    const shot = async (label) => {
      await page.evaluate(async () => { await document.fonts.ready; await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); });
      await page.waitForTimeout(700);
      await steady(page);
      await page.screenshot({ path: join(out, `${name}--${label}.png`), animations: "disabled", caret: "hide" });
      console.log("✓", name, label);
    };
    await page.goto(dev.base + "/chat");
    await page.locator("input").first().waitFor();
    await shot("login");
    await page.locator("input").first().fill(dev.token);
    await page.locator("form button, .login-card button").last().click();
    await page.locator(".composer textarea").waitFor();
    await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; } .conn, .conn * { visibility: hidden !important; }" });
    for (const [label, path] of pages) {
      try {
        await page.goto(dev.base + path);
        await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; } .conn, .conn * { visibility: hidden !important; }" });
        await page.waitForLoadState("networkidle").catch(() => undefined);
        await shot(label);
      } catch (e) { console.log("✗", name, label, e.message.split("\n")[0]); }
    }
    // 弹窗：快速打开（⌘K）
    try {
      await page.goto(dev.base + "/chat");
      await page.locator(".composer textarea").waitFor();
      await page.keyboard.press("Control+k");
      await page.waitForTimeout(400);
      await shot("palette");
    } catch (e) { console.log("✗", name, "palette", e.message.split("\n")[0]); }
    await context.close();
  }

  // 第二轮：演示入口、组织（成员、用量）、团队空间、弹窗。要先建一个示例组织，所以放在上面那些页面（没有组织时的样子）之后
  const { org } = await dev.api("POST", "/orgs", { name: "海棠项目", requestId: crypto.randomUUID(), example: true });
  const space = await dev.api("GET", "/o/" + org.id + "/spaces").then((r) => r.spaces?.[0]?.id, () => undefined);
  for (const [name, options] of variants) {
    const context = await browser.newContext({ ...options, reducedMotion: "reduce", deviceScaleFactor: 1 });
    const page = await context.newPage();
    await page.clock.setFixedTime(CLOCK);
    page.setDefaultTimeout(15000);
    page.on("dialog", (d) => d.dismiss().catch(() => undefined)); // 没有应用内确认框的版本用的是浏览器自带的
    const still = "*, *::before, *::after { transition: none !important; animation: none !important; } .conn, .conn * { visibility: hidden !important; }";
    const shot = async (label) => {
      await page.evaluate(async () => { await document.fonts.ready; await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); });
      await page.waitForTimeout(700);
      await steady(page);
      await page.screenshot({ path: join(out, `${name}--${label}.png`), animations: "disabled", caret: "hide" });
      console.log("✓", name, label);
    };
    const step = async (label, run) => { try { await run(); await shot(label); } catch (e) { console.log("✗", name, label, e.message.split("\n")[0]); } };
    const open = async (path) => { await page.goto(dev.base + path); await page.addStyleTag({ content: still }); await page.waitForLoadState("networkidle").catch(() => undefined); };

    // 演示入口：服务器说自己是演示站时的登录页
    await page.route(/\/api\/health(\?.*)?$/, (route) => route.fulfill({ json: { ok: true, service: "ardelva-agent", login: "oidc", demoSSO: true, revision: "visual" } }));
    await step("demo-entry", async () => { await page.goto(dev.base + "/chat"); await page.waitForLoadState("networkidle").catch(() => undefined); await page.waitForTimeout(500); });
    await page.unroute(/\/api\/health(\?.*)?$/);

    await page.goto(dev.base + "/chat");
    await page.locator("input").first().fill(dev.token);
    await page.locator("form button, .login-card button").last().click();
    await page.locator(".composer textarea").waitFor();

    await step("org-list", () => open("/settings#org"));
    await step("org-overview", () => open("/org/" + org.id));
    await step("org-members", () => open("/org/" + org.id + "?tab=members"));
    await step("org-member-detail", async () => { await page.locator(".member-tree .mt-group").first().click(); await page.locator(".member-tree .mt-name").first().click(); await page.getByRole("dialog").waitFor(); });
    await step("org-usage", () => open("/org/" + org.id + "?tab=usage"));
    await step("team-spaces", () => open("/spaces?org=" + org.id));
    if (space) await step("team-space", () => open("/spaces?org=" + org.id + "&space=" + space));
    // 弹窗：表单弹窗（新建组织）和确认弹窗（清空记忆）
    await step("dialog-form", async () => { await open("/settings#org"); await page.getByRole("button", { name: /^(新建组织|New organization)$/ }).first().click(); await page.getByRole("dialog").waitFor(); });
    await step("dialog-confirm", async () => { await open("/memory"); await page.getByRole("button", { name: /^(清空记忆|Clear memories)$/ }).first().click(); await page.waitForTimeout(400); });
    await context.close();
  }
} finally {
  await browser.close();
  dev.stop();
}
