import assert from "node:assert/strict";
import { startDevServer, launchBrowser } from "./embed/host.mjs";
const dev = await startDevServer(
  18976,
  "boss",
  { member: "member" },
  "ORG_SINGLE=on\nORG_CREATE=allowlist\nORG_CREATORS=tester\nPERSONAL_STORAGE=local\n",
);
const browser = await launchBrowser();
const page = await browser.newPage({ locale: "zh-CN" });
const leaks = [];
page.on("request", (req) => {
  if (/\/api\/(notes|tables)(?:\/|\?|$)/.test(req.url()) || req.postData()?.includes("private-only"))
    leaks.push(new URL(req.url()).pathname);
});
page.on("pageerror", (e) => console.log("Page error", e.message.slice(0, 140)));
const signIn = async (token) => {
  await page.goto(dev.base + "/settings#org");
  await page.getByPlaceholder("访问令牌").fill(token);
  await page.getByRole("button", { name: "进入", exact: true }).click();
  await page
    .getByText("用链接加入", { exact: false })
    .first()
    .waitFor({ timeout: 2000 })
    .catch(() => {});
  await page.evaluate(async () => {
    window.vault = (await import("/web/lib/api.ts")).auth;
  });
  await page.waitForFunction(() => window.vault.localLibrary);
};
try {
  const { org } = await dev.api("POST", "/orgs", { name: "示例机构" });
  const { spaces } = await dev.api("GET", "/o/" + org.id + "/spaces");
  const dest = "/o/" + org.id + "/spaces/" + spaces[0].id;

  const root = "/o/" + org.id + "/spaces";
  const templates = await dev.api("GET", root + "/templates");
  assert.equal(templates.length, 6);
  const weekly = templates.find((x) => x.title === "模板/工作周报");
  assert.ok(weekly);
  await signIn(dev.token);
  await page.goto(dev.base + "/notes");
  const side = page.locator(".sidebar");
  const button = (name) => page.getByRole("button", { name, exact: true }).first();
  await side.getByPlaceholder("按名字筛选").fill("周报");
  await side.locator(".library-matches").getByText("模板/工作周报.md").waitFor();
  await side.getByPlaceholder("按名字筛选").fill("");
  await side.getByText("全员空间", { exact: true }).click();
  await side.getByText("README.md", { exact: true }).waitFor();
  assert.equal(await side.locator(".ent-tree").getByText("模板", {exact:true}).count(),0);
  assert.equal(await side.locator(".kb-shortcuts").count(),2);
  await side.locator(".ent-nav .kb-shortcut").first().click();
  await page.locator(".room-tree").getByText("工作周报",{exact:true}).waitFor();
  await side.locator(".ent-nav .kb-shortcut").last().click();
  await page.getByRole("heading",{name:"企业技能"}).waitFor();
  await side.getByText("README.md", { exact: true }).click();
  await page.locator(".notes.has-note .cm-content[contenteditable=false]").waitFor();
  await page.goto(dev.base + "/notes");
  await page.locator(".notes .topbar").getByRole("button", { name: "新建页面", exact: true }).click();
  const dlg = page.getByRole("dialog");
  await dlg.getByRole("radio", { name: "会议", exact: true }).waitFor();
  await dlg.getByLabel("组织模板").selectOption({ label: "工作周报" });
  await dlg.getByPlaceholder("标题").fill("私有周报");
  await dlg.getByRole("button", { name: "新建", exact: true }).click();
  await page.locator(".notes.has-note .cm-content").filter({ hasText: "本周成果" }).waitFor();
  console.log("Personal defaults and authorized organization template OK");
  await page.goto(dev.base + "/spaces?org=" + org.id + "&space=" + spaces[0].id);
  await button("新建内容").click();
  await dlg.getByLabel("标题").fill("组织周会");
  await dlg.getByLabel("模板", { exact: true }).selectOption({ label: "会议" });
  await dlg.getByRole("button", { name: "应用模板" }).click();
  await dlg.locator(".cm-content").filter({ hasText: "组织周会" }).waitFor();
  await dlg.getByRole("button", { name: "保存", exact: true }).click();
  await page.locator(".notes.has-note .cm-content").filter({ hasText: "组织周会" }).waitFor();
  await dev.api("POST",dest+"/create",{kind:"note",title:"资料/培训/指南"});
  await dev.api("POST",dest+"/create",{kind:"table",title:"资料/预算",fields:["内容"]});
  await dev.api("POST",dest+"/create",{kind:"note",title:"资料库/保留"});
  await page.goto(dev.base + "/spaces?org=" + org.id + "&space=" + spaces[0].id);
  const tree=page.locator(".team .room-tree");
  await tree.getByText("资料",{exact:true}).click();
  await tree.getByText("培训",{exact:true}).click();
  await page.reload();
  await tree.getByText("指南.md",{exact:true}).waitFor();
  await side.getByText("指南.md",{exact:true}).waitFor();
  await tree.getByRole("button",{name:"删除文件夹「资料」",exact:true}).click();
  await dlg.getByText(/共 2 项，含 1 张表格/).waitFor();
  await dlg.getByRole("button",{name:"移入回收站"}).click();
  await tree.getByText("资料",{exact:true}).waitFor({state:"detached"});
  await tree.getByText("资料库",{exact:true}).waitFor();
  await button("回收站").click();
  await page.locator(".team-row").filter({hasText:"资料/预算"}).waitFor();
  await page.locator(".team-row").filter({hasText:"资料/培训/指南"}).waitFor();
  assert.deepEqual(leaks, []);
  console.log("Template applied to organization note, no device API traffic");
} catch (e) {
  console.error((await page.locator("body").innerText()).slice(-550));
  throw e;
} finally {
  await browser.close();
  dev.stop();
}
