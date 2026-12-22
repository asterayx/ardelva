// Browser coverage for the same configuration editors bundled in the App.
import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const dev = await startDevServer(18791, undefined, {}, "", { defaultSearch: true });
let browser;
try {
  browser = await launchBrowser();
  const page = await browser.newPage({ locale:"zh-CN", viewport:{width:390,height:844} });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const open = section => page.goto(dev.base + "/settings?embed=1#" + section);
  const button = name => page.getByRole("button",{name,exact:true});
  await open("providers");
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await button("进入").click();
  await button("添加").click();
  await page.getByText("Mistral 5 Nano",{exact:true}).waitFor();
  await page.getByText("Mistral 5 Flash",{exact:true}).click();
  const dialog = page.getByRole("dialog");
  await dialog.locator('input[type="password"]').fill("test-only-credential");
  await page.route("**/api/config/ops", route => route.fulfill({status:409,json:{error:"配置已更新"}}), {times:1});
  const reloaded = page.waitForResponse(r => r.url().endsWith("/api/config") && r.request().method()==="GET");
  await button("保存").click();
  await reloaded;
  await button("添加").click();
  await page.getByText("Mistral 5 Nano",{exact:true}).waitFor();
  await page.getByText("Mistral 5 Flash",{exact:true}).click();
  await dialog.locator('input[type="password"]').fill("test-only-credential");
  await button("保存").click();
  await dialog.waitFor({state:"hidden"});
  const state = await dev.api("GET","/config");
  const [flash,nano] = state.config.providers;
  assert.equal(nano,undefined);
  assert.ok(!state.config.settings.memoryProviderID);
  assert.equal(state.config.selectedProviderID,flash.id);
  assert.ok(state.secretKeys.includes("provider."+flash.id));
  assert.ok(!JSON.stringify(state).includes("test-only-credential"));
  assert.equal(await page.getByText("外部服务",{exact:true}).count(),0);
  await page.reload();
  await page.locator(".row-title",{hasText:"Mistral 5 Flash"}).waitFor();
  assert.equal(await page.getByLabel("整理记忆用的模型").inputValue(),"");
  await page.locator(".row",{hasText:"Mistral 5 Flash"}).getByText("已填 Key").waitFor();
  for(const [id,name] of Object.entries({speech:"语音识别",search:"网页搜索",extract:"网页提取",maps:"地图与位置",embedding:"向量化",rerank:"重排",tts:"朗读"})) {
    await open("services/"+id);
    await page.locator(".tabs button.on",{hasText:name}).waitFor();
    assert.equal(await page.locator(".tabs button.on").innerText(),name);
    assert.equal(await page.getByText("模型服务商",{exact:true}).count(),0);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+1));
    assert.equal(await button("+ Mistral").count(),0);
    if (id==="embedding") {
      await button("+ Voyage AI").click();
      await dialog.getByText(/历史记忆/).waitFor();
      await dialog.locator('input[type="password"]').fill("test-voyage-credential");
      await dialog.locator(".switch").last().click();
      await button("保存").click();
      await dialog.waitFor({state:"hidden"});
      const result = await dev.api("GET","/config");
      const embed = result.config.services.find(s=>s.model==="voyage-4-large");
      const rerank = result.config.services.find(s=>s.model==="rerank-3-lite");
      assert.equal(rerank.credentialOwner,embed.id);
      await page.locator(".row",{hasText:"Voyage 4 Large"}).getByTitle("编辑").click();
      await dialog.getByLabel("名称").fill("My Voyage");
      assert.ok(await button("保存").isEnabled());
      await button("保存").click();
      await dialog.waitFor({state:"hidden"});
      assert.equal(result.config.activeServiceIDs.embedding,embed.id);
      assert.ok(!JSON.stringify(result).includes("test-voyage-credential"));
    }
    if (id==="rerank") {
      const linked = page.locator(".row",{hasText:"rerank-3-lite"});
      await linked.getByText("使用共享密钥").waitFor();
      await linked.getByTitle("编辑").click();
      await dialog.getByPlaceholder("使用共享密钥").waitFor();
      assert.equal(await dialog.getByText("清除",{exact:true}).count(),0);
      await button("取消").click();
    }
    if (id==="tts" || id==="speech") await button("+ ElevenLabs").waitFor();
  }
  await open("mcp");
  const parallel = page.locator(".row",{hasText:"search.parallel.ai/mcp"});
  await parallel.getByTitle("填写 Key").click();
  await dialog.locator('input[type="password"]').fill("test-mcp-key");
  await button("保存").click();
  await parallel.getByText("已填 Key").waitFor();
  assert.doesNotMatch(await parallel.innerText(), /提高额度/);
  await page.reload();
  await parallel.getByTitle("编辑").click();
  assert.equal(await dialog.getByPlaceholder("已保存，留空则不修改").inputValue(),"");
  assert.doesNotMatch(await dialog.innerText(), /提高额度|test-mcp-key/);
  await button("清除").click();
  await button("撤销").click();
  await button("保存").click();
  await dialog.waitFor({state:"hidden"});
  await parallel.getByTitle("编辑").click();
  await button("清除").click();
  await button("保存").click();
  await parallel.getByText("可选填 Key 提高额度").waitFor();
  assert.deepEqual(errors,[]);
  console.log("App settings deep links, consent, shared credentials and refresh OK");
} finally {
  await browser?.close();
  dev.stop();
}
