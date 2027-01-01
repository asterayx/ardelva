import { openPlanDraft } from "./plan-draft.mjs";
// 计划与日历的视觉对照（#174 评审补充）：同一份数据、固定时钟（2027-01-13 周三 10:00 北京）、同样的窗口尺寸，
// 在 demo 和功能分支上各跑一遍，逐张对比日历日 / 周 / 月、新建日程、日历设置、待办、计划首页。
//   PLAN_SHOTS=/tmp/shots/branch node test/plan-visual.mjs
// 加 PLAN_NEW=1 时另外截新功能（内置日程、时区面板、收件箱、今日建议、多人排期），这些在 demo 上没有对应页面。
// 只截图，不做断言；页面报错写到标准输出。
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const out = process.env.PLAN_SHOTS;
if (!out) throw new Error("PLAN_SHOTS=<目录>");
mkdirSync(out, { recursive: true });
const NOW = new Date("2027-01-13T10:00:00+08:00");
const dev = await startDevServer(Number(process.env.PLAN_PORT ?? 18810), "plan-visual", {}, "PERSONAL_STORAGE=sync\n");
const browser = await launchBrowser();
try {
  await dev.api("PUT", "/notes/file", { path: "项目/春季发布.md", baseRev: 0, content:
    "---\ntype: 项目\nstatus: 进行中\n---\n# 春季发布\n\n- [ ] 准备发布说明 📅 2027-01-13\n- [ ] 和设计确认海报 📅 2027-01-14 ⏫\n- [ ] 一个非常非常长的待办标题，用来看看在窄屏和月视图里怎么换行和省略，以及英文界面下的溢出 📅 2027-01-15\n- [x] 确认时间表 ✅ 2027-01-12\n" });
  await dev.api("PUT", "/notes/file", { path: "周会纪要.md", baseRev: 0, content: "# 周会纪要\n\n- [ ] 跟进报价 📅 2027-01-13\n- [ ] 整理材料 📅 2027-01-20\n" });

  const variants = [
    ["desktop", { viewport: { width: 1366, height: 768 }, locale: "zh-CN", colorScheme: "light" }],
    ["wide", { viewport: { width: 1920, height: 1080 }, locale: "zh-CN", colorScheme: "light" }],
    ["iphone", { viewport: { width: 390, height: 844 }, locale: "zh-CN", colorScheme: "light", hasTouch: true, isMobile: true }],
    ["android", { viewport: { width: 412, height: 915 }, locale: "zh-CN", colorScheme: "light", hasTouch: true, isMobile: true }],
    ["desktop-dark", { viewport: { width: 1366, height: 768 }, locale: "zh-CN", colorScheme: "dark" }],
    ["iphone-dark", { viewport: { width: 390, height: 844 }, locale: "zh-CN", colorScheme: "dark", hasTouch: true, isMobile: true }],
    ["desktop-en", { viewport: { width: 1366, height: 768 }, locale: "en-US", colorScheme: "light" }],
    ["iphone-en", { viewport: { width: 390, height: 844 }, locale: "en-US", colorScheme: "light", hasTouch: true, isMobile: true }],
  ];
  const still = "*, *::before, *::after { transition: none !important; animation: none !important; caret-color: transparent !important; } .conn, .conn * { visibility: hidden !important; }";
  if (process.env.PLAN_NEW) {
    // 只有功能分支有：内置日程（跨时区、重复、全天）
    const at = (s) => Date.parse(s);
    await dev.api("POST", "/calendar/events", { calendar: "internal", title: "纽约客户评审", start: at("2027-01-13T10:00:00-05:00"), end: at("2027-01-13T11:00:00-05:00"), tzid: "America/New_York", requestId: crypto.randomUUID() });
    await dev.api("POST", "/calendar/events", { calendar: "internal", title: "部门例会", start: at("2027-01-11T10:00:00+08:00"), end: at("2027-01-11T11:00:00+08:00"), tzid: "Asia/Shanghai", rrule: "FREQ=WEEKLY;BYDAY=MO,WE", requestId: crypto.randomUUID() });
    await dev.api("POST", "/calendar/events", { calendar: "internal", title: "重叠的会", start: at("2027-01-13T10:30:00+08:00"), end: at("2027-01-13T11:30:00+08:00"), tzid: "Asia/Shanghai", requestId: crypto.randomUUID() });
    await dev.api("POST", "/calendar/events", { calendar: "internal", title: "出差（全天）", allDay: true, startDate: "2027-01-14", endDate: "2027-01-16", requestId: crypto.randomUUID() });
    await dev.api("POST", "/calendar/events", { calendar: "internal", title: "跨夜发布", start: at("2027-01-15T22:00:00+08:00"), end: at("2027-01-16T02:00:00+08:00"), tzid: "Asia/Shanghai", requestId: crypto.randomUUID() });
    await dev.api("POST", "/notes/tasks/organize", { block: "v1", text: "等法务回复" });
  }
  for (const [name, options] of variants) {
    const context = await browser.newContext({ ...options, timezoneId: "Asia/Shanghai", reducedMotion: "reduce", deviceScaleFactor: 1 });
    await context.clock.setFixedTime(NOW);
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const shot = async (label) => {
      await page.addStyleTag({ content: still });
      await page.evaluate(async () => { await document.fonts.ready; await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); });
      await page.waitForTimeout(800);
      await page.screenshot({ path: join(out, `${name}--${label}.png`), animations: "disabled", caret: "hide" });
      console.log("✓", name, label);
    };
    const step = async (label, run) => { try { await run(); await shot(label); } catch (e) { console.log("✗", name, label, e.message.split("\n")[0]); } };
    const open = async (path, view) => {
      if (view) await page.evaluate((v) => localStorage.setItem("ardelva.calView", v), view);
      await page.goto(dev.base + path);
      await page.waitForLoadState("networkidle").catch(() => undefined);
    };
    await page.goto(dev.base + "/chat");
    await page.locator("input").first().fill(dev.token);
    await page.locator("form button, .login-card button").last().click();
    await page.locator(".composer textarea").waitFor();

    await step("plan-today", () => open("/plan"));
    await step("calendar-day", () => open("/plan/calendar", "day"));
    await step("calendar-week", () => open("/plan/calendar", "week"));
    await step("calendar-month", () => open("/plan/calendar", "month"));
    await step("calendar-new", async () => {
      await open("/plan/calendar", "week");
      await openPlanDraft(page, "项目评审", NOW.getTime());
      await page.locator(".modal, .cal-detail, .cal-side").first().waitFor();
    });
    await step("todo", () => open("/plan/todo"));
    await step("settings-calendar", () => open("/settings#calendar"));
    if (process.env.PLAN_NEW) {
      await step("new-calendar-zones", async () => {
        await open("/plan/calendar", "week");
        await openPlanDraft(page, "项目评审", NOW.getTime());
        await page.locator("details summary").filter({ hasText: /时区|Time zone/ }).first().click();
      });
      await step("new-event-detail", async () => {
        await open("/plan/calendar", "week");
        await page.getByText("纽约客户评审").first().click();
      });
      await step("new-inbox", async () => {
        await open("/plan/todo");
        await page.getByRole("button", { name: /收件箱|Inbox/ }).first().click();
      });
      await step("new-review", async () => {
        await open("/plan");
        await page.getByRole("button", { name: /今日建议与周回顾|Today.*review/i }).first().click();
        await page.locator(".modal").first().waitFor();
      });
      await step("new-group", async () => {
        await open("/plan");
        await page.getByRole("button", { name: /多人排期|Group scheduling|schedul/i }).first().click();
        await page.locator(".modal select").first().selectOption("+");
      });
    }
    if (errors.length) console.log("pageerror", name, JSON.stringify(errors));
    await context.close();
  }
} finally {
  await browser.close();
  dev.stop();
}
