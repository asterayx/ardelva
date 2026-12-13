// Run after node ../website/build.mjs. Serve the built files in memory, never visit production.
import assert from "node:assert/strict";
import { firefox, webkit } from "playwright";
import { launchBrowser } from "./embed/host.mjs";
import { readFileSync } from "node:fs";

const root = "https://ardelva.com";
const config = JSON.parse(readFileSync("../website/wrangler.json"));
assert.deepEqual(config.routes, [{pattern: "ardelva.com", custom_domain: true}]);
for (const engine of ["chromium", "firefox", "webkit"]) {
  const browser = await (engine === "chromium" ? launchBrowser() : { firefox, webkit }[engine].launch());
  try {
    const page = await browser.newPage();
    const failures = [];
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== root) {
        failures.push(url.host);
        return route.abort();
      }
      const path = url.pathname + (url.pathname.endsWith("/") ? "index.html" : "");
      return route.fulfill({ path: "../website/dist" + path });
    });
    for (const width of [320, 390, 820, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(root);
      for (const path of ["/", "/en/"]) {
        assert.equal(page.url(), root + path);
        assert.equal(await page.locator("link[rel=canonical]").getAttribute("href"), root + path);
        assert.equal(await page.locator("html").getAttribute("lang"), path === "/" ? "zh-CN" : "en");
        assert.equal(await page.locator('a[href="https://app.ardelva.com/"]').count(), 3);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
          Array.from(document.images).every(img => img.complete && img.naturalWidth > 0)));
        if (process.env.SITE_SHOTS && engine === "chromium")
          await page.screenshot({ path: process.env.SITE_SHOTS + "/" + width + (path === "/" ? "zh" : "en") + ".png", fullPage: true });
        await page.locator("summary").click();
        assert.ok(await page.locator("details p").isVisible());
        await Promise.all([page.waitForURL(root + (path === "/" ? "/en/" : "/")), page.locator("nav a[lang]").click()]);
      }
    }
    assert.deepEqual(failures, []);
    console.log(engine, "中英文产品页、入口及 4 种宽度通过");
  } finally {
    await browser.close();
  }
}
