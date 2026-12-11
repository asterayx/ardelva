// App 里整屏用网页的页面（记忆、定时任务、运行统计、技能，web/embed/screen.tsx）的端到端测试：不需要 Mac 和模拟器。
// 网页是构建产物（Ardelva/Resources/WebEmbed/screen.html），后面接一台真的本机服务器（vite + workerd）；
// 测试顶替 App：把网页的 /api/… 请求带上令牌转给服务器（App 里是 CloudBridge.forward）、把服务器的变化告诉网页、收网页要 App 做的事。
// 用法：npm run embed:build && node test/screens-e2e.mjs
import assert from "node:assert/strict";
import { forwardApi, launchBrowser, openEmbed, startDevServer, startEmbedServer } from "./embed/host.mjs";

const log = (...a) => console.log("[screens]", ...a);
const dev = await startDevServer(18797);
const server = await startEmbedServer();
const browser = await launchBrowser();
let failed = 0;

async function waitFor(cond, what, timeout = 15_000) {
  const end = Date.now() + timeout;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(what);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function test(name, fn) {
  try { await fn(); log("✓", name); }
  catch (e) { failed++; console.error("[screens] ✗", name, "\n", e); }
}

async function open(path, opts = {}) {
  const e = await openEmbed(browser, server.origin, "screen", { api: forwardApi(dev.base, dev.token), ...opts });
  await e.call("look", { theme: "light", reading: "serif", fontSize: 16 });
  await e.call("go", path);
  return e;
}

try {
  await test("定时任务：新建、停用、服务器上的变化、点标题打开对话", async () => {
    const e = await open("/tasks");
    await e.page.getByText("还没有定时任务").waitFor();
    // 网页自己的顶栏和大标题不显示（标题在原生导航栏上）
    assert.equal(await e.page.locator(".topbar").isVisible(), false);
    assert.equal(await e.page.locator(".page-title").isVisible(), false);

    await e.page.getByRole("button", { name: "新建" }).click();
    await e.page.getByPlaceholder("早间新闻").fill("喝水");
    await e.page.getByPlaceholder("汇总今天的科技新闻，三条以内").fill("提醒我喝水");
    await e.page.getByRole("button", { name: "保存" }).click();
    await e.page.locator(".row-title", { hasText: "喝水" }).waitFor();
    let tasks = await dev.api("GET", "/tasks");
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].title, "喝水");
    assert.equal(tasks[0].enabled, true);

    await e.page.locator(".row label.switch").first().click();
    await waitFor(async () => (await dev.api("GET", "/tasks"))[0].enabled === false, "停用没有保存到服务器");

    // 别的设备加了一个任务：App 收到 tasks_changed 后告诉网页
    await dev.api("POST", "/tasks", { title: "周报", prompt: "写周报", notify: false, enabled: true, schedule: { type: "daily", time: "18:00", weekdays: [5] } });
    await e.call("changed", "tasks");
    await e.page.locator(".row-title", { hasText: "周报" }).waitFor();

    tasks = await dev.api("GET", "/tasks");
    const from = e.messages.length;
    await e.page.locator(".row-title a", { hasText: "喝水" }).click();
    const nav = await e.wait("nav", () => true, { from });
    assert.equal(nav.href, `/c/${tasks.find((t) => t.title === "喝水").convId}`);
    assert.deepEqual(e.errors, []);
    await e.close();
  });

  await test("记忆：添加、服务器上的变化", async () => {
    const e = await open("/memory");
    await e.page.getByText("还没有记忆").waitFor();
    await e.page.getByRole("button", { name: "添加", exact: true }).first().click();
    await e.page.locator(".modal textarea, [role=dialog] textarea").fill("住在上海浦东");
    await e.page.getByRole("button", { name: "保存" }).click();
    await e.page.locator(".row", { hasText: "住在上海浦东" }).waitFor();
    const state = await dev.api("GET", "/memory");
    assert.equal(state.memories.length, 1);
    assert.equal(state.memories[0].content, "住在上海浦东");

    await dev.api("DELETE", `/memory/${state.memories[0].id}`);
    await e.call("changed", "memory");
    await e.page.getByText("还没有记忆").waitFor();
    assert.deepEqual(e.errors, []);
    await e.close();
  });

  await test("运行统计：宽屏和窄屏都能显示", async () => {
    for (const viewport of [{ width: 390, height: 844 }, { width: 1100, height: 800 }]) {
      const e = await open("/stats", { viewport });
      await e.wait("api", (m) => m.path.startsWith("/runs"));
      await e.page.getByRole("button", { name: "30 天" }).click();
      await e.wait("api", (m) => m.path === "/stats?days=30");
      assert.equal(await e.page.locator(".error-text").count(), 0);
      assert.deepEqual(e.errors, []);
      await e.close();
    }
  });

  await test("技能：添加内置技能，打开 SKILL.md 交给 App", async () => {
    const e = await open("/skills");
    await e.page.getByText("还没有技能。").waitFor();
    await e.page.getByRole("button", { name: "添加" }).first().click();
    await waitFor(async () => (await dev.api("GET", "/skills")).skills.length === 1, "技能没有加到服务器");
    const skill = (await dev.api("GET", "/skills")).skills[0];
    const from = e.messages.length;
    await e.page.getByTitle("打开 SKILL.md").first().click();
    const nav = await e.wait("nav", () => true, { from });
    assert.equal(nav.href, `/notes/${skill.id}`);
    assert.deepEqual(e.errors, []);
    await e.close();
  });

  await test("品牌设置：上传 Logo（二进制来回都经过 App）、保存", async () => {
    const e = await open("/settings/brand");
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
    await e.page.locator(".brand-logo-slot input[type=file]").first().setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: png });
    const upload = await e.wait("api", (m) => m.method === "POST" && m.path.startsWith("/brand/logo"));
    assert.equal(upload.contentType, "image/png");
    // 上传后的预览：网页向 App 要图片原文件，拿到的字节和上传的一样
    const img = e.page.locator(".brand-logo-slot img").first();
    await img.waitFor();
    const bytes = await img.evaluate(async (el) => Array.from(new Uint8Array(await (await fetch(el.src)).arrayBuffer())));
    assert.deepEqual(Buffer.from(bytes), png);
    await e.page.getByRole("button", { name: "保存品牌设置" }).click();
    await waitFor(async () => !!(await dev.api("GET", "/config")).config.settings.brand?.logo?.light, "品牌设置没有保存到服务器");
    assert.deepEqual(e.errors, []);
    await e.close();
  });

  await test("连不上服务器：页面上显示 App 给的原因", async () => {
    const e = await open("/tasks", { api: () => ({ status: 503, body: { error: "连接云端后才能使用" } }) });
    await e.page.getByText("连接云端后才能使用").waitFor();
    await e.close();
  });

  await test("英文界面", async () => {
    const e = await open("/tasks", { locale: "en-US" });
    await e.page.getByRole("button", { name: "New" }).waitFor();
    await e.close();
  });
} finally {
  await browser.close();
  await server.close();
  dev.stop();
}
if (failed) { console.error(`[screens] ${failed} 个失败`); process.exit(1); }
log("全部通过");
