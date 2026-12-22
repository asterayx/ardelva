import assert from "node:assert/strict";
import { launchBrowser, startDevServer, waitUntil } from "./embed/host.mjs";

const dev = await startDevServer(18782, "alice-token", { "bob-token": "bob" });
let browser;
try {
  browser = await launchBrowser();
  const ctx = await browser.newContext({ locale: "zh-CN" });
  const one = await ctx.newPage();
  const errors = [];
  ctx.on("weberror", e => errors.push(e.error().message));
  await one.goto(dev.base + "/chat");
  const login = async (page, token) => {
    await page.getByPlaceholder("访问令牌").fill(token);
    await page.getByRole("button", { name: "进入", exact: true }).click();
  };
  await login(one, "invalid");
  await one.locator(".error-text").waitFor();
  assert.equal(await one.evaluate(() => localStorage.getItem("ardelva.token")), null);
  const sockets=[];
  ctx.on("page",p=>p.on("websocket",ws=>sockets.push(ws.url())));
  one.on("websocket",ws=>sockets.push(ws.url()));
  await login(one, dev.token);
  await one.locator(".composer textarea").fill("Alice unsent");
  assert.equal(await one.evaluate(()=>localStorage.getItem("ardelva.token")),null);
  const cookie=(await ctx.cookies()).find(c=>c.name==="ardelva_session");
  assert.ok(cookie?.httpOnly && !cookie.value.includes(dev.token));
  assert.ok(!sockets.some(url=>url.includes("token=")));
  assert.equal((await ctx.request.post(dev.base+"/api/config/ops",{data:{ops:[]}})).status(),403);
  const two = await ctx.newPage();
  await two.goto(dev.base + "/settings#account");
  await two.getByText("退出登录", { exact: true }).click();
  await one.getByPlaceholder("访问令牌").waitFor();
  await two.getByPlaceholder("访问令牌").waitFor();
  await two.evaluate(() => localStorage.setItem("ardelva.recent", JSON.stringify([{kind:"note", id:"old"}])));
  const posted = [];
  ctx.on("request", r => { if (r.url().endsWith("/recent") && r.method() === "POST") posted.push(r.postData()); });
  await login(two, "bob-token");
  await one.waitForFunction(() => localStorage.getItem("ardelva.activeAccount") === "bob");
  // The storage event reloads this tab. Wait for its own authenticated shell
  // before navigating, otherwise location.replace("/") can interrupt /chat.
  await one.locator(".shell .main").waitFor();
  await waitUntil(one, async () => (await import("/web/lib/api.ts")).auth.userId === "bob");
  await one.goto(dev.base + "/chat", { waitUntil: "domcontentloaded" });
  await one.locator(".composer textarea").waitFor();
  await waitUntil(one, async () => (await import("/web/lib/api.ts")).auth.userId === "bob");
  assert.equal(await one.locator(".composer textarea").inputValue(), "");
  assert.ok(!posted.some(s => s.includes('"old"')));
  const res = await ctx.request.post(dev.base + "/api/config/ops", {
    headers: { authorization: "Bearer bob-token", "x-ardelva-user": "tester" }, data: { ops: [] },
  });
  assert.equal(res.status(), 401);
  await two.evaluate(async () => (await import("/web/lib/api.ts")).auth.logout());
  await one.getByPlaceholder("访问令牌").waitFor();
  assert.deepEqual(errors, []);
  console.log("✓ token validation, logout, switching users, stale write rejection, cache isolation");
} finally { await browser?.close(); dev.stop(); }
