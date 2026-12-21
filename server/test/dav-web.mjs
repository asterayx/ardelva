// 系统日历（CalDAV）端到端：在网页设置里添加设备，拿到的地址和密码经 Worker → Durable Object 读写 Ardelva 日历，
// 写进来的日程出现在网页日历里；网页上改了，CalDAV 读到新的；断开后密码失效。
// CHROMIUM_PATH=/usr/bin/chromium node test/dav-web.mjs
import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const dev = await startDevServer(18849, "dav-test", {}, "PERSONAL_STORAGE=sync\n");
const browser = await launchBrowser();
const page = await browser.newPage({ locale: "zh-CN", timezoneId: "Asia/Shanghai", viewport: { width: 1280, height: 900 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.setDefaultTimeout(15000);
try {
  await page.goto(dev.base + "/chat");
  await page.locator("input").first().fill(dev.token);
  await page.locator("form button, .login-card button").last().click();
  await page.locator(".composer textarea").waitFor();

  await page.goto(dev.base + "/settings#calendar");
  await page.getByText("在系统日历中使用", { exact: true }).waitFor();
  await page.getByLabel("设备名称", { exact: true }).fill("测试 iPhone");
  await page.getByRole("button", { name: "添加设备", exact: true }).click();
  const fields = page.locator(".cal-device-fields dd");
  await fields.first().waitFor();
  const [host, user, password, url] = await fields.allInnerTexts();
  assert.equal(host, new URL(dev.base).host);
  assert.match(user, /^[0-9a-f]{64}$/);
  assert.equal(url, dev.base + "/api/dav/" + user + "/");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "下载描述文件（iPhone、Mac）", exact: true }).click();
  const profile = await (await download).createReadStream();
  let text = "";
  for await (const chunk of profile) text += chunk;
  assert.match(text, /com\.apple\.caldav\.account/);
  assert.ok(text.includes("<key>CalDAVPassword</key><string>" + password + "</string>"));
  assert.ok(text.includes("<key>CalDAVPrincipalURL</key><string>" + url + "</string>"));
  await page.getByRole("button", { name: "完成", exact: true }).click();
  await page.getByText("测试 iPhone").first().waitFor();
  console.log("settings OK");

  const auth = "Basic " + Buffer.from(user + ":" + password).toString("base64");
  const dav = (path, init = {}) => fetch(new URL(path, dev.base), { redirect: "manual", ...init, headers: { authorization: auth, ...init.headers } });

  // 手动添加账户时只填了服务器：/.well-known/caldav 按用户名转到这个账户
  const known = await dav("/.well-known/caldav", { method: "PROPFIND" });
  assert.equal(known.status, 301);
  assert.equal(known.headers.get("location"), "/api/dav/" + user + "/");
  assert.equal((await fetch(dev.base + "/.well-known/caldav", { method: "PROPFIND", redirect: "manual" })).status, 401);

  const root = await dav(url, { method: "PROPFIND", headers: { depth: "1" }, body: '<propfind xmlns="DAV:"><prop><resourcetype/><current-user-principal/></prop></propfind>' });
  assert.equal(root.status, 207);
  assert.match(await root.text(), /\/ardelva\/<\/d:href>/);
  assert.equal((await fetch(url, { method: "PROPFIND", headers: { authorization: "Basic " + Buffer.from(user + ":wrong").toString("base64") } })).status, 401);

  // 系统日历新建一个带提醒的日程
  const uid = crypto.randomUUID().toUpperCase();
  const ics = (title) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Apple Inc.//iOS 18.0//EN", "BEGIN:VEVENT", "UID:" + uid, "DTSTAMP:20261220T010000Z",
    "DTSTART;TZID=Asia/Shanghai:20270115T150000", "DTEND;TZID=Asia/Shanghai:20270115T160000", "SUMMARY:" + title,
    "BEGIN:VALARM", "TRIGGER:-PT15M", "ACTION:DISPLAY", "DESCRIPTION:Reminder", "END:VALARM", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
  const put = await dav(url + "ardelva/" + uid + ".ics", { method: "PUT", headers: { "if-none-match": "*", "content-type": "text/calendar" }, body: ics("从 iPhone 建的") });
  assert.equal(put.status, 201, await put.text());

  await page.goto(dev.base + "/plan/calendar?date=2027-01-15");
  await page.getByText("从 iPhone 建的", { exact: true }).first().click();
  await page.getByText("提前 15 分钟提醒").waitFor();
  // 连着系统日历时，编辑界面说明提醒由系统日历发（下面编辑时检查）
  console.log("calendar OK");

  // 网页上改标题，CalDAV 读到新的（ETag 跟着变）
  const before = (await dav(url + "ardelva/" + uid + ".ics")).headers.get("etag");
  await page.getByRole("button", { name: "编辑", exact: true }).first().click();
  await page.getByLabel("标题", { exact: true }).fill("网页改过");
  await page.getByText("提醒由连接的系统日历发出", { exact: true }).waitFor();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByLabel("标题", { exact: true }).waitFor({ state: "hidden" });
  // 同步库：网页先存在浏览器里的副本，再同步到服务器（服务器是唯一来源，CalDAV 读的是服务器）
  let after, body = "";
  for (let i = 0; i < 30 && !body.includes("SUMMARY:网页改过"); i++) {
    await new Promise((r) => setTimeout(r, 1000));
    after = await dav(url + "ardelva/" + uid + ".ics");
    body = await after.text();
  }
  assert.match(body, /SUMMARY:网页改过/);
  assert.notEqual(after.headers.get("etag"), before);
  // 旧 ETag 写不进去
  assert.equal((await dav(url + "ardelva/" + uid + ".ics", { method: "PUT", headers: { "if-match": before }, body: ics("过期的修改") })).status, 412);

  // 断开设备：密码马上失效
  await page.goto(dev.base + "/settings#calendar");
  await page.getByRole("button", { name: "断开「测试 iPhone」？" }).click();
  await page.locator(".modal").getByRole("button", { name: "断开", exact: true }).click();
  await page.getByRole("button", { name: "断开「测试 iPhone」？" }).waitFor({ state: "detached" });
  assert.equal((await dav(url, { method: "PROPFIND" })).status, 401);
  assert.deepEqual(errors, []);
  console.log("dav-web OK");
} catch (e) {
  console.error(dev.output().slice(-3000));
  throw e;
} finally {
  await browser.close();
  dev.stop();
}
