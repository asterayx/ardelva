// 本地空账号，真实的本地服务。任务只建、停、改、删，模型能力测试仅连接回环地址的模拟服务。
import http from "node:http";
import assert from "node:assert/strict";
import { join } from "node:path";
import { firefox, webkit } from "playwright";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

// This suite injects HTTP failures into the legacy server-side todo API.
const dev = await startDevServer(18775, "embed-test-token", { "first-library-token": "first-library" }, "PERSONAL_STORAGE=server\n");
let browser;
try {
  const engine = process.env.WEB_ENGINE ?? "chromium";
  browser = engine === "chromium" ? await launchBrowser() : await ({ firefox, webkit })[engine].launch();
  // The first creation dialog can open before the personal templates have arrived.
  // Hold the seed response across Enter, then verify the actual saved Markdown.
  const first = await browser.newPage({ locale: "zh-CN", viewport: { width: 1366, height: 768 } });
  const seed = Promise.withResolvers();
  let attempts = 0;
  await first.route("**/api/notes/seed-templates", async route => {
    attempts++;
    await seed.promise;
    await route.continue();
  });
  await first.goto(dev.base + "/notes");
  await first.getByPlaceholder("访问令牌").fill("first-library-token");
  await first.getByRole("button", { name: "进入", exact: true }).click();
  const side = first.locator(".sidebar");
  await side.locator(".conn a[href='/settings']").waitFor();
  assert.equal(await side.locator("a[href='/settings']").count(), 1);
  assert.equal(await side.locator(".conn-account").innerText(), "first-library");
  assert.ok(await side.locator(".conn").evaluate(row => {
    const boxes = Array.from(row.children, c => c.getBoundingClientRect());
    return boxes.every(b => Math.abs(b.top + b.height / 2 - (boxes[0].top + boxes[0].height / 2)) < 2)
      && row.scrollWidth <= row.clientWidth + 1;
  }));
  await first.keyboard.press("Alt+n");
  const title = first.locator(".newpage input").first();
  await title.fill("首次建文");
  await title.press("Enter");
  assert.ok(await first.getByRole("dialog").getByRole("button", {name: "新建", exact: true}).isDisabled());
  seed.resolve();
  await first.getByRole("radio", {name: "文档", exact: true}).click();
  const saved = first.waitForResponse(r => r.url().endsWith("/api/notes/file") && r.request().method() === "PUT");
  await title.press("Enter");
  const response = await saved;
  assert.equal(response.status(), 200);
  const body = response.request().postDataJSON();
  assert.match(body.content, /type: 文档/);
  assert.match(body.content, /# 首次建文/);
  assert.match(body.content, /## 背景/);
  assert.equal(attempts, 1);
  await first.close();
  console.log("✓ 个人库首次建文等待模板并保存文档正文，设置和账号同排");

  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 320, height: 568 }, hasTouch: true });
  page.setDefaultTimeout(30000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const go = async path => {
    // 等上一个页面的写操作、列表刷新和动态导入完成，再开始下一个独立场景。
    if (page.url() !== "about:blank") await page.waitForLoadState("networkidle");
    await page.goto(dev.base + path, { waitUntil: "networkidle" });
  };
  const dialog = page.getByRole("dialog");
  const button = (name, box = page) => box.getByRole("button", { name, exact: true });
  const shot = async name => {
    if (process.env.WEB_SHOTS) await page.screenshot({ path: join(process.env.WEB_SHOTS, name + ".png"), animations: "disabled" });
  };
  const fits = async () => {
    await dialog.waitFor();
    assert.ok(await dialog.evaluate(d => d.scrollWidth <= d.clientWidth + 1 && d.getBoundingClientRect().right <= innerWidth && d.getBoundingClientRect().bottom <= innerHeight + 1));
  };
  await page.goto(dev.base + "/tasks");
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await button("进入").click();
  await page.locator(".main").waitFor();
  await page.getByText("还没有定时任务").waitFor();
  await shot("tasks320");
  await button("新建").tap();
  await fits();
  await page.waitForTimeout(350);
  await shot("schedule320");
  await dialog.locator("input.input").first().fill("每周计划");
  await dialog.locator("textarea").fill("列出未完成的待办");
  await button("一次", dialog).tap();
  await dialog.locator('[type="datetime-local"]').fill("2000-01-01T01:00");
  const save = button("保存", dialog);
  assert.ok(await save.isDisabled());
  await button("间隔", dialog).tap();
  await dialog.locator('[type="number"]').fill("5");
  assert.ok(await save.isDisabled());
  await dialog.locator('[type="number"]').fill("120");
  await page.route("**/api/tasks", route => route.request().method() === "POST"
    ? route.fulfill({ status: 503, json: { error: "稍后再试" } }) : route.continue(), { times: 1 });
  await save.tap();
  await dialog.getByText("稍后再试").waitFor();
  assert.equal(await dialog.locator("textarea").inputValue(), "列出未完成的待办");
  await save.tap();
  const task = page.locator(".task-list .row").filter({ hasText: "每周计划" });
  await task.waitFor();
  await shot("task-created320");
  const patched = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().includes("/api/tasks/"));
  await task.locator(".switch").tap();
  assert.ok((await patched).ok());
  await page.waitForLoadState("networkidle");
  await page.reload({ waitUntil: "networkidle" });
  await task.waitFor();
  assert.equal(await task.locator("input").isChecked(), false);
  await task.getByTitle("编辑").click();
  await dialog.locator("textarea").fill("更新每周计划");
  // 保存后列表还没拉回来就删除：页面要已经用上保存结果，不能拿旧版本去删
  const slowList = async route => {
    if (route.request().method() === "GET") await new Promise(r => setTimeout(r, 3000));
    await route.continue().catch(() => {});
  };
  await page.route("**/api/tasks", slowList);
  await save.click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal((await dev.api("GET", "/tasks"))[0].prompt, "更新每周计划");
  await task.getByTitle("删除").click();
  await button("删除", dialog).click();
  await page.getByText("还没有定时任务").waitFor();
  await page.unroute("**/api/tasks", slowList);
  console.log("✓ 定时任务校验、失败保留、重试、停用、改动和删除");
  await go("/memory");
  await page.locator(".memory-tabs").waitFor();
  await shot("memory320");
  await button("添加").first().tap();
  await fits();
  await dialog.locator("textarea").fill("偏好中文");
  await save.tap();
  const memory = page.locator(".row").filter({ hasText: "偏好中文" });
  await memory.first().getByTitle("设为核心资料").tap();
  await memory.first().getByTitle("取消核心资料").waitFor();
  await page.waitForLoadState("networkidle");
  await page.reload({ waitUntil: "networkidle" });
  await memory.first().getByTitle("取消核心资料").waitFor();
  await memory.first().getByTitle("删除").tap();
  await button("删除", dialog).tap();
  await memory.first().waitFor({ state: "hidden" });
  console.log("✓ 记忆添加、设为核心、刷新和删除");
  await go("/tables");
  await button("新建表格").tap();
  await fits();
  await dialog.locator("input").first().fill("回归表");
  await button("新建", dialog).tap();
  await page.waitForURL(/\/tables\/[^/]+$/);
  await go("/tables");
  await page.locator(".page").getByText("回归表", { exact: true }).first().waitFor();
  console.log("✓ 表格建立、跳转和重新读取");
  await go("/plan/todo");
  // 空账号未配置模型，只代替助理识别，待办的写入、刷新、勾选走真实服务。
  await page.route("**/api/calendar/draft", route => {
    assert.deepEqual(route.request().postDataJSON(), {text:"核对独立网页", classify:true, inspiration:true});
    return route.fulfill({json:{kind:"task", text:"核对独立网页", due:null}});
  });
  const input = page.locator(".topbar .todo-add-input");
  await input.fill("核对独立网页");
  await input.press("Enter");
  const todo = page.locator(".todo-row").filter({ hasText: "核对独立网页" }).first();
  await todo.waitFor();
  // 等 addTask 广播的 notes_changed 与防抖自动刷新落定，避免旧刷新在故障注入期间误清重试条
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(350);
  // R6-P2-01：从首次点击前到恢复后持续监听全部 toggle POST，避免局部路由计数遗漏重试/刷新期间的重复写入
  let allTogglePosts = 0;
  const onToggleReq = r => {
    if (r.url().endsWith("/api/notes/tasks/toggle") && r.method() === "POST") allTogglePosts++;
  };
  page.on("request", onToggleReq);
  let releaseRefreshGate;
  let refreshGateHit;
  let refreshPhase = "fail";
  const refreshInterleaved = new Promise(resolve => { refreshGateHit = resolve; });
  await page.route("**/api/notes/tasks/toggle", route => route.fulfill({ status: 503, json: { error: "模拟写入失败" } }), { times: 1 });
  await page.route("**/api/notes/tasks?*", async route => {
    if (refreshPhase === "fail") {
      return route.fulfill({ status: 503, json: { error: "模拟刷新失败" } });
    }
    if (refreshPhase === "hold") {
      refreshPhase = "pass";
      refreshGateHit();
      await new Promise(resolve => { releaseRefreshGate = resolve; });
    }
    return route.continue();
  });
  try {
    await todo.locator("input.cm-task").click();
    await page.locator(".todo-err").filter({ hasText: "模拟刷新失败" }).waitFor();
    assert.equal(await todo.locator("input.cm-task").isChecked(), false);
    assert.equal(allTogglePosts, 1);

    // 控制刷新与手动“重试”交错：先让首轮重试刷新挂起，在途再次触发刷新后放行，断言整个过程无新增 toggle POST
    refreshPhase = "hold";
    const retryBtn = button("重试", page.locator(".todo-panel"));
    await retryBtn.click();
    await refreshInterleaved;
    // 首轮刷新尚在途时再次点击重试，验证 inflight/again 合并刷新不会触发任何重复写入
    await retryBtn.click();
    const retryDone = page.waitForResponse(r => r.url().includes("/api/notes/tasks?") && r.ok());
    releaseRefreshGate();
    await retryDone;
    await page.locator(".todo-err").filter({ hasText: "模拟刷新失败" }).waitFor({ state: "hidden" });
    await page.waitForTimeout(350);
    assert.equal(allTogglePosts, 1, "刷新与手动重试交错期间不得产生任何新增 toggle POST");

    const toggled = page.waitForResponse(r => r.url().endsWith("/api/notes/tasks/toggle"));
    await todo.locator("input.cm-task").click();
    assert.ok((await toggled).ok());
    assert.equal(allTogglePosts, 2, "最终勾选应精确产生 1 次新的 toggle POST");
    await page.locator(".todo-row:not(.done)").filter({ hasText: "核对独立网页" }).waitFor({ state: "hidden" });
  } finally {
    page.off("request", onToggleReq);
    await page.unroute("**/api/notes/tasks?*");
  }
  await page.locator('.plan-tabs a[href="/plan/calendar"]').tap();
  await page.waitForURL("**/plan/calendar");
  await page.locator(".todo-add-input").first().waitFor();
  console.log("✓ 新增、勾选待办与日历切换");
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.locator(".sidebar").getByRole("tab", { name: "资料" }).click();
  const row = page.locator(".side-tree .tree-row").first();
  await row.waitFor();
  // 键盘焦点和展开状态在名字上（行里还有菜单按钮，按钮不能嵌套）
  const name = row.locator(".name");
  await name.focus();
  const expanded = await name.getAttribute("aria-expanded");
  assert.ok(expanded);
  await page.keyboard.press("Enter");
  assert.notEqual(await name.getAttribute("aria-expanded"), expanded);
  await row.locator(".row-menu button").first().focus();
  await page.keyboard.press("Enter");
  await row.locator(".pop-menu").waitFor();
  await page.keyboard.press("Escape");
  await row.locator(".pop-menu").waitFor({ state: "hidden" });
  assert.ok(await row.locator(".row-menu button").first().evaluate(el => el === document.activeElement));
  console.log("✓ 桌面文件树键盘操作和焦点恢复");
  // Run this against workerd too. Its fetch redirect options differ from Node.
  const levels = ["none", "low", "xhigh"];
  const probes = [];
  const model = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { reasoning_effort: effort } = JSON.parse(raw);
    probes.push(effort);
    const ok = levels.includes(effort);
    res.writeHead(ok ? 200 : 400, { "content-type": "application/json" });
    res.end(JSON.stringify(ok ? { choices: [{ message: { role: "assistant", content: "OK" } }] }
      : { error: { message: "unsupported reasoning_effort" } }));
  });
  try {
    await new Promise(resolve => model.listen(0, "127.0.0.1", resolve));
    const { config } = await dev.api("GET", "/config");
    const provider = { id: "PROBE", name: "Probe", format: "openai", model: "arbitrary", stream: false,
      baseURL: "http://127.0.0.1:" + model.address().port + "/v1", extraHeaders: "", effort: "", maxTokens: 2000 };
    await dev.api("PUT", "/config", { config: { ...config, providers: [provider], selectedProviderID: provider.id },
      secrets: { "provider.PROBE": "test" } });
    const results = await Promise.all(Array.from({ length: 5 }, () => dev.api("POST", "/config/effort", {})));
    for (const result of results) assert.deepEqual(result.levels, levels);
    await page.goto(dev.base + "/chat");
    await page.locator('.effort-btn[title^="思考强度"]').first().click();
    assert.deepEqual(await page.locator(".effort-item b").allTextContents(), ["自动", "不思考", "快速", "超深思考"]);
    assert.equal(probes.length, 8);
    console.log("✓ Worker 合并并发探测，网页只显示后端接受的档位");
  } finally { model.close(); }
  assert.deepEqual(errors, []);
} catch (e) {
  console.error(await browser?.contexts()[0]?.pages()[0]?.locator("body").innerText({ timeout: 1500 }).catch(() => ""));
  throw e;
} finally { await browser?.close(); dev.stop(); }
