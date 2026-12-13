// Run after node ../website/build.mjs. Serve the static build without visiting production.
import assert from "node:assert/strict";
import { firefox, webkit } from "playwright";
import { launchBrowser } from "./embed/host.mjs";
import { readFileSync } from "node:fs";

const root = "https://ardelva.com";
const config = JSON.parse(readFileSync("../website/wrangler.json"));
const policy = readFileSync("../website/dist/_headers", "utf8").match(/Content-Security-Policy: (.+)/)[1];
assert.deepEqual(config.routes, [{ pattern: "ardelva.com/*", zone_name: "ardelva.com" }]);
assert.equal(config.workers_dev, false);
assert.equal(config.preview_urls, false);
for (const engine of ["chromium", "firefox", "webkit"]) {
  const browser = await (engine === "chromium" ? launchBrowser() : { firefox, webkit }[engine].launch());
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    // Firefox can take longer on a cold CI runner. Keep the shorter limit for UI actions.
    page.setDefaultNavigationTimeout(30000);
    const failures = [];
    page.on("pageerror", e => failures.push(e.message));
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== root) {
        failures.push(url.host);
        return route.abort();
      }
      const path = url.pathname + (url.pathname.endsWith("/") ? "index.html" : "");
      return route.fulfill({ path: "../website/dist" + path, headers: { "Content-Security-Policy": policy } });
    });
    const checkLayout = async () => {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
        Array.from(document.images).every(img => img.complete && img.naturalWidth > 0) &&
        document.querySelector(".workspace").scrollWidth <= document.querySelector(".workspace").clientWidth));
    };
    const select = value => page.locator('label:has([value="' + value + '"])').click();
    const switchLanguage = async dest => {
      await Promise.all([page.waitForURL(url => url.pathname === dest), page.locator("#language").click()]);
      await page.waitForLoadState("load");
    };
    for (const width of [320, 390, 820, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const path of ["/", "/en/"]) {
        console.log(engine, width, path);
        await page.goto(root + path);
        assert.equal(await page.locator("link[rel=canonical]").getAttribute("href"), root + path);
        assert.equal(await page.locator("html").getAttribute("lang"), path === "/" ? "zh-CN" : "en");
        assert.equal(await page.locator('a[href="https://app.ardelva.com/"]').count(), 3);
        if (path === "/en/") assert.doesNotMatch(await page.locator("main").textContent(), /\p{Script=Han}/u);
        assert.equal(await page.locator(".intro .secondary").getAttribute("href"), "#deploy");
        assert.match(await page.locator(".boundary").innerText(), path === "/" ? /外部 API/ : /external APIs/);
        await checkLayout();
        if (process.env.SITE_SHOTS && engine === "chromium")
          await page.screenshot({ path: process.env.SITE_SHOTS + "/" + width + (path === "/" ? "zh" : "en") + ".png", fullPage: true });
        await page.locator('[data-task="list"]').check();
        await select("board");
        assert.equal(await page.locator(".columns section:last-child [data-card]").count(), 2);
        await checkLayout();
        await switchLanguage(path === "/" ? "/en/" : "/");
        assert.ok(await page.locator(".board").isVisible());
        assert.ok(await page.locator(".columns section:last-child [data-card=list]").isVisible());
        await select("review");
        assert.ok(await page.locator(".review").isVisible());
        await checkLayout();
        await select("notes");
        assert.ok(await page.locator('[data-task="list"]').isChecked());
        await page.locator('a[href="#private"]').click();
        assert.ok(await page.locator("#private p").isVisible());
        await switchLanguage(path);
        assert.ok(await page.locator("#private p").isVisible());
        assert.ok(await page.locator(".notes").isVisible());
        assert.ok(await page.locator('[data-task="list"]').isChecked());
      }
    }
    await page.goto(root + "/#demo");
    await page.locator("#source summary").click();
    assert.ok(await page.locator("#source p").isVisible());
    await switchLanguage("/en/");
    assert.ok(await page.locator("#source p").isVisible());
    assert.match(await page.locator("#source p").innerText(), /Three colleagues/);
    await page.locator(".secondary").click();
    await page.waitForURL(root + "/en/#deploy");
    await page.locator("#models summary").click();
    assert.ok(await page.locator("#models p").isVisible());
    await page.goto(root + "/?view=invalid&done=999#demo");
    assert.ok(await page.locator(".notes").isVisible());
    assert.equal(await page.locator("[data-task]:checked").count(), 1);
    await select("review");
    await switchLanguage("/en/");
    assert.ok(await page.locator(".review").isVisible());
    await page.locator("#sharing summary").click();
    assert.ok(await page.locator("#sharing p").isVisible());
    await switchLanguage("/");
    assert.ok(await page.locator("#sharing p").isVisible());
    assert.deepEqual(failures, []);
    console.log(engine, "中英文产品页、交互示例、语言切换及 4 种宽度通过");
  } finally {
    await browser.close();
  }
}
