// App 里整屏用网页的页面（记忆、定时任务、运行统计、技能，web/embed/screen.tsx）的端到端测试：不需要 Mac 和模拟器。
// 网页是构建产物（Ardelva/Resources/WebEmbed/screen.html），后面接一台真的本机服务器（vite + workerd）；
// 测试顶替 App：把网页的 /api/… 请求带上令牌转给服务器（App 里是 CloudBridge.forward）、把服务器的变化告诉网页、收网页要 App 做的事。
// 用法：npm run embed:build && node test/screens-e2e.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { forwardApi, launchBrowser, localApp, openEmbed, startDevServer, startEmbedServer } from "./embed/host.mjs";

const log = (...a) => console.log("[screens]", ...a);
const dev = await startDevServer(18797);
const server = await startEmbedServer();
const browser = await launchBrowser();
let failed = 0;

async function waitFor(cond, what, timeout = 15_000) {
  const end = Date.now() + timeout;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(what);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function test(name, fn) {
  try { await fn(); log("✓", name); }
  catch (e) { failed++; console.error("[screens] ✗", name, "\n", e); }
}

async function open(path, opts = {}) {
  const e = await openEmbed(browser, server.origin, "screen", { api: forwardApi(dev.base, dev.token), ...opts });
  await e.call("look", { theme: "light", reading: "serif", fontSize: 17 });
  await e.call("go", path);
  return e;
}

try {
  await test("内置模型与外部服务设置直接打开对应分类", async () => {
    const e = await open("/settings/providers");
    await e.page.getByText("模型服务商", {exact:true}).waitFor();
    for (const [category,label] of [["embedding","向量化"],["speech","语音识别"],["tts","朗读"]]) {
      await e.call("go","/settings/services/"+category);
      await e.page.locator(".tabs button.on",{hasText:label}).waitFor();
    }
    assert.deepEqual(e.errors,[]);
    await e.close();
  });
  await test("分享面板：同步笔记、预览、复制到 App、管理和撤销", async () => {
    const { note } = await dev.api("PUT", "/notes/file", { path: "旅行.md", content: "出发时间", baseRev: 0 });
    const e = await open("/links?kind=note&source=" + note.id, { viewport: { width: 375, height: 760 } });
    const click = name => e.page.getByRole("button", { name, exact: true }).click();
    await click("预览分享内容");
    await e.page.getByRole("article").getByText("出发时间").waitFor();
    await click("创建链接");
    const url = await e.page.getByLabel("分享地址").inputValue();
    const from = e.messages.length;
    await click("系统分享");
    assert.equal((await e.wait("shareURL", () => true, { from })).url, url);
    await e.page.locator(".link-output").getByRole("button",{name:"复制链接"}).click();
    assert.equal((await e.wait("copy", () => true, { from })).text, url);
    await e.call("go", "/links");
    await click("撤销链接");
    await click("确认撤销");
    await e.page.getByText("还没有分享链接").waitFor();
    await e.close();
  });

  await test("宽屏对话分享：固定快照为默认，可手动发布，不能自动跟随", async () => {
    const chat = await dev.api("POST", "/conversations", { title: "出发前" });
    await dev.api("POST", "/conversations/" + chat.id + "/send", { message: { text: "用哪条路线？" } });
    const e = await open("/links?kind=chat&source=" + chat.id, { viewport: { width: 1140, height: 760 } });
    await e.page.locator('.link-modes [aria-pressed="true"]', { hasText: "固定快照" }).waitFor();
    assert.equal(await e.page.locator(".link-modes button").count(), 2);
    await e.page.getByText("可更新快照", { exact: true }).click();
    await e.page.getByText("预览分享内容").click();
    await e.page.getByRole("article").getByText("用哪条路线？").waitFor();
    await e.page.getByText("创建链接").click();
    await e.page.getByText("更新快照").waitFor();
    await e.close();
  });

  await test("定时任务：新建、停用、服务器上的变化、点标题打开对话", async () => {
    const e = await open("/tasks");
    await e.page.getByText("还没有定时任务").waitFor();
    // 网页自己的顶栏和大标题不显示（标题在原生导航栏上）
    assert.equal(await e.page.locator(".topbar").isVisible(), false);
    assert.equal(await e.page.locator(".page-title").isVisible(), false);

    await e.page.getByRole("button", { name: "新建" }).click();
    await e.page.getByPlaceholder("早间新闻").fill("喝水");
    await e.page.getByPlaceholder("汇总今天的科技新闻，三条以内").fill("提醒我喝水");
    await e.page.getByRole("button", { name: "保存" }).click();
    await e.page.locator(".row-title", { hasText: "喝水" }).waitFor();
    let tasks = await dev.api("GET", "/tasks");
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].title, "喝水");
    assert.equal(tasks[0].enabled, true);

    await e.page.locator(".row label.switch").first().click();
    await waitFor(async () => (await dev.api("GET", "/tasks"))[0].enabled === false, "停用没有保存到服务器");

    // 别的设备加了一个任务：App 收到 tasks_changed 后告诉网页
    await dev.api("POST", "/tasks", { title: "周报", prompt: "写周报", notify: false, enabled: true, schedule: { type: "daily", time: "18:00", weekdays: [5] } });
    await e.call("changed", "tasks");
    await e.page.locator(".row-title", { hasText: "周报" }).waitFor();

    tasks = await dev.api("GET", "/tasks");
    const from = e.messages.length;
    await e.page.locator(".row-title a", { hasText: "喝水" }).click();
    const nav = await e.wait("nav", () => true, { from });
    assert.equal(nav.href, `/c/${tasks.find((t) => t.title === "喝水").convId}`);
    assert.deepEqual(e.errors, []);
    await e.close();
  });

  await test("记忆：添加、服务器上的变化", async () => {
    const e = await open("/memory");
    await e.page.getByText("还没有记忆").waitFor();
    await e.page.getByRole("button", { name: "添加", exact: true }).first().click();
    await e.page.locator(".modal textarea, [role=dialog] textarea").fill("住在上海浦东");
    await e.page.getByRole("button", { name: "保存" }).click();
    await e.page.locator(".row", { hasText: "住在上海浦东" }).waitFor();
    const state = await dev.api("GET", "/memory");
    assert.equal(state.memories.length, 1);
    assert.equal(state.memories[0].content, "住在上海浦东");

    await dev.api("DELETE", `/memory/${state.memories[0].id}`);
    await e.call("changed", "memory");
    await e.page.getByText("还没有记忆").waitFor();
    assert.deepEqual(e.errors, []);
    await e.close();
  });

  await test("记忆：内容比屏幕长时整页能往下滑（由 App 的 WKWebView 滚动）", async () => {
    // 每条内容都不一样（几乎相同的记忆服务器会当成重复，不保存）
    const facts = ["住在上海浦东", "喜欢喝美式咖啡不加糖", "每周三下午打羽毛球", "女儿在读小学三年级", "正在学习 Rust 语言", "开一辆白色的电动车", "对花生过敏",
      "养了一只橘猫叫团子", "周末常去爬山", "在做数据中心网络相关的工作", "写周报用 Markdown", "最喜欢的作家是村上春树", "早上六点半起床", "用 iPhone 和 Mac 办公",
      "每年春节回湖南老家", "不吃香菜", "在学弹吉他", "习惯用番茄钟工作", "收藏黑胶唱片", "计划明年去冰岛旅行", "大学读的是电子工程", "会说一点日语",
      "喜欢看科幻电影", "每天走一万步", "订阅了三份科技周刊"];
    for (const [i, f] of facts.entries()) await dev.api("POST", "/memory", { content: `${f}。这一条写得长一点，好把页面撑得比手机屏幕还高（第 ${i} 条）。` });
    const e = await open("/memory");
    await e.page.getByText("订阅了三份科技周刊").first().waitFor();
    assert.ok(await e.page.evaluate(() => document.documentElement.scrollHeight > innerHeight * 2), "页面应该比屏幕高");
    await e.page.mouse.move(200, 500);
    await e.page.mouse.wheel(0, 1500);
    await waitFor(() => e.page.evaluate(() => scrollY > 1000), "整页滑不动");
    for (const m of (await dev.api("GET", "/memory")).memories) await dev.api("DELETE", `/memory/${m.id}`);
    assert.deepEqual(e.errors, []);
    await e.close();
  });

  await test("翻译：粘贴（App 的剪贴板）、译文由 App 流式转发、复制、清空；听写用 App 的录音", async () => {
    const forward = forwardApi(dev.base, dev.token);
    const asked = [];
    const nextChunk = Promise.withResolvers();
    const api = async (method, path, body, base64, type, m) => {
      if (method === "POST" && path === "/translate") {
        asked.push({ body, stream: m.stream });
        // 测试确认界面显示首段后才发下一段，避免在较慢的机器上漏掉中间状态。
        async function* chunks() {
          yield JSON.stringify({ delta: "Hello" }) + "\n";
          await nextChunk.promise;
          yield JSON.stringify({ delta: " world" }) + "\n";
          yield JSON.stringify({ done: true, text: "Hello world" }) + "\n";
        }
        return { status: 200, chunks: chunks() };
      }
      if (method === "POST" && path === "/speech/transcribe") return { body: { text: "听写的话" } };
      if (method === "POST" && path === "/speech/tidy") return { body: { text: `整理：${body.text}` } };
      return forward(method, path, body, base64, type);
    };
    const e = await open("/translate", { api, clipboard: "剪贴板里的字" });
    const editor = e.page.locator(".tr-editor .cm-content");
    await editor.waitFor();
    assert.equal(await e.page.getByRole("button", { name: "下载" }).count(), 0, "App 里没有下载");
    await editor.click();
    await e.page.keyboard.type("你好");
    await e.page.getByRole("button", { name: "粘贴" }).click();
    await waitFor(async () => (await editor.innerText()) === "你好\n剪贴板里的字", "粘贴的不是 App 剪贴板里的字");

    // 翻译：请 App 流式转发，先出来一半
    await e.page.getByRole("button", { name: "翻译", exact: true }).click();
    try {
      await e.page.locator(".tr-output", { hasText: "Hello" }).waitFor();
      assert.doesNotMatch(await e.page.locator(".tr-output").innerText(), /world/, "应该边收边显示");
    } finally { nextChunk.resolve(); }
    await e.page.locator(".tr-output", { hasText: "Hello world" }).waitFor();
    assert.equal(asked.length, 1);
    assert.equal(asked[0].stream, true);
    assert.equal(asked[0].body.text, "你好\n剪贴板里的字");

    const from = e.messages.length;
    await e.page.getByRole("button", { name: "复制" }).click();
    assert.equal((await e.wait("copy", () => true, { from })).text, "Hello world");
    await e.page.getByRole("button", { name: "清空译文" }).click();
    await e.page.getByText("译文会显示在这里").waitFor();

    // 听写：App 开麦克风；实时识别连不上，停止时整段识别、整理，接在原文后面
    const micAt = e.messages.length;
    await e.page.getByRole("button", { name: "听写" }).click();
    await e.wait("mic", (m) => m.on === true, { from: micAt });
    await e.call("micStarted");
    const sock = await e.wait("speechOpen", () => true, { from: micAt });
    await e.call("speechSocket", sock.id, "close");
    for (let k = 0; k < 15; k++) {
      const pcm = new Int16Array(1600);
      for (let j = 0; j < pcm.length; j++) pcm[j] = Math.round(10000 * Math.sin(2 * Math.PI * 440 * (k * 1600 + j) / 16000));
      await e.call("pcm", Buffer.from(pcm.buffer).toString("base64"));
      await new Promise((r) => setTimeout(r, 100));
    }
    const stopAt = e.messages.length;
    await e.page.getByRole("button", { name: "结束听写" }).click();
    await e.wait("mic", (m) => m.on === false, { from: stopAt });
    await waitFor(async () => (await editor.innerText()) === "你好\n剪贴板里的字\n整理：听写的话", "听写没有整理后接在原文后面");
    assert.deepEqual(e.errors, []);
    await e.close();
  });

  await test("运行统计：宽屏和窄屏都能显示", async () => {
    for (const viewport of [{ width: 390, height: 844 }, { width: 1100, height: 800 }]) {
      const e = await open("/stats", { viewport });
      await e.wait("api", (m) => m.path.startsWith("/runs"));
      await e.page.getByRole("button", { name: "30 天" }).click();
      await e.wait("api", (m) => m.path === "/stats?days=30");
      assert.equal(await e.page.locator(".error-text").count(), 0);
      assert.deepEqual(e.errors, []);
      await e.close();
    }
  });

  await test("技能：添加内置技能，打开 SKILL.md 交给 App", async () => {
    const e = await open("/skills");
    await e.page.getByText("还没有技能。").waitFor();
    await e.page.getByRole("button", { name: "添加" }).first().click();
    await waitFor(async () => (await dev.api("GET", "/skills")).skills.length === 1, "技能没有加到服务器");
    const skill = (await dev.api("GET", "/skills")).skills[0];
    const from = e.messages.length;
    await e.page.getByTitle("打开 SKILL.md").first().click();
    const nav = await e.wait("nav", () => true, { from });
    assert.equal(nav.href, `/notes/${skill.id}`);
    assert.deepEqual(e.errors, []);
    await e.close();
  });

  await test("品牌设置：上传 Logo（二进制来回都经过 App）、保存", async () => {
    const e = await open("/settings/brand");
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
    await e.page.locator(".brand-logo-slot input[type=file]").first().setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: png });
    const upload = await e.wait("api", (m) => m.method === "POST" && m.path.startsWith("/brand/logo"));
    assert.equal(upload.contentType, "image/png");
    // 上传后的预览：网页向 App 要图片原文件，拿到的字节和上传的一样
    const img = e.page.locator(".brand-logo-slot img").first();
    await img.waitFor();
    const bytes = await img.evaluate(async (el) => Array.from(new Uint8Array(await (await fetch(el.src)).arrayBuffer())));
    assert.deepEqual(Buffer.from(bytes), png);
    await e.page.getByRole("button", { name: "保存品牌设置" }).click();
    await waitFor(async () => !!(await dev.api("GET", "/config")).config.settings.brand?.logo?.light, "品牌设置没有保存到服务器");
    assert.deepEqual(e.errors, []);
    await e.close();
  });

  await test("原生时间轴打开内置实例，离线改标题并返回原生页面",async()=>{
    const app=await localApp({});
    const start=Date.now()-Date.now()%60000;
    const r=await app.api("POST","/notes/_events",{title:"原生实例",start,end:start+3600000,tzid:"Asia/Shanghai",requestId:crypto.randomUUID()});
    const e=await open("/plan/occurrence?start="+start+"&id="+encodeURIComponent(r.body.event.id),{api:app.api});
    try{
      await e.page.getByRole("button",{name:"编辑",exact:true}).first().click({timeout:5000});
      await e.page.getByLabel("标题",{exact:true}).fill("修改后的实例");
      await e.page.getByRole("button",{name:"保存",exact:true}).click();
      await e.wait("nav",m=>m.href==="/plan/done");
      assert.equal(app.files.size,1);
      assert.ok([...app.files.values()][0].content.includes("修改后的实例"));
      assert.deepEqual(e.errors,[]);
    }finally{await e.close()}
  });

  await test("内置日历在设备笔记库离线创建日程",async()=>{
    const app=await localApp({});
    const e=await open("/plan/calendar",{api:app.api,viewport:{width:390,height:840}});
    try{
      await e.page.getByRole("button",{name:"新建",exact:true}).click({timeout:8000});
      await e.page.getByLabel("标题",{exact:true}).fill("离线评审",{timeout:5000});
      await e.page.getByRole("button",{name:"保存",exact:true}).click();
      await waitFor(()=>[...app.files.values()].some(x=>x.content.includes("title: 离线评审")),"没有写入日程");
      assert.equal(app.files.size,1);
      assert.deepEqual(e.errors,[]);
    }finally{await e.close()}
  });

  // #179：App 用 EventKit 读系统日历，经 /notes/_system-events 交给内置网页；网页只读显示，与内置日程同一时间轴，不写系统日历
  await test("内置日历：系统日历事件只读叠加，内置日程可改，不向系统日历写入", async () => {
    const app = await localApp({});
    const day = new Date(); day.setHours(0, 0, 0, 0);
    const at = (h) => day.getTime() + h * 3600000;
    const system = [{ id: "ek:A:1", calendar: "eventkit", title: "系统日历会议", location: "", description: "", start: at(9), end: at(10), allDay: false,
      status: "CONFIRMED", transparent: false, isOrganizer: false, attendees: [], selfStatus: null, recurring: false, agent: false, nativeId: "A" }];
    const sent = [];
    const api = async (method, path, body) => {
      sent.push(`${method} ${path.split("?")[0]}`);
      if (method === "GET" && path.startsWith("/notes/_system-events?")) return { status: 200, body: system };
      return app.api(method, path, body);
    };
    await app.api("POST", "/notes/_events", { title: "内置评审", start: at(14), end: at(15), tzid: Intl.DateTimeFormat().resolvedOptions().timeZone, requestId: crypto.randomUUID() });
    const e = await open("/plan/calendar", { api, viewport: { width: 1180, height: 820 } });
    try {
      await e.page.getByText("系统日历会议").first().waitFor({ timeout: 8000 });
      await e.page.getByText("内置评审").first().waitFor();
      await e.page.getByText("系统日历会议").first().click();
      await e.page.getByText("这个日历是只读的。").waitFor();
      assert.equal(await e.page.getByRole("button", { name: "删除" }).count(), 0, "系统日历事件不能在网页里删");
      assert.ok(!sent.some((s) => /^(POST|PATCH|DELETE) \/notes\/_system-events/.test(s)), "网页不能写系统日历");
      assert.deepEqual(e.errors, []);
    } finally { await e.close(); }
  });

  await test("待办（离线）：勾选写回笔记，原生批量添加后刷新列表，不联网", async () => {
    const fx = JSON.parse(readFileSync(new URL("./fixtures/local-vault.json", import.meta.url), "utf8"));
    const app = await localApp(fx.files, { now: fx.now, settings: fx.settings });
    const e = await openEmbed(browser, server.origin, "screen", { api: app.api });
    await e.call("look", { theme: "light", reading: "serif", fontSize: 17 });
    await e.call("go", "/plan/todo");
    await e.page.getByText("定稿首页").waitFor();
    await e.page.getByText("交报告").waitFor();
    // 已过期、今天分组在；模板里的待办不出现
    await e.page.getByText("已过期").waitFor();
    assert.equal(await e.page.getByText("模板里的待办不算").count(), 0);

    // 勾掉一条：写回那篇笔记
    await e.page.locator(".todo-row", { hasText: "定稿首页" }).locator("input.cm-task").click();
    await waitFor(() => /- \[x\] 定稿首页 📅 2026-12-08 ⏫ ✅ 2026-12-10/.test(app.read("项目/官网改版.md")), "勾选没有写回笔记：\n" + app.read("项目/官网改版.md"));

    // 快速添加由原生计划页统一提供，嵌入列表不能再显示第二个输入框。
    assert.equal(await e.page.locator(".todo-add-input").count(), 0);

    // 模拟原生 addPlannedTasks 写入和 localNotesChanged 通知。
    const added = await app.api("POST", "/notes/tasks/add", { items: [
      {text: "给李四回电话", due: "2026-12-11"}, {text: "整理会议材料", due: "2026-12-10"},
    ] });
    assert.equal(added.status, 200);
    assert.ok(app.read("日记/2026-12-10.md").includes("- [ ] 给李四回电话 📅 2026-12-11"));
    await e.call("changed", "notes");
    for (const title of ["给李四回电话", "整理会议材料"]) {
      await e.page.locator(".todo-row", {hasText: title}).waitFor();
    }

    // 别处改了笔记（同步下来、在「文件」里改）：App 告诉网页，列表跟着变
    app.write("读书/思考快与慢.md", "# 思考快与慢\n\n- [ ] 读完第三章 📅 2026-12-10\n");
    await e.call("changed", "notes");
    await e.page.getByText("读完第三章").waitFor();

    // 点一条待办：交给 App 打开那篇笔记，带上行号
    const from = e.messages.length;
    await e.page.locator(".todo-row", { hasText: "读完第三章" }).locator(".todo-text").click();
    const nav = await e.wait("nav", () => true, { from });
    assert.equal(decodeURIComponent(nav.href), "/notes/读书/思考快与慢.md");
    assert.equal(nav.line, 2);

    app.write("邮件/询价.md", "# 询价");
    app.write("邮件/邮件待办.md", "- [ ] 回复询价 [[邮件/询价|详情]] 📅 2026-12-10");
    await e.call("changed", "notes");
    await e.call("go", "/plan/mail");
    const mail = e.page.locator(".mail-task", {hasText:"回复询价"});
    await mail.waitFor();
    assert.equal(await e.page.getByText("读完第三章").count(),0);
    const start = e.messages.length;
    await mail.locator(".todo-text").click();
    const detail = await e.wait("nav", () => true, {from:start});
    assert.equal(decodeURIComponent(detail.href), "/notes/邮件/询价.md");
    await e.call("go", "/plan/todo");
    await e.page.getByText("读完第三章").waitFor();
    assert.equal(await mail.count(),0);

    // 全程没有一个请求需要服务器
    const apis = e.messages.filter((m) => m.type === "api").map((m) => `${m.method} ${m.path.split("?")[0]}`);
    assert.deepEqual([...new Set(apis)].filter((a) => !/^(GET \/notes|GET \/notes\/tasks|POST \/notes\/tasks\/(add|toggle|date))$/.test(a)), []);
    assert.deepEqual(e.errors, []);
    await e.close();
  });

  await test("连不上服务器：页面上显示 App 给的原因", async () => {
    const e = await open("/tasks", { api: () => ({ status: 503, body: { error: "连接云端后才能使用" } }) });
    await e.page.getByText("连接云端后才能使用").waitFor();
    await e.close();
  });

  await test("团队空间：窄屏创建、上传和原生文件分享",async()=>{
    await dev.api("POST","/orgs",{name:"移动团队"});
    const e=await open("/spaces",{viewport:{width:390,height:844}});
    const click=name=>e.page.getByRole("button",{name,exact:true}).click();
    await e.page.getByPlaceholder("空间名称").fill("项目");
    await click("创建空间");
    await click("新建内容");
    await click("附件");
    await e.page.locator('input[type="file"]').setInputFiles({name:"example.txt",mimeType:"text/plain",buffer:Buffer.from("hello")});
    await click("保存");
    const from=e.messages.length;
    await click("下载");
    const msg=await e.wait("spaceFile",()=>true,{from});
    assert.equal(msg.bytes,Buffer.from("hello").toString("base64"));
    assert.equal(msg.name,"example.txt");
    await click("项目");
    await click("新建内容");
    await click("表格");
    await e.page.getByRole("dialog").getByLabel("标题").fill("销售进度");
    await e.page.getByLabel("使用销售订单模板").check();
    await click("保存");
    await click("添加记录");
    await click("合同金额 1");
    await e.page.getByLabel("单元格内容").fill("1000");
    await click("保存");
    await e.page.getByRole("button",{name:"未回款 1",exact:true}).getByText(/1,000/).waitFor();
    await click("行记录")
    await e.page.getByPlaceholder("填写评审意见").fill("请确认金额")
    await click("建议修改")
    // A matching textarea can still contain the unsaved draft. Wait for the review event.
    const review=e.page.getByRole("dialog").locator('article[data-action="change"]').getByText("请确认金额",{exact:true});
    await review.waitFor()
    await e.page.getByRole("dialog").getByRole("button",{name:"关闭",exact:true}).click()
    await e.page.setViewportSize({width:1280,height:800});
    await click("协作记录")
    await review.waitFor()
    await e.page.getByRole("dialog").getByRole("button",{name:"关闭",exact:true}).click()
    const beforeCopy=e.messages.length;
    await e.page.getByRole("button",{name:"合同金额 1",exact:true}).click({button:"right"});
    await e.page.getByRole("dialog").getByRole("button",{name:"复制",exact:true}).click();
    assert.equal((await e.wait("copy",()=>true,{from:beforeCopy})).text,"1000");
    await click("仪表盘");
    await e.page.getByRole("heading",{name:"1,000",exact:true}).waitFor();
    await e.close();
  });

  await test("英文界面", async () => {
    const e = await open("/tasks", { locale: "en-US" });
    await e.page.getByRole("button", { name: "New" }).waitFor();
    await e.close();
  });
} finally {
  await browser.close();
  await server.close();
  dev.stop();
}
if (failed) { console.error(`[screens] ${failed} 个失败`); process.exit(1); }
log("全部通过");
