// 品牌规范页的三条建页路径都给出同一份标准模板（颜色、字体表格），设置里的「从品牌规范页导入」读得出来（#172）。
// 个人库：添加「品牌」技能时建；页面不在时点 [[品牌规范]] 链接建。企业库：全员空间里建。
import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const dev = await startDevServer(19126, "boss", {}, "ORG_SINGLE=on\nORG_CREATE=allowlist\nORG_CREATORS=tester\n");
const { api } = dev;
let browser;
const standard = (text, what) => {
  assert.match(text, /^> 这是模板/, what);
  assert.match(text, /\| accent1 \| 主色 \| 1E3A5F \|/, what);
  assert.match(text, /\| 标题 \| Georgia \| 微软雅黑 \|/, what);
};
const personal = async () => {
  const { changes } = await api("GET", "/notes?since=0");
  const n = changes.find((x) => x.path === "品牌规范.md" && !x.deleted);
  return n ? { id: n.id, content: (await api("GET", "/notes/file?id=" + n.id)).content } : null;
};
try {
  // 1. 添加「品牌」技能
  if (!(await personal())) await api("POST", "/skills/builtin", { id: "brand" });
  let page = await personal();
  assert.ok(page, "添加技能后应该有品牌规范页");
  standard(page.content, "添加技能建的页面");
  assert.match(page.content, /从品牌规范页导入/);
  // 设置里导入（手机走这个接口，网页用同一套规则）：读得出颜色和字体，并提醒还是模板
  const imported = await api("GET", "/brand/import");
  assert.equal(imported.colors.primary, "1E3A5F");
  assert.equal(imported.fonts.heading.latin, "Georgia");
  assert.equal(imported.template, true);

  // 2. 删掉页面后点链接：建回来的也是标准模板
  await api("DELETE", "/notes/file?id=" + page.id);
  assert.equal(await personal(), null);
  browser = await launchBrowser();
  const web = await browser.newPage({ locale: "zh-CN" });
  await web.goto(dev.base + "/notes");
  await web.getByPlaceholder("访问令牌").fill(dev.token);
  await web.getByRole("button", { name: "进入", exact: true }).click();
  await web.locator(".sidebar").waitFor();
  await web.evaluate(async () => {
    const { openNoteLink } = await import("/web/ui/notes/openNoteLink.ts");
    await openNoteLink("品牌规范", { confirm: async () => true });
  });
  for (let i = 0; i < 50 && !(page = await personal()); i++) await new Promise((r) => setTimeout(r, 200));
  assert.ok(page, "点链接后应该建出品牌规范页");
  standard(page.content, "点链接建的页面");

  // 3. 企业库：全员空间里的品牌规范
  const { org } = await api("POST", "/orgs", { name: "北辰" });
  await api("POST", `/o/${org.id}/initialize`, { groups: ["研发"], services: [], docs: [], about: "团队" });
  let { pages: [company] } = await api("GET", "/skills/company-brand?org=" + org.id);
  if (!company.id) ({ pages: [company] } = await api("POST", "/skills/company-brand?org=" + org.id));
  const detail = await api("GET", `/o/${org.id}/spaces/${company.space}/detail/${company.id}`);
  const text = detail.text ?? detail.item?.text ?? JSON.stringify(detail);
  standard(text, "企业库的页面");
  assert.match(text, /从企业库品牌规范导入/);
  console.log("[brand-starter] passed");
} finally {
  await browser?.close();
  await dev.stop();
}
