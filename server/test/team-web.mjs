import assert from "node:assert/strict";
import { firefox, webkit } from "playwright";
import { launchBrowser, startDevServer } from "./embed/host.mjs";
const dev = await startDevServer(18874);
let browser;
try {
  const { org } = await dev.api("POST", "/orgs", { name: "云杉工作室" });
  for (const engine of (process.env.WEB_ENGINES ?? "chromium,firefox,webkit").split(",")) {
    const project = engine === "chromium" ? "华东销售" : engine;
    browser = engine === "chromium" ? await launchBrowser() : await { firefox, webkit }[engine].launch();
    const p = await browser.newPage({ locale: "zh-CN", viewport: { width: 360, height: 780 } });
    p.setDefaultTimeout(15000);
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    const btn = (name, scope = p) => scope.getByRole("button", { name, exact: true });
    const click = (...args) => btn(...args).click();
    const dialog = p.getByRole("dialog");
    const shot = async (name) => {
      if (engine === "chromium" && process.env.TEAM_SHOTS)
        await p.screenshot({ path: process.env.TEAM_SHOTS + "/" + name + ".png", animations: "disabled" });
    };
    const fit = async () =>
      assert.ok(
        await p
          .locator(".team,.notes.has-note,.dt-body").first()
          .evaluate(
            (el) => el.scrollWidth <= el.clientWidth + 2 && el.getBoundingClientRect().right <= innerWidth + 1,
          ),
      );
    await p.goto(dev.base + "/spaces");
    await p.getByPlaceholder("访问令牌").fill(dev.token);
    await click("进入");
    await p.locator(".team-scope").getByText("云杉工作室", {exact:true}).waitFor();
    await btn("新建空间").waitFor();
    await p.locator(".mtabs [aria-label=资料][aria-current=page]").waitFor();
    assert.equal(await p.locator(".mtabs [aria-label=团队]").count(),1);
    assert.equal(await p.locator(".mtabs [aria-current=page]").count(),1);
    await fit();
    await shot("mobile-spaces");
    await click("组织通讯录");
    await dialog.getByPlaceholder("搜索成员或部门").waitFor();
    await click("关闭", dialog);
    await click("新建空间");
    await dialog.getByPlaceholder("空间名称").fill(project);
    await click("创建空间", dialog);
    await btn("新建内容").waitFor();
    await fit();
    await click("新建内容");
    await dialog.getByLabel("标题").fill("秋季计划");
    await dialog.locator(".cm-content").fill("初稿");
    await click("保存", dialog);
    await p.getByText("初稿", { exact: true }).waitFor();
    await click("阅读");
    await click("编辑");
    await p.locator(".notes.has-note .cm-content[contenteditable=true]").fill("更新稿");
    await p.context().setOffline(true);
    await click("阅读");
    await p.locator(".notes [role=alert]").first().waitFor();
    // Block only the write while navigating. The online handler otherwise
    // successfully recovers the draft before the editor is reopened.
    const saveURL="**/spaces/*/save/*";
    await p.route(saveURL,route=>route.abort());
    await p.context().setOffline(false);
    await click(project);
    await p.locator(".team-row").filter({ hasText: "秋季计划" }).click();
    await p.locator(".notes.has-note .cm-content[contenteditable=true]").filter({hasText:"更新稿"}).waitFor();
    // The save response must be sufficient to open a review. Hold all
    // background detail reads until the review is pinned to that revision.
    const detailURL="**/spaces/*/detail/*";
    let release;
    const gate=new Promise(done=>{release=done});
    await p.route(detailURL,async route=>{await gate;await route.continue().catch(()=>{})});
    await p.unroute(saveURL);
    await click("阅读");
    await p.getByText("更新稿", { exact: true }).waitFor();
    await p.locator(".notes .cm-content[contenteditable=false]").waitFor();
    await click("协作记录");
    release();
    await p.unroute(detailURL);
    await dialog.getByPlaceholder("填写评审意见").fill("请加上预算");
    await click("建议修改", dialog);
    await dialog
      .locator("article[data-action=change]")
      .getByText("请加上预算", { exact: true })
      .waitFor()
      .catch(async (error) => {
        console.error(await dialog.innerText());
        throw error;
      });
    assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 2));

    await shot("mobile-review");
    await dialog.getByLabel("全部操作").selectOption("pending-change");
    await dialog.locator("article[data-action=change]").waitFor();
    assert.equal(await dialog.locator("article[data-action=version]").count(), 0);
    await click("标记已解决", dialog);
    await dialog.locator("article[data-action=change]").waitFor({state:"detached"});
    await dialog.getByLabel("全部操作").selectOption("");
    await dialog.locator("article[data-action=resolved]").waitFor();
    await click("查看变更", dialog);
    await dialog.getByText(/− 初稿/).waitFor();
    await click("关闭", dialog);
    await click("讨论");
    await p.getByPlaceholder("写下评论或问题").fill("第一条评论");
    await click("发表评论");
    const discussion = p.getByRole("complementary", { name: "讨论", exact: true });
    await discussion.locator(".team-message").getByText("第一条评论", { exact: true }).waitFor();
    await click("关闭", discussion);
    await discussion.waitFor({state:"hidden"});
    await fit();
    await click(project);
    await click("新建内容");
    await click("表格", dialog);
    await dialog.getByLabel("标题").fill("工作分工");
    await click("保存", dialog);
    await click("添加记录");
    if((await p.viewportSize()).width<=600)
      assert.ok(await p.locator(".team-table tbody tr td").first().evaluate(cell=>cell.offsetWidth<=52));
    await click("名称 1");
    const root = "/o/" + org.id + "/spaces";
    const room = (await dev.api("GET", root)).spaces.find((s) => s.name === project);
    const base = root + "/" + room.id;
    const table = (await dev.api("GET", base)).items.find((i) => i.kind === "table");
    const { sheet } = await dev.api("GET", base + "/item/" + table.id);
    await dev.api("POST", base + "/cell/" + table.id, {
      row: sheet.rows[0].id,
      field: sheet.fields[0].id,
      value: "来自另一台设备",
      version: 0,
    });
    await dialog.getByLabel("单元格内容").fill("我的草稿");
    await click("保存", dialog);
    await dialog.getByText("来自另一台设备").waitFor();
    assert.equal(await dialog.getByLabel("单元格内容").inputValue(), "我的草稿");
    await click("确认覆盖", dialog);
    await p.getByText("我的草稿", { exact: true }).first().waitFor();
    await fit();
    await p.setViewportSize({ width: 1366, height: 768 });
    await fit();
    await click(project);
    await click("新建内容");
    await click("表格", dialog);
    await dialog.getByLabel("标题").fill("新订单");
    await dialog.getByLabel("使用销售订单模板").check();
    await click("保存", dialog);
    await click("添加记录");
    for (const [name, value] of [
      ["订单号", "SO-1024"],
      ["合同金额", "1000000"],
      ["已回款", "600000"],
    ]) {
      await click(name + " 1");
      await dialog.getByLabel("单元格内容").fill(value);
      if(name==="合同金额") await dialog.getByLabel("单元格内容").press("Enter");
      else await click("保存", dialog);
      await dialog.waitFor({ state: "hidden" });
    }
    await btn("回款率 1").getByText("60.0%").waitFor();
    assert.equal(await btn("未回款 1").isDisabled(), true);
    await click("行记录");
    await click("同意", dialog);
    await dialog.locator("[data-action=agree]").waitFor();
    await click("关闭", dialog);
    await click("协作记录");
    await dialog.locator("[data-action=agree]").waitFor();
    await shot("desktop-review");
    await click("关闭", dialog);
    await click("卡片");
    await p.locator(".team-record").waitFor();
    // 卡片标题和看板一样用第一列，不是行归属
    const card = p.locator(".team-record").first();
    const first = (await card.locator("button > span").first().innerText()).trim();
    const title = (await card.locator(".team-card-title b").innerText()).trim();
    if (first === "—") assert.match(title, /^#\d+$/); else assert.equal(title, first);
    await p.setViewportSize({ width: 390, height: 844 });
    await fit();
    await shot("mobile-cards");
    assert.equal(await btn("批量粘贴").isVisible(), false);
    await click("表格工具");
    await btn("批量粘贴").waitFor();
    await fit();
    await click("表格工具");
    await p.setViewportSize({ width: 1366, height: 768 });
    await fit();
    await click("仪表盘");
    await p.getByRole("heading", { name: "1,000,000", exact: true }).waitFor();
    await click("看板");
    await p.locator(".team-lane").first().waitFor();
    const titles = await p
      .locator(".team-lane > strong")
      .evaluateAll((heads) => heads.map((head) => head.getBoundingClientRect().top));
    assert.ok(titles.length > 1 && Math.max(...titles) - Math.min(...titles) < 1, "各列标题顶端对齐");
    await click("日历");
    await p.locator(".team-lanes.calendar").waitFor();
    await click("表格");
    await click("批量粘贴");
    await dialog.getByPlaceholder("粘贴表格数据").fill("过量\n".repeat(501));
    assert.ok(await btn("批量新增",dialog).isDisabled());
    await dialog.getByPlaceholder("粘贴表格数据").fill("新增订单\t50000\t6000");
    await click("批量新增", dialog);
    await btn("订单号 2").getByText("新增订单").waitFor();
    const deepLink = new URL(p.url());
    for (const key of ["org", "space", "item"]) assert.ok(deepLink.searchParams.get(key), key);
    await p.reload();
    await btn("订单号 2").getByText("新增订单").waitFor();
    if (engine === "chromium") {
      await click("看板");
      const card = p.locator(".team-lane-row").filter({ hasText: "新增订单" });
      const lane = p.locator(".team-lane").filter({ hasText: "进行中" });
      await card.dragTo(lane);
      await lane.getByText("新增订单").waitFor();
      await shot("board");
      await click("表格");
      await btn("状态 2").getByText("进行中").waitFor();
      await click("撤销修改");
      await click("撤销修改", dialog);
      await btn("状态 2").getByText("进行中").waitFor({ state: "hidden" });
      await click("批量粘贴");
      await dialog
        .getByPlaceholder("粘贴表格数据")
        .fill(Array.from({ length: 55 }, (_, i) => "单据" + i + "\t" + i).join("\n"));
      await click("批量新增", dialog);
      await btn("下一页").waitFor();
      assert.ok((await p.locator(".team-table tbody tr").count()) < 50);
      await p.locator(".team-table").evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await btn("订单号 50").waitFor();
      await click("下一页");
      await btn("订单号 57").getByText("单据54").waitFor();
    }
    await fit();
    await click(project);
    await click("成员");
    await p.getByLabel("空间编号").waitFor();
    await click("归档空间");
    await dialog.getByText(/普通成员将无法打开空间.*内容会保留.*恢复/).waitFor();
    await click("取消", dialog);
    await click("全部空间");
    await p.getByPlaceholder("搜索所有可访问的空间").fill("更新稿");
    await click("搜索");
    await click(project + " 秋季计划");
    await p.getByText("更新稿", { exact: true }).waitFor();
    if (engine === "chromium") {
      const personal = await dev.api("POST", "/tables", {
        name: "库存",
        columns: [
          { name: "货品", type: "text" },
          { name: "数量", type: "number" },
          { name: "两箱", type: "formula", formula: "{数量}*2" },
        ],
      });
      await dev.api("POST", "/tables/" + personal.id + "/rows", { rows: [{ 货品: "杯子", 数量: 6 }] });
      await click(project);
      await click("新建内容");
      await click("表格", dialog);
      await dialog.getByText("从个人表格复制", { exact: true }).click();
      await click("选择个人表格", dialog);
      await dialog.getByRole("checkbox", { name: /库存/ }).check();
      await click("确认复制到空间", dialog);
      await btn("两箱 1").getByText("12").waitFor();
      await click(project);
      await p.locator(".team-row").filter({ hasText: "秋季计划" }).click();
      await dev.api("PUT", "/notes/file", { path: "internal.md", content: "会议讨论稿", baseRev: 0 });
      await click(project);
      await click("新建内容");
      await dialog.getByLabel("文档用途").selectOption("meeting");
      await click("从个人笔记复制", dialog);
      await dialog.getByLabel("搜索个人笔记").fill("internal");
      await dialog.locator(".pick-list button").filter({ hasText: "internal.md" }).first().click();
      await dialog.getByPlaceholder("文件夹路径（可选）").fill("项目");
      await click("保存", dialog);
      await p.getByText("会议讨论稿", { exact: true }).waitFor();
      await click("更多",p.locator(".notes .topbar"));
      await click("从纪要创建任务");
      await dialog.getByLabel("标题").fill("发出会议纪要");
      const taskEditor = dialog.locator(".cm-content");
      await taskEditor.fill("- [ ] 发出会议纪要 ");
      await taskEditor.press("End");
      await p.keyboard.insertText("@tes");
      await dialog.locator(".cm-tooltip-autocomplete").getByText("@tester", {exact:true}).click();
      await p.keyboard.insertText(" 📅 2027-02-03");
      await click("保存", dialog);
      const checkbox = p.locator(".notes input.cm-task").first();
      const savedTask = p.waitForResponse(r => r.url().includes("/save/") && r.request().method() === "POST" && r.ok());
      await checkbox.click();
      await savedTask;
      await p.reload();
      await p.waitForFunction(() => document.querySelector(".notes input.cm-task")?.checked);
      assert.equal(await btn("更新任务").count(), 0);
      assert.equal(await btn("标记完成").count(), 0);
    }
    assert.deepEqual(errors, []);
    console.log("✓", engine, "space, note, discussion, conflict and access controls");
    await browser.close();
  }
} finally {
  await browser?.close();
  dev.stop();
}
