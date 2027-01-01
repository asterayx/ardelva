// Android 壳（Capacitor）与 Web Mobile 端到端对等验证：
// 在真实手机视口（390x844）注入 window.ardelvaShell + Capacitor.Plugins.ArdelvaShell，
// 端到端验证：1) 笔记打印走 shell_print  2) 链接分享显示「系统分享」并走 shell_share
// 3) 表格导出 CSV 走 shell_save_file  4) 点系统通知 ardelva-shell-open 跳转页面
import assert from "node:assert/strict";
import { startDevServer, launchBrowser } from "./embed/host.mjs";

const dev = await startDevServer(19248, "owner", {}, "PERSONAL_STORAGE=sync\n");
const browser = await launchBrowser();
try {
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 390, height: 844 }, hasTouch: true });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(15000);

  await page.addInitScript(() => {
    const calls = [];
    window.__shellCalls = calls;
    Object.defineProperty(window, "ardelvaShell", {
      value: Object.freeze({ platform: "android", version: "0.1.0" }),
    });
    window.Capacitor = {
      Plugins: {
        ArdelvaShell: {
          invoke: async (payload) => {
            calls.push(payload);
            return { value: payload?.args?.filename ?? "ok" };
          },
        },
      },
    };
  });

  // 登录
  await page.goto(dev.base + "/settings");
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await page.getByRole("button", { name: "进入", exact: true }).click();
  await page.locator(".mtabs").waitFor();

  // 1. 创建一篇笔记，验证 /print/notes/:id 点击「存为 PDF」走 shell_print
  const { note } = await dev.api("PUT", "/notes/file", { path: "安卓打印测试.md", baseRev: 0, content: "# 安卓打印测试\n\n正文内容。" });
  assert.ok(note?.id, "应返回新建笔记 id");
  await page.goto(`${dev.base}/print/${note.id}`);
  const printBtn = page.getByRole("button", { name: "存为 PDF" });
  await printBtn.waitFor();
  await page.waitForFunction(() => {
    const b = [...document.querySelectorAll("button")].find((el) => el.textContent?.includes("存为 PDF"));
    return !!b && !b.disabled;
  });
  await printBtn.click();
  await page.waitForFunction(() => window.__shellCalls.some((c) => c.cmd === "shell_print"));
  const printCall = await page.evaluate(() => window.__shellCalls.find((c) => c.cmd === "shell_print"));
  assert.match(String(printCall.args?.title ?? ""), /安卓打印测试/);

  // 2. 在笔记页创建分享链接，验证 Android 壳显示「系统分享」并调用 shell_share
  await page.goto(`${dev.base}/notes/${note.id}`);
  await page.locator(".notes-main .topbar .row-menu > button").click();
  await page.getByRole("button", { name: "链接分享", exact: true }).click();
  await page.getByRole("button", { name: "预览分享内容", exact: true }).click();
  await page.getByRole("button", { name: "创建链接", exact: true }).click();
  const shareBtn = page.getByRole("button", { name: "系统分享", exact: true });
  await shareBtn.waitFor();
  await shareBtn.click();
  await page.waitForFunction(() => window.__shellCalls.some((c) => c.cmd === "shell_share"));
  const shareCall = await page.evaluate(() => window.__shellCalls.find((c) => c.cmd === "shell_share"));
  assert.match(String(shareCall.args?.url ?? ""), /^https?:\/\/.+\/l\//);

  // 3. 创建表格并导出 CSV，验证 saveBlob 在 Android 壳中走 shell_save_file
  const tbl = await dev.api("POST", "/tables", {
    name: "安卓导出表",
    columns: [{ name: "名称", type: "text" }],
  });
  const colId = tbl.columns[0].id;
  await dev.api("POST", `/tables/${tbl.id}/rows`, { values: { [colId]: "测试行" } });
  await page.goto(`${dev.base}/tables/${tbl.id}`);
  await page.getByText("测试行").waitFor();
  await page.locator(".dt-toolbar").getByRole("button", { name: "更多", exact: true }).click();
  await page.getByRole("menuitem", { name: "导出 CSV", exact: true }).click();
  await page.waitForFunction(() => window.__shellCalls.some((c) => c.cmd === "shell_save_file"));
  const saveCall = await page.evaluate(() => window.__shellCalls.find((c) => c.cmd === "shell_save_file"));
  assert.match(String(saveCall.args?.filename ?? ""), /\.csv$/i);
  const decoded = Buffer.from(String(saveCall.args?.base64 ?? ""), "base64").toString("utf8");
  assert.match(decoded, /测试行/);

  // 4. 点系统通知派发 ardelva-shell-open，验证 SPA 跳转到 /plan
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("ardelva-shell-open", { detail: "/plan" })));
  await page.waitForURL(/\/plan/);

  assert.deepEqual(errors, [], "Android 壳网页端不应有未捕获异常");
  console.log("Android shell web E2E OK");
} finally {
  await browser.close();
  await dev.stop();
}
