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
const engines = process.env.SITE_BROWSERS?.split(",") ?? ["chromium", "firefox", "webkit"];
assert.ok(engines.length && engines.every(engine => ["chromium", "firefox", "webkit"].includes(engine)));
for (const engine of engines) {
  const browser = await (engine === "chromium" ? launchBrowser() : { firefox, webkit }[engine].launch());
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    // Firefox can take longer on a cold CI runner. Keep the shorter limit for UI actions.
    page.setDefaultNavigationTimeout(30000);
    const failures = [];
    page.on("pageerror", e => failures.push(e.message));
    const serveSite = target => target.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== root) {
        failures.push(url.host);
        return route.abort();
      }
      const path = url.pathname + (url.pathname.endsWith("/") ? "index.html" : "");
      return route.fulfill({ path: "../website/dist" + path, headers: { "Content-Security-Policy": policy } });
    });
    await serveSite(page);
    const checkLayout = async () => {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
        Array.from(document.images).every(img => img.complete && img.naturalWidth > 0) &&
        document.querySelector(".demo-shell").scrollWidth <= document.querySelector(".demo-shell").clientWidth));
    };
    const select = value => page.locator(`[data-scenario="${value}"]`).click();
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
        assert.equal(await page.locator('a[href="https://app.ardelva.com/"]').count(), 2);
        const demoLink=page.locator('.intro a[href="https://demo.ardelva.com/"]');
        assert.equal(await demoLink.count(),1);
        assert.equal((await demoLink.innerText()).trim(),path==="/"? "体验企业版":"Explore the enterprise demo");
        if (path === "/en/") assert.doesNotMatch(await page.locator("main").textContent(), /\p{Script=Han}/u);
        assert.equal(await page.locator(".intro .secondary").getAttribute("href"), "#deploy");
        assert.match(await page.locator(".boundary").innerText(), path === "/" ? /外部 API/ : /external APIs/);
        await checkLayout();
        if (process.env.SITE_SHOTS && engine === "chromium")
          await page.screenshot({ path: process.env.SITE_SHOTS + "/" + width + (path === "/" ? "zh" : "en") + ".png", fullPage: true });
        assert.equal(await page.locator(".story-steps, #next-step, #previous-step").count(), 0);
        // Meeting: create → record + type → template → todos → Plan.
        await select("meeting");
        await page.locator("#new-meeting").click();
        assert.ok(await page.locator("#generate-minutes").isDisabled());
        await page.locator("#meeting-template").click();
        assert.match(await page.locator("#inline-card").innerText(), path === "/" ? /议题.*讨论/s : /Agenda.*Discussion/s);
        await page.locator("#inline-card button").last().click();
        await page.locator("#record-button").click();
        const customPoints = path === "/" ? "首版只服务项目负责人；不做自动合并。<script>window.bad=1</script>" : "Project leads only; no automatic merging. <script>window.bad=1</script>";
        await page.locator("#manual-points").fill(customPoints);
        await page.waitForFunction(() => document.querySelector('#record-button').getAttribute('aria-pressed') === 'false');
        assert.equal(await page.locator("#manual-points").inputValue(), customPoints);
        await page.locator("#generate-minutes").click();
        assert.match(await page.locator("#note-content").innerText(), path === "/" ? /议题.*讨论.*手输重点.*结论/s : /Agenda.*Discussion.*Typed key points.*Conclusions/s);
        assert.ok((await page.locator("#note-content").innerText()).includes(customPoints));
        assert.deepEqual(await page.locator("#note-content h3").allTextContents(), path === "/" ? ["议题","讨论","结论"] : ["Agenda","Discussion","Conclusions"]);
        assert.equal(await page.evaluate(() => window.bad), undefined);
        assert.equal(await page.locator("#task-list input").count(), 2);
        await page.locator('[data-mode="plan"]').click();
        assert.equal(await page.locator("#plan-tasks input").count(), 0);
        await page.locator('[data-mode="notes"]').click();
        await page.locator("#add-to-plan").click();
        await page.locator("#add-to-plan").click();
        await page.locator("#view-plan").click();
        assert.equal(await page.locator("#plan-tasks input").count(), 2);
        await page.locator('#plan-tasks [data-task="0"]').check();
        await switchLanguage(path === "/" ? "/en/" : "/");
        assert.ok(await page.locator('#plan-tasks [data-task="0"]').isChecked());
        assert.ok(!page.url().includes("script"));
        await page.locator('[data-mode="notes"]').click();
        assert.ok((await page.locator("#note-content").innerText()).includes(customPoints));
        const meetingDownload = page.waitForEvent("download");
        await page.locator("#export-demo").click();
        const minutes = readFileSync(await (await meetingDownload).path(), "utf8");
        assert.ok(minutes.includes(customPoints));
        assert.match(minutes, /- \[x\]/);
        await switchLanguage(path);
        await checkLayout();
        // Idea: recording opens assistant → external → internal → four-section concept.
        await select("research");
        assert.ok(await page.locator(".demo-agent").isHidden());
        await page.locator("#record-button").click();
        await page.waitForFunction(() => document.querySelector('#record-button').getAttribute('aria-pressed') === 'false');
        assert.ok(await page.locator(".demo-agent").isVisible());
        assert.ok(await page.locator('[data-action="internal"]').isDisabled());
        assert.ok(await page.locator('[data-action="concept"]').isDisabled());
        await page.locator('[data-action="web"]').click();
        await page.locator('[data-source="external"]').click();
        assert.match(await page.locator("#inline-card").innerText(), path === "/" ? /市场观察/ : /Market observation/);
        await page.locator("#inline-card button").last().click();
        assert.ok(await page.locator('[data-action="concept"]').isDisabled());
        await page.locator('[data-action="internal"]').click();
        await page.locator('[data-action="concept"]').click();
        assert.deepEqual(await page.locator("#note-content h3").allTextContents(), path === "/" ? ["产品概念","市场现状","MVP计划","任务分解"] : ["Product concept","Market landscape","MVP plan","Task breakdown"]);
        await checkLayout();
        const productDownload = page.waitForEvent("download");
        await page.locator("#export-demo").click();
        const concept = readFileSync(await (await productDownload).path(), "utf8");
        for (const heading of path === "/" ? ["产品概念","市场现状","MVP计划","任务分解"] : ["Product concept","Market landscape","MVP plan","Task breakdown"]) assert.ok(concept.includes("## " + heading));
        await page.locator("#reset-demo").click();
        assert.equal(await page.locator("#note-content h3").count(), 0);
        await page.locator('a[href="#private"]').click();
        await switchLanguage(path === "/" ? "/en/" : "/");
        assert.ok(await page.locator("#private p").isVisible());
      }
    }
    // OAuth reviewers must be able to reach both documents without a session or scripts.
    const legal = await browser.newPage({ javaScriptEnabled: false });
    await serveSite(legal);
    for (const width of [320, 1440]) {
      await legal.setViewportSize({ width, height: 900 });
      for (const path of ["/", "/en/"]) {
        for (const slug of ["privacy/", "terms/"]) {
          const url = path + slug;
          await legal.goto(root + path);
          await legal.locator('footer a[href="' + url + '"]').click();
          await legal.waitForURL(root + url);
          assert.equal(await legal.locator("link[rel=canonical]").getAttribute("href"), root + url);
          assert.equal(await legal.locator("#language").getAttribute("href"), (path === "/" ? "/en/" : "/") + slug);
          assert.equal(await legal.locator('article a[href="mailto:hello@ardelva.com"]').count(), 1);
          assert.ok(await legal.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
            [...document.querySelectorAll("nav a")].every(link => document.getElementById(link.hash.slice(1)))));
          if (path === "/en/") assert.doesNotMatch(await legal.locator("main").textContent(), /\p{Script=Han}/u);
          if (slug === "privacy/") {
            const body = await legal.locator("article").innerText();
            for (const text of ["Limited Use", "gmail.readonly", "calendar"]) assert.ok(body.includes(text));
          }
          if (process.env.SITE_SHOTS && engine === "chromium")
            await legal.screenshot({ path: process.env.SITE_SHOTS + "/" + width + (path === "/" ? "zh-" : "en-") + slug.slice(0, -1) + ".png" });
        }
      }
    }
    await legal.close();
    await page.goto(root + "/?scenario=invalid&mode=bad&done=xx&minutes=1&inPlan=1#demo");
    assert.equal(await page.locator('[data-scenario="meeting"]').getAttribute("aria-pressed"), "true");
    assert.ok(await page.locator("#new-meeting").isVisible());
    assert.equal(await page.locator("#task-list input").count(), 0);
    // Pausing and switching does not generate an unrecorded meeting or overwrite typed points.
    await page.locator("#new-meeting").click();
    await page.locator("#record-button").click();
    await page.locator("#manual-points").fill("保留手输草稿");
    await page.locator("#record-button").click();
    assert.ok(await page.locator("#generate-minutes").isDisabled());
    await select("research");
    await select("meeting");
    assert.equal(await page.locator("#manual-points").inputValue(), "保留手输草稿");
    await page.locator("#record-button").click();
    await page.waitForFunction(() => document.querySelector('#record-button').getAttribute('aria-pressed') === 'false');
    await page.locator("#generate-minutes").click();
    await page.locator("#edit-points").click();
    await page.locator("#manual-points").fill("更新的手输约束");
    assert.ok(await page.locator("#add-to-plan").isDisabled());
    await page.locator("#generate-minutes").click();
    assert.match(await page.locator("#note-content").innerText(), /更新的手输约束/);
    await page.locator("#sharing summary").click();
    await switchLanguage("/en/");
    assert.ok(await page.locator("#sharing p").isVisible());
    assert.deepEqual(failures, []);
    console.log(engine, "中英文产品页、交互示例、语言切换及 4 种宽度通过");
  } finally {
    await browser.close();
  }
}
