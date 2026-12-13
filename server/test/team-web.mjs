import assert from "node:assert/strict";
import { firefox, webkit } from "playwright";
import { launchBrowser, startDevServer } from "./embed/host.mjs";
const dev = await startDevServer(18874);
let browser;
try {
  const { org } = await dev.api("POST", "/orgs", { name: "Studio" });
  for (const engine of (process.env.WEB_ENGINES ?? "chromium,firefox,webkit").split(",")) {
    browser = engine === "chromium" ? await launchBrowser() : await { firefox, webkit }[engine].launch();
    const p = await browser.newPage({ locale: "zh-CN", viewport: { width: 360, height: 780 } });
    p.setDefaultTimeout(15000);
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    const btn = (name, scope = p) => scope.getByRole("button", { name, exact: true });
    const click = (...args) => btn(...args).click();
    const dialog = p.getByRole("dialog");
    const fit = async () =>
      assert.ok(
        await p
          .locator(".team")
          .evaluate(
            (el) => el.scrollWidth <= el.clientWidth + 2 && el.getBoundingClientRect().right <= innerWidth + 1,
          ),
      );
    await p.goto(dev.base + "/spaces");
    await p.getByPlaceholder("访问令牌").fill(dev.token);
    await click("进入");
    await p.getByPlaceholder("空间名称").fill(engine);
    await click("创建空间");
    await btn("新建内容").waitFor();
    await fit();
    await click("新建内容");
    await dialog.getByLabel("标题").fill("秋季计划");
    await dialog.getByPlaceholder("正文").fill("初稿");
    await click("保存", dialog);
    await p.getByText("初稿", { exact: true }).waitFor();
    await click("编辑");
    await p.getByLabel("正文").fill("更新稿");
    await p.context().setOffline(true);
    await click("保存");
    await p.locator(".team [role=alert]").first().waitFor();
    await p.context().setOffline(false);
    await click(engine);
    await p.locator(".team-row").filter({ hasText: "秋季计划" }).click();
    assert.equal(await p.getByLabel("正文").inputValue(), "更新稿");
    await click("保存");
    await p.getByText("更新稿", { exact: true }).waitFor();
    await p.getByPlaceholder("写下评论或问题").fill("第一条评论");
    await click("发表评论");
    await p.getByText("第一条评论", { exact: true }).waitFor();
    await fit();
    await click(engine);
    await click("新建内容");
    await click("表格", dialog);
    await dialog.getByLabel("标题").fill("工作分工");
    await click("保存", dialog);
    await click("添加记录");
    await click("名称 1");
    const root = "/o/" + org.id + "/spaces";
    const room = (await dev.api("GET", root)).spaces.find((s) => s.name === engine);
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
    await click(engine);
    await click("新建内容");
    await click("表格", dialog);
    await dialog.getByLabel("标题").fill("新订单");
    await dialog.getByLabel("使用销售订单模板").check();
    await click("保存", dialog);
    await click("添加记录");
    for (const [name, value] of [
      ["合同金额", "1000000"],
      ["已回款", "600000"],
    ]) {
      await click(name + " 1");
      await dialog.getByLabel("单元格内容").fill(value);
      await click("保存", dialog);
      await dialog.waitFor({ state: "hidden" });
    }
    await btn("回款率 1").getByText("60.0%").waitFor();
    assert.equal(await btn("未回款 1").isDisabled(), true);
    await click("仪表盘");
    await p.getByRole("heading", { name: "1,000,000", exact: true }).waitFor();
    await click("看板");
    await p.locator(".team-lane").waitFor();
    await click("日历");
    await p.locator(".team-lanes.calendar").waitFor();
    await click(engine);
    await click("成员");
    await p.getByLabel("空间编号").waitFor();
    await click("全部空间");
    await p.getByPlaceholder("搜索所有可访问的空间").fill("更新稿");
    await click("搜索");
    await click(engine + " 秋季计划");
    await p.getByText("更新稿", { exact: true }).waitFor();
    if (engine === "chromium") {
      const personal=await dev.api("POST","/tables",{name:"库存",columns:[{name:"货品",type:"text"},{name:"数量",type:"number"},{name:"两箱",type:"formula",formula:"{数量}*2"}]});
      await dev.api("POST","/tables/"+personal.id+"/rows",{rows:[{"货品":"杯子","数量":6}]});
      await click(engine);
      await click("新建内容");
      await click("表格",dialog);
      await dialog.getByText("从个人表格复制",{exact:true}).click();
      await click("选择个人表格",dialog);
      await dialog.getByRole("checkbox",{name:/库存/}).check();
      await click("确认复制到空间",dialog);
      await btn("两箱 1").getByText("12").waitFor();
      await click(engine);
      await p.locator(".team-row").filter({hasText:"秋季计划"}).click();
      await dev.api("PUT", "/notes/file", { path: "internal.md", content: "会议讨论稿", baseRev: 0 });
      await click(engine);
      await click("新建内容");
      await click("会议纪要", dialog);
      await click("从个人笔记复制", dialog);
      await dialog.getByLabel("选择个人笔记").selectOption({ label: "internal.md" });
      await dialog.getByPlaceholder("文件夹路径（可选）").fill("项目");
      await click("保存", dialog);
      await p.getByText("会议讨论稿", { exact: true }).waitFor();
      await click("从纪要创建任务");
      await dialog.getByLabel("标题").fill("发出会议纪要");
      await click("保存", dialog);
      await click("标记完成");
      await btn("重新打开").waitFor();
    }
    assert.deepEqual(errors, []);
    console.log("✓", engine, "space, note, discussion, conflict and access controls");
    await browser.close();
  }
} finally {
  await browser?.close();
  dev.stop();
}
