// 助理对话页右侧「本对话文件」面板的浏览器回归测试（不需要模型或账号）。
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { createServer } from "vite";

const server = await createServer({ configFile: false, server: { host: "127.0.0.1", port: 0, hmr: false } });
try {
  await server.listen();
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" });
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));

    const html = await server.transformIndexHtml("/files-pane.html", `
      <div id="root" style="display:flex;height:100vh;width:100vw"></div>
      <script type="module">
        import { createElement } from "react";
        import { createRoot } from "react-dom/client";
        import { ConversationsPage } from "/web/ui/Conversations";
        import { useStore } from "/web/lib/store";
        import { API } from "/web/lib/api";
        import "/web/styles.css";

        const blobs = {
          "k-md": new Blob(["# 季度总结\\n\\n- 营收增长 24%\\n- 客户留存率 93%"], { type: "text/markdown" }),
          "k-txt": new Blob(["alpha=1\\nbeta=2\\n"], { type: "text/plain" }),
          "k-svg": new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="#3a6b8c"/></svg>'], { type: "image/svg+xml" }),
        };
        API.blob = async (key) => {
          if (!blobs[key]) throw new Error("missing blob: " + key);
          return blobs[key];
        };

        const conv = { id: "c1", title: "周报整理", createdAt: 1, updatedAt: 2 };
        const messages = [
          {
            id: "m1", role: "user", text: "帮我整理数据", toolCalls: [], isError: false, isNote: false, createdAt: 1,
            attachments: [{ id: "a1", kind: "text", filename: "raw.txt", mimeType: "text/plain", summary: "2 行", fileKey: "k-txt" }],
          },
          {
            id: "m2", role: "assistant", text: "已经整理好文档和图表。", toolCalls: [], isError: false, isNote: false, createdAt: 2,
            files: [
              { id: "f1", filename: "chart.svg", size: 108, remoteKey: "k-svg" },
              { id: "f2", filename: "季度总结.md", size: 64, remoteKey: "k-md" },
            ],
          },
        ];

        useStore.setState({
          conversations: [conv],
          listLoaded: true,
          listComplete: true,
          messages: { c1: messages },
        });

        const root = createRoot(document.getElementById("root"));
        root.render(createElement(ConversationsPage, { id: "c1", mode: "open", menu: null }));
      </script>`);

    await page.route("**/files-pane.html", (route) => route.fulfill({ contentType: "text/html", body: html }));
    await page.route("**/api/**", (route) => route.fulfill({ json: {} }));
    await page.goto(server.resolvedUrls.local[0] + "files-pane.html");

    const pane = page.locator(".conv-files-pane");
    await pane.waitFor({ state: "visible" });

    // 1. 宽度在 1280px 下与 .agent-panel 一致（400px）
    const box1280 = await pane.boundingBox();
    assert.ok(box1280, "文件面板应有可见尺寸");
    assert.equal(Math.round(box1280.width), 400, "1280px 视口下宽度应为 400px");

    // 2. 在 1520px 宽屏下与 .agent-panel 一致（440px）
    await page.setViewportSize({ width: 1520, height: 800 });
    const box1520 = await pane.boundingBox();
    assert.ok(box1520);
    assert.equal(Math.round(box1520.width), 440, ">=1500px 视口下宽度应为 440px");
    await page.setViewportSize({ width: 1280, height: 800 });

    // 3. 上半部文件列表在下半部预览上方，且最新文件排在最前并自动预览
    const listBox = await page.locator(".conv-files-list").boundingBox();
    const previewBox = await page.locator(".conv-files-preview").boundingBox();
    assert.ok(listBox && previewBox && listBox.y + listBox.height <= previewBox.y + 1, "文件列表应在预览区域上方");

    const items = page.locator(".conv-file-item");
    assert.equal(await items.count(), 3);
    assert.match(await items.nth(0).textContent(), /季度总结\.md/);
    assert.match(await items.nth(1).textContent(), /chart\.svg/);
    assert.match(await items.nth(2).textContent(), /raw\.txt/);

    await page.locator(".conv-file-md h1", { hasText: "季度总结" }).waitFor();

    // 4. 点击列表里的文本文件，下半部切换为文本预览
    await items.nth(2).click();
    await page.locator(".conv-file-text", { hasText: "alpha=1" }).waitFor();

    // 5. 关闭文件面板后，点击对话里的文件卡片重新打开并选中对应文件
    await page.getByLabel("关闭文件面板").click();
    await pane.waitFor({ state: "hidden" });

    await page.locator(".convs-main .file-card", { hasText: "季度总结.md" }).click();
    await pane.waitFor({ state: "visible" });
    await page.locator(".conv-file-md h1", { hasText: "季度总结" }).waitFor();

    // 6. 顶栏切换按钮可以收起和再打开
    await page.locator(".conv-files-toggle").click();
    await pane.waitFor({ state: "hidden" });
    await page.locator(".conv-files-toggle").click();
    await pane.waitFor({ state: "visible" });

    assert.deepEqual(errors, [], "页面不应有未捕获脚本错误");
    console.log("chat-files-pane-e2e OK");
  } finally {
    await browser.close();
  }
} finally {
  await server.close();
}
