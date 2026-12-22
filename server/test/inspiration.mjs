import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { startDevServer, launchBrowser, waitUntil } from "./embed/host.mjs";

const dev = await startDevServer(18986, "boss", {}, "PERSONAL_STORAGE=local\n");
const browser = await launchBrowser();
const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1366, height: 828 } });
const button = (name, root = page) => root.getByRole("button", { name, exact: true });
const editor = page.locator(".notes.has-note .cm-content[contenteditable=true]");
const crumb = page.locator(".notes-crumb");
const requests = [], leaks = [];
page.on("request", req => {
  if (/\/api\/notes(?:\/|\?|$)/.test(req.url())) leaks.push(new URL(req.url()).pathname);
});
let result = "# A quieter meeting room\n\nShow the next available time on the door.";
await page.route("**/api/translate", async route => {
  requests.push(route.request().postDataJSON());
  await route.fulfill({ contentType: "application/x-ndjson", body: JSON.stringify({ done: true, text: result }) + "\n" });
});
try {
  await page.goto(dev.base + "/notes");
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await button("进入").click();
  await button("灵感", page.locator(".sidebar")).click();
  await editor.waitFor();
  // 什么都没写就离开（这里是再点一次「灵感」）：刚建的空笔记删掉，不留一堆只有时间的空笔记
  const empty = await crumb.getAttribute("title");
  await page.waitForTimeout(1100);
  await page.locator(".sidebar button.nav-item[title=新建灵感]").click();
  await page.waitForFunction(p => document.querySelector(".notes-crumb")?.getAttribute("title") !== p, empty);
  await waitUntil(page, async p => {
    const { useNotes } = await import("/web/lib/notes.ts");
    return !Object.values(useNotes.getState().notes).some(n => n.path === p);
  }, empty);
  await editor.waitFor();
  assert.match(await crumb.getAttribute("title"), /^灵感\/\d{4}-\d\d-\d\d \d\d-\d\d-\d\d\.md$/);
  await editor.click();
  await button("听写").waitFor();
  await button("翻译").click();
  await button("生成译文").click();
  await page.getByText("请先输入内容", { exact: true }).waitFor();
  assert.equal(requests.length, 0);
  await button("取消").click();
  await button("更多", page.locator(".topbar")).click();
  await button("重命名").click();
  await page.getByRole("dialog").locator("input").fill("会议室门牌");
  await button("保存", page.getByRole("dialog")).click();
  await page.locator('.notes-crumb[title="灵感/会议室门牌.md"]').waitFor();
  const sourceURL = page.url();
  const body = "# 安静的会议室\n\n门牌显示下一个空闲时间。";
  await editor.click();
  await page.keyboard.insertText("---\ntags: [内部]\n---\n" + body);
  await button("翻译").click();
  await page.getByRole("dialog").getByRole("combobox").selectOption("en");
  await button("生成译文").click();
  await page.locator('.notes-crumb[title="灵感/会议室门牌 - en.md"]').waitFor();
  await editor.filter({ hasText: "A quieter meeting room" }).waitFor();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].target, "en");
  assert.equal(requests[0].document, true);
  assert.equal(requests[0].text.trim(), body);
  await page.goto(sourceURL);
  await editor.filter({ hasText: "下一个空闲时间" }).waitFor();
  await button("翻译").click();
  await button("生成译文").click();
  await page.locator('.notes-crumb[title="灵感/会议室门牌 - en 2.md"]').waitFor();
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto(dev.base + "/notes");
  await page.locator(".notes-home").waitFor();
  await page.evaluate(async () => (await import("/web/lib/sidebar.ts")).useSidebar.getState().setDrawer(true));
  await button("灵感", page.locator(".mmenu")).click();
  await editor.waitFor();
  await editor.click();
  await button("听写").waitFor();
  for (const name of ["日程","翻译","更多"]) {
    const rect = await button(name, page.locator(".topbar")).boundingBox();
    assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= 320, name);
  }
  await page.keyboard.insertText("来自手机的想法");
  await button("翻译").click();
  result = "";
  await button("生成译文").click();
  await page.getByText("译文为空", { exact: true }).waitFor();
  await button("取消").click();
  assert.ok((await editor.innerText()).includes("来自手机的想法"));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  // Whole-note planning, even with a partial selection. No chat, memory write, mail or real calendar.
  const drafts = [], events = [], forbidden = [];
  page.on("request", r => {
    const path = new URL(r.url()).pathname;
    if (r.method() !== "GET" && /^\/api\/(chat|conv|ask|memor|mail|agent|runs)/.test(path)) forbidden.push(path);
  });
  const tasks = () => page.evaluate(async () => {
    const {api} = await import("/web/lib/api.ts");
    return (await api("GET", "/notes/tasks?all=1")).tasks;
  });
  const before = (await tasks()).length;
  const event = {title: "评审门牌", start: Date.now() + 3600000, end: Date.now() + 7200000,
    allDay:false, location:"", description:"", attendees:["小林"], note:""};
  await page.route("**/api/calendar/draft", r => {
    const body = r.request().postDataJSON();
    drafts.push(body);
    if (body.text.includes("浦东机场")) return r.fulfill({json:{kind:"batch", tasks:[
      {text:"剪头发 · 16:00 前",due:"2026-12-15"},
      {text:"预订去浦东机场的车 · 对应日期 2026-12-16",due:"2026-12-14"},
    ],events:body.text.includes("评审")?[event,{...event,title:"复盘"}]:[]}});
    return r.fulfill({json:body.text.includes("评审") ? {kind:"event", draft:event} : {kind:"task",due:"2030-12-18",text:"整理供应商清单 · 带上报价"}});
  });
  let access = "write";
  let syncs = 0;
  await page.route("**/api/calendar/sync", r => {
    syncs++;
    return r.fulfill({json:{accounts:[]}});
  });
  await page.route("**/api/calendar/accounts", r => r.fulfill({json:{
    accounts:[{id:"fs", name:"飞书",emails:[],kind:"caldav",preset:"feishu",error:null}],
    calendars:[{id:"local",account:"fs",name:"跨部门联合项目的飞书工作日历".repeat(3),busy:true,writable:access==="write",creation:access,enabled:true}],
    agentCalendar:null,logs:[],prefs:{workDays:[],workStart:"09:00",workEnd:"18:00",lunchStart:"12:00",lunchEnd:"13:00",buffer:0,agentWrite:false},
  }}));
  await page.route("**/api/calendar/events", r => {
    events.push(r.request().postDataJSON());
    return r.fulfill({json:{event:null}});
  });
  const modal = page.getByRole("dialog");
  await editor.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("，整理供应商清单，带上报价");
  await button("日程", page.locator(".topbar")).click();
  await page.getByText(/已添加待办 · 整理供应商清单/).waitFor();
  const added = (await tasks()).filter(x => x.raw.includes("整理供应商清单"));
  assert.equal(added.length, 1);
  assert.equal(added[0].due, "2030-12-18");
  assert.equal((await tasks()).length, before + 1);
  assert.equal(await modal.count(), 0);
  await button("日程", page.locator(".topbar")).click();
  await page.getByText("已添加到计划", {exact:true}).waitFor();
  assert.equal(drafts.length, 1);
  await page.setViewportSize({width:1366,height:828});
  await editor.click();
  await page.keyboard.press("Control+a");
  const whole = "地点在三楼。\n明天下午三点评审门牌";
  await page.keyboard.insertText("---\ntags: [内部]\n---\n" + whole);
  await page.keyboard.press("Shift+Home");
  await button("日程", page.locator(".topbar")).click();
  await modal.getByLabel("标题").waitFor();
  await button("取消", modal).click();
  assert.equal(events.length, 0);
  await button("日程", page.locator(".topbar")).click();
  await modal.getByLabel("标题").waitFor();
  assert.equal(await modal.getByLabel("标题").inputValue(),"评审门牌");
  assert.equal(events.length, 0);
  await button("保存", modal).click();
  await modal.waitFor({state:"hidden"});
  assert.equal(events.length, 1);
  assert.equal(events[0].attendees, undefined);
  assert.equal(events[0].calendar, "local");
  assert.equal(drafts.length, 2, "reopen the pending event without rerunning the model");
  assert.deepEqual(drafts[1], {text:whole,classify:true,inspiration:true});
  await page.setViewportSize({width:390,height:844});
  await editor.click();
  await page.keyboard.press("Control+a");
  const spoken = "好像写起来很复杂，你感觉呢？我希望明天下午四点钟之前，我能去把头发剪了。然后今天在某个时候，我还能够把后天去浦东机场的车订了。";
  await page.keyboard.insertText(spoken);
  const plan = button("日程", page.locator(".topbar"));
  await plan.click();
  await page.getByText("已添加 2 条待办", {exact:true}).waitFor();
  assert.equal(drafts.at(-1).text.trimEnd(), spoken);
  assert.equal(await modal.count(),0);
  await plan.click();
  const saved = await tasks();
  assert.equal(saved.length, before + 3);
  assert.equal(saved.find(x => x.raw.includes("16:00 前")).due,"2026-12-15");
  assert.equal(saved.find(x => x.raw.includes("浦东机场")).due,"2026-12-14");
  await editor.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("另外还要评审和复盘。");
  access = "read";
  await plan.click();
  // Read-only Feishu must never receive a write. The device calendar remains available.
  const target = modal.getByRole("combobox", { name: "日历", exact: true });
  await target.waitFor();
  assert.equal(await target.inputValue(), "internal");
  assert.equal(await target.locator('option[value="local"]').count(), 0);
  await button("取消", modal).click();
  await modal.waitFor({state:"hidden"});
  assert.equal(events.length, 1);
  // With the internal calendar disabled the same draft must still offer ICS and retry.
  await page.evaluate(async () => {
    const { CalAPI } = await import("/web/lib/calendar.ts");
    await CalAPI.setCalendar("internal", { enabled: false });
  });
  await plan.click();
  await modal.getByText(/飞书已连接/).waitFor();
  assert.equal(await modal.getByRole("button",{name:"保存"}).count(),0);
  assert.equal(events.length,1);
  const download = page.waitForEvent("download");
  await button("下载 .ics",modal).click();
  const text = await readFile(await (await download).path(),"utf8");
  assert.equal(text.match(/BEGIN:VEVENT/g)?.length,2);
  assert.match(text,/SUMMARY:复盘/);
  assert.doesNotMatch(text,/^ATTENDEE|^METHOD:/m);
  const calls = drafts.length;
  access = "bind";
  await button("重试",modal).click();
  await modal.getByLabel("标题").waitFor();
  assert.equal(syncs,1);
  assert.equal(drafts.length,calls);
  assert.equal(await target.inputValue(),"local");
  await button("取消",modal).click();
  await plan.click();
  await button("保存",modal).click();
  await modal.locator('input[value="复盘"]').waitFor();
  await button("保存",modal).click();
  await modal.waitFor({state:"hidden"});
  assert.equal(events.length,3);
  assert.equal((await tasks()).length,before+5);
  // 计划三个入口均使用灵感协议，不根据页签选择动作。
  await page.goto(dev.base + "/plan");
  const input = page.getByRole("textbox", {name:"新建待办或日程"});
  const nav = page.locator(".plan-tabs");
  const submit = button("添加到计划");
  async function checkBar(width, href) {
    await page.setViewportSize({width, height:800});
    // 宽屏上几个入口在侧栏里，顶栏这个位置换成页面标题；窄屏上是页签
    const lead = width >= 821 ? page.locator(".topbar .plan-title") : nav;
    await nav.locator(`a[aria-current="page"][href="${href}"]`).waitFor({state: width >= 821 ? "attached" : "visible"});
    await lead.waitFor();
    await input.waitFor();
    assert.equal(await page.locator(".todo-add-input").count(), 1);
    const tabs = await lead.boundingBox();
    const form = await page.locator(".topbar .plan-input").boundingBox();
    assert.ok(form.x + form.width <= width);
    if (width <= 560) {
      assert.ok(tabs.y + tabs.height + 6 <= form.y);
      assert.ok(form.width >= width - 32 && form.height >= 44);
      assert.ok((await input.boundingBox()).width >= width - 100);
      assert.ok(await page.locator(".topbar").evaluate(el => el.scrollWidth <= el.clientWidth));
      if (href === "/plan") {
        assert.ok(await page.locator(".plan-page").evaluate(el => el.scrollWidth <= el.clientWidth));
        const row = page.locator(".plan-todo-head");
        const centers = await row.locator("h2, button, a").evaluateAll(items => items.map(el => {
          const rect = el.getBoundingClientRect();
          return rect.y + rect.height / 2;
        }));
        assert.equal(centers.length, 4);
        assert.ok(Math.max(...centers) - Math.min(...centers) < 1, "待办标题、两个操作和全部待办保持同一行");
        const more = await page.locator(".plan-more").boundingBox();
        assert.ok(more.x + more.width <= width - 16);
      }
    } else {
      assert.ok(tabs.x + tabs.width <= form.x);
      assert.ok(Math.abs(tabs.y + tabs.height / 2 - form.y - form.height / 2) <= 1);
    }
    assert.ok((await input.boundingBox()).width >= 80);
    if (process.env.WEB_SHOTS) await page.locator(".topbar").screenshot({path:process.env.WEB_SHOTS + "/plan-" + width + ".png"});
  }
  await checkBar(1366, "/plan");
  await input.fill("整理供应商清单");
  await page.route("**/api/calendar/draft", r => r.fulfill({status:503, json:{error:"模拟识别失败"}}), {times:1});
  await input.press("Enter");
  await page.getByText(/模拟识别失败/).first().waitFor();
  assert.equal(await input.inputValue(), "整理供应商清单");
  assert.equal((await tasks()).length, before+5);
  await page.locator('a[href="/plan/calendar"]:visible').first().click();
  await checkBar(320, "/plan/calendar");
  assert.equal(await input.inputValue(), "整理供应商清单");
  await submit.click();
  await page.locator('.plan-input input[value=""]').waitFor();
  assert.deepEqual(drafts.at(-1), {text:"整理供应商清单", classify:true, inspiration:true});
  assert.equal((await tasks()).length, before+6);
  await nav.getByRole("link", {name:"待办"}).click();
  await checkBar(390, "/plan/todo");
  await page.locator(".todo-row").filter({hasText:"整理供应商清单"}).first().waitFor();
  await input.fill("明天评审");
  await input.press("Enter");
  await modal.getByLabel("标题").waitFor();
  assert.equal(events.length, 3);
  await button("保存",modal).click();
  await modal.waitFor({state:"hidden"});
  assert.equal(events.length, 4);
  assert.equal(await input.inputValue(), "");
  await nav.getByRole("link", {name:"今天"}).click();
  await checkBar(320, "/plan");
  const mixed = "剪头发、订去浦东机场的车、评审和复盘";
  await input.fill(mixed);
  await submit.click();
  await button("保存",modal).click();
  await modal.locator('input[value="复盘"]').waitFor();
  await button("取消",modal).click();
  assert.equal(await input.inputValue(), mixed);
  assert.equal((await tasks()).length, before+8);
  const count = drafts.length;
  await submit.click();
  await modal.locator('input[value="复盘"]').waitFor();
  await button("保存",modal).click();
  await modal.waitFor({state:"hidden"});
  assert.equal(drafts.length, count);
  assert.equal(events.length, 6);
  assert.equal((await tasks()).length, before+8);
  assert.equal(await input.inputValue(), "");
  assert.deepEqual(forbidden, []);
  assert.deepEqual(leaks, []);
  console.log("✓ 计划页共用输入框、手机分行布局、跨页保留、日历加待办、待办加日程、混合批次取消后续办");
  // An ellipsized calendar name must never hide the separate permission label.
  for (const [rights, label, width] of [["read","只读",320],["bind","可新建",390],["write","可新建",1366]]) {
    access = rights;
    await page.setViewportSize({width,height:844});
    await page.goto(dev.base + "/settings?test=" + rights + "#calendar");
    const feishu = page.locator("#calendar .cal-cal").filter({ hasText: "跨部门联合项目的飞书工作日历" });
    await feishu.locator("small").filter({hasText:label}).waitFor();
    assert.ok(await feishu.evaluate(row => {
      const bounds = row.getBoundingClientRect(), name = row.querySelector(".n > span").getBoundingClientRect();
      const role = row.querySelector("small").getBoundingClientRect();
      return role.width > 0 && role.right <= Math.min(bounds.right, innerWidth) + 1 &&
        role.left >= bounds.left && (role.top >= name.bottom || role.left >= name.right);
    }), label + " at " + width);
  }
  console.log("✓ 窄屏日历权限标记");
  console.log("✓ 整篇灵感：提取待办、避免重复、日程取消和保存、无邀请和无会话");
  console.log("✓ 灵感：空的离开就删、个人库、改名、听写入口、只译正文、保留原文、同名保护和窄屏空译文");
} finally {
  await browser.close();
  dev.stop();
}
