// App 内置网页（阅读器、笔记编辑器、表格）的端到端测试：不需要 Mac 和模拟器。
// 用浏览器打开构建产物（Ardelva/Resources/WebEmbed），测试顶替 App 那一侧（test/embed/host.mjs）：
// 收网页发来的消息、回答 /api/… 请求、调 window.ardelva 上的方法，检查网页显示和发回来的东西。
// 用法：npm run embed:build && node test/embed-e2e.mjs
import { replayDictation } from "./embed/dictation-replay.mjs";
import assert from "node:assert/strict";
import { launchBrowser, openEmbed, startEmbedServer } from "./embed/host.mjs";

const log = (...a) => console.log("[embed]", ...a);
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");

const CHART = "/chat-file/F2/" + encodeURIComponent("图1.svg");
const server = await startEmbedServer({
  "/api/notes/raw": { type: "image/png", body: PNG },
  [CHART]: { type: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 20" width="40" height="20"><rect width="40" height="20"/></svg>' },
});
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
  catch (e) { failed++; console.error("[embed] ✗", name, "\n", e); }
}

const noteMeta = (path, over = {}) => ({
  id: path, path, kind: "md", rev: 1, seq: 1, hash: "", size: 0, mtime: 1765400000000, deleted: false,
  title: path.split("/").pop().replace(/\.md$/, ""), tags: [], ...over,
});

// MARK: 阅读器（对话回复）

await test("阅读器：Markdown、公式、代码高亮、表格，高度告诉 App", async () => {
  const e = await openEmbed(browser, server.origin, "reader");
  await e.call("look", { theme: "dark", reading: "sans", fontSize: 17 });
  await e.call("render", "# 标题\n\n正文 **加粗**，公式 $E=mc^2$。\n\n```ts\nconst a: number = 1;\n```\n\n| 甲 | 乙 |\n|---|---|\n| 1 | 2 |\n");
  await e.page.waitForSelector("h1");
  assert.equal(await e.page.textContent("h1"), "标题");
  assert.equal(await e.page.textContent("strong"), "加粗");
  // 字号用 App 给的正文字号（系统标准 17），无衬线也不缩小
  assert.equal(await e.page.$eval(".md", (el) => getComputedStyle(el).fontSize), "17px");
  await e.page.waitForSelector(".katex");
  await e.page.waitForSelector("table td");
  // 代码高亮（Shiki）是异步的：出现带颜色的 span
  await e.page.waitForSelector("pre.shiki span[style*='--shiki']");
  assert.equal(await e.page.evaluate(() => document.documentElement.dataset.theme), "dark");
  const from = e.messages.length;
  const h = await e.wait("height", (m) => m.height > 100);
  // 换了内容：高度再报一次，而且和页面上真实的高度一样
  await e.call("render", "短");
  const h2 = await e.wait("height", (m) => m.height < h.height, { from });
  assert.equal(h2.height, await e.page.evaluate(() => Math.ceil(document.getElementById("root").getBoundingClientRect().height)));
  assert.deepEqual(e.errors, []);
  await e.close();
});

await test("阅读器：.md 里引用的图在原位，指向文件的链接交给 App，没有的文件不是链接", async () => {
  const e = await openEmbed(browser, server.origin, "reader");
  const files = [{ id: "F1", filename: "译文.md" }, { id: "F2", filename: "图1.svg", ready: false }];
  await e.call("files", files);
  await e.call("render", "前文\n\n![流程图](图1.svg)\n\n后文 [译文](sandbox:/mnt/data/译文.md)，[PDF](output/译文.pdf)，[网站](https://example.com/a.pdf)");
  await e.page.getByText("流程图").waitFor();
  assert.equal(await e.page.locator("img").count(), 0);
  // 图下载好了：在原位显示
  await e.call("files", files.map((f) => ({ ...f, ready: true })));
  const img = e.page.locator("img[alt=流程图]");
  await waitFor(() => img.evaluate((i) => i.naturalWidth > 0), "图片没有显示");
  assert.deepEqual(await e.page.locator("a").allInnerTexts(), ["译文", "网站"]);
  await e.page.getByText("译文", { exact: true }).click();
  assert.equal((await e.wait("file")).id, "F1");
  await e.page.getByText("网站").click();
  assert.equal((await e.wait("link")).href, "https://example.com/a.pdf");
  assert.ok(!e.messages.some((m) => m.type === "link" && m.href.startsWith("#file=")));
  assert.deepEqual(e.errors, []);
  await e.close();
});

await test("阅读器：大表格先显示前 30 行，点按钮显示全部；宽表格横着滚，不挤成一字一行", async () => {
  const e = await openEmbed(browser, server.origin, "reader");
  const head = "| 客户 | 地区 | 阶段 | 金额 | 下一步动作 | 备注 |\n|---|---|---|---|---|---|\n";
  const row = (i) => `| 客户${i} | 华东 | 方案评审 | ${i * 3}.5 | 约下周三演示新版本并确认预算审批流程 | 对方采购换人，重新建立联系 |\n`;
  await e.call("render", "商机表：\n\n" + head + Array.from({ length: 120 }, (_, i) => row(i + 1)).join(""));
  await e.page.waitForSelector(".md-table-more");
  assert.equal(await e.page.locator(".md-table tbody tr").count(), 30);
  assert.match(await e.page.textContent(".md-table-more"), /120/);
  // 短内容一行放得下（行高不超过三行字），表格比屏幕宽，在自己的框里横着滚
  const box = await e.page.evaluate(() => {
    const wrap = document.querySelector(".md-table"), tr = wrap.querySelector("tbody tr");
    return { row: tr.getBoundingClientRect().height, scroll: wrap.scrollWidth > wrap.clientWidth, page: document.documentElement.scrollWidth <= innerWidth };
  });
  assert.ok(box.row < 90, `行高 ${box.row}`);
  assert.ok(box.scroll && box.page);
  // 手机上网页收不到触摸：网页先告诉 App 哪一块能横着滚，App 把手指的横向移动转过来（pan），松手再滑一段（fling）
  const wide = () => e.messages.filter((m) => m.type === "wide").at(-1)?.rects ?? [];
  await waitFor(async () => wide().length === 1, "没有告诉 App 表格能横着滚");
  const [x, y, w, h] = wide()[0];
  assert.ok(w > 100 && h > 100, "报给 App 的是表格那一块");
  assert.equal(await e.call("pan", x + w / 2, y + 60, -120), true);
  assert.equal(await e.page.$eval(".md-table", (el) => el.scrollLeft), 120);
  // 第一列固定在左边，横着滚的时候还看得到
  assert.ok(await e.page.$eval(".md-table tbody td", (el) => el.getBoundingClientRect().left >= 0));
  // 固定的这一列限宽：不超过屏幕的三分之一多一点
  assert.ok(await e.page.$eval(".md-table tbody td", (el) => el.getBoundingClientRect().width <= innerWidth * 0.45));
  // 固定首帧时刻，验证时间戳倒退、相同或只够移动不足一像素时不会反向或提前停止。
  const samples = await e.page.evaluate(([x, y]) => {
    const table = document.querySelector(".md-table"), raf = window.requestAnimationFrame;
    let next;
    try {
      performance.now = () => 100;
      window.requestAnimationFrame = (fn) => { next = fn; return 0; };
      return [99, 100, 100.1].map((first) => {
        table.scrollLeft = 120;
        window.ardelva.fling(x, y, -900);
        return [first, 116].map((time) => {
          const frame = next;
          next = undefined;
          frame?.(time);
          return table.scrollLeft;
        });
      });
    } finally {
      delete performance.now;
      window.requestAnimationFrame = raf;
      table.scrollLeft = 120;
    }
  }, [x + w / 2, y + 60]);
  for (const [first, second] of samples) assert.ok(first === 120 && second > first, JSON.stringify(samples));
  assert.equal(await e.call("fling", x + w / 2, y + 60, -900), true);
  await waitFor(async () => (await e.page.$eval(".md-table", (el) => el.scrollLeft)) > 160, "松手后没有再滑一段");
  assert.equal(await e.call("pan", x + w / 2, y - 12, -50), false, "不在表格上：告诉 App 没东西可滚");
  // 金额整列是数字：右对齐
  assert.equal(await e.page.$eval(".md-table tbody td:nth-child(4)", (el) => getComputedStyle(el).textAlign), "right");
  await e.page.click(".md-table-more");
  await waitFor(async () => (await e.page.locator(".md-table tbody tr").count()) === 120, "没有显示全部行");
  assert.equal(await e.page.locator(".md-table-more").count(), 0);
  // 首列放不下的名字换行显示全文，不截断（触屏上看不到悬停提示）
  await e.call("render", "| 客户名称 | 地区 | 阶段 | 金额 | 预计签约 | 下一步动作 |\n|---|---|---|---|---|---|\n| 上海东方航空配件有限公司第一分公司 | 华东 | 报价 | 30 | 2027-03-25 | 安排技术交流 |\n| 上海东方航空配件有限公司第二分公司 | 华东 | 成交 | 60 | 2027-04-18 | 整理竞标材料 |\n");
  await waitFor(async () => (await e.page.locator(".md-table tbody tr").count()) === 2, "表格没换过来");
  const pin = await e.page.$eval(".md-table tbody td", (el) => ({ clipped: el.scrollWidth > el.clientWidth + 1, wide: el.getBoundingClientRect().width <= innerWidth * 0.45, lines: el.getBoundingClientRect().height > 50 }));
  assert.deepEqual(pin, { clipped: false, wide: true, lines: true });
  assert.deepEqual(e.errors, []);
  await e.close();
});

await test("阅读器：链接、[[笔记]]、复制代码交给 App；点按由 App 转过来", async () => {
  const e = await openEmbed(browser, server.origin, "reader");
  await e.call("render", "看 [网站](https://example.com/a) 和 [[项目/计划]]。\n\n```js\nlet x = 1\n```\n");
  await e.page.waitForSelector("a[href='https://example.com/a']");
  // App 的原生视图不让网页接触摸：点按的位置由 App 转过来（tap）
  const box = await e.page.locator("a[href='https://example.com/a']").boundingBox();
  assert.equal(await e.call("tap", box.x + box.width / 2, box.y + box.height / 2), true);
  assert.equal((await e.wait("link")).href, "https://example.com/a");
  assert.equal(e.page.url(), `${server.origin}/reader.html`, "网页里不能跳走");
  await e.page.locator("a", { hasText: "计划" }).click();
  assert.equal((await e.wait("nav")).href, `/notes/link?target=${encodeURIComponent("项目/计划")}`);
  assert.equal(await e.call("tap", 1, 1), false, "点在空白处：告诉 App 没点到东西");
  await e.page.locator(".md-code-copy").click();
  assert.match((await e.wait("copy")).text, /let x = 1/);
  await e.close();
});

await test("阅读器：```view 块向 App 要数据，表格变了重新取", async () => {
  let calls = 0;
  const e = await openEmbed(browser, server.origin, "reader", {
    api: (method, path, body) => {
      if (method === "POST" && path === "/tables/view") {
        calls++;
        assert.equal(body.spec.source.tableId, 't1');
        return {
          body: {
            version: 1, source: { table: { id: 't1', name: '销售' }, view: null }, page: null, dependencies: { tablesSeq: calls }, generatedAt: '2026-12-14T00:00:00Z', warnings: [], markdown: '',
            data: { kind: 'aggregate', chart: {
            type: "bar", title: "每月销售额", x: "月份", xKind: "category",
            labels: ["一月", "二月"], series: [{ name: "金额", values: [100 * calls, 250] }], stacked: false, format: null, rows: 2, more: 0,
          } } },
        };
      }
    },
  });
  await e.call("render", '```view\n' + JSON.stringify({ version: 1, source: { kind: 'table', tableId: 't1' }, query: { kind: 'aggregate', groupBy: [{ columnId: 'month' }], metrics: [{ id: 'amount', fn: 'sum', columnId: 'amount' }] }, presentation: { kind: 'chart', chartType: 'bar' } }) + '\n```\n' );
  await e.wait("api", (m) => m.path === "/tables/view");
  await e.page.waitForFunction(() => document.body.innerText.includes("每月销售额") && !!document.querySelector("svg"));
  const before = calls;
  await e.call("changed", "t1");
  await e.wait("api", (m) => m.path === "/tables/view", { from: e.messages.length });
  assert.ok(calls > before, "tables_changed 之后图要重新取数");
  assert.deepEqual(e.errors, []);
  await e.close();
});

await test("阅读器：view 表格分页、错误配置不取数、旧块作为代码", async () => {
  const requests = [];
  const spec = { version: 1, source: { kind: 'table', tableId: 't1' }, query: { kind: 'rows', pageSize: 1 }, presentation: { kind: 'table' } };
  const e = await openEmbed(browser, server.origin, 'reader', { api: (method, path, body) => {
    if (path !== '/tables/view') return;
    requests.push(body);
    const offset = body.page.offset;
    return { body: { version: 1, source: { table: { id: 't1', name: '订单' }, view: null }, data: { kind: 'rows', columns: [{ id: 'name', name: '名称', type: 'text' }], rows: [{ id: `r${offset}`, values: { name: offset ? 'Second' : 'First' }, links: {} }], total: 2 }, page: { offset, size: 1, total: 2, hasMore: !offset }, dependencies: { tablesSeq: 1 }, generatedAt: '2026-12-14T00:00:00Z', warnings: [], markdown: '' } };
  } });
  const source = '```view\n' + JSON.stringify(spec) + '\n```';
  await e.call('render', source);
  await e.page.getByText('First', { exact: true }).waitFor();
  await e.page.getByRole('button', { name: '复制到笔记' }).click();
  const copied = await e.wait('copy');
  assert.match(copied.text, /^```view/);
  assert.equal(JSON.parse(copied.text.slice(8, -4)).source.tableId, 't1');
  await e.page.getByRole('button', { name: '下一页' }).click();
  await e.page.getByText('Second', { exact: true }).waitFor();
  assert.equal(requests.at(-1).page.offset, 1);
  await e.call('changed', 't1');
  await e.page.getByText('First', { exact: true }).waitFor();
  assert.equal(requests.at(-1).page.offset, 0);
  const count = requests.length;
  await e.call('render', '```view\n{"version":2}\n```');
  await e.page.getByRole('alert').waitFor();
  assert.equal(await e.page.locator('.data-view table').count(), 0);
  assert.equal(requests.length, count);
  await e.call('render', '```table\nlegacy\n```');
  await e.page.getByText('legacy', { exact: true }).waitFor();
  assert.equal(await e.page.locator('.data-view').count(), 0);
  assert.deepEqual(e.errors, []);
  await e.close();
});

// MARK: 笔记编辑器

function vault(files) {
  const saved = [];
  const metas = () => Object.keys(files).map((p) => noteMeta(p));
  const api = (method, raw, body, base64) => {
    const url = new URL("http://x" + raw);
    const q = (k) => url.searchParams.get(k);
    switch (`${method} ${url.pathname}`) {
      case "GET /notes": return { body: { seq: 1, changes: metas() } };
      case "GET /notes/file":
        if (!(q("id") in files)) return { status: 404, body: { error: "笔记不存在" } };
        return { body: { note: noteMeta(q("id")), content: files[q("id")] } };
      case "PUT /notes/file": {
        const id = body.id ?? body.path;
        files[id] = body.content;
        saved.push({ id, content: body.content, baseRev: body.baseRev });
        return { body: { note: noteMeta(id, { rev: 1 + saved.length }) } };
      }
      case "POST /notes/attach": saved.push({ attach: q("filename"), bytes: Buffer.from(base64, "base64").length }); return { body: { name: "粘贴的图.png" } };
      case "POST /embed/query": return { body: { markdown: body.lang === "tasks" ? "- [ ] 买菜 [[清单]]\n- [x] 写周报" : null } };
      case "GET /notes/tasks": return { body: { today: "2026-12-11", tasks: [] } };
      case "GET /notes/suggestions": return { body: { counts: {}, newPages: [] } };
    }
    if (method === "GET" && url.pathname.endsWith("/suggestions")) return { body: { suggestions: [] } };
  };
  return { files, saved, api, metas };
}

async function openNote(v, path, extra = {}) {
  const e = await openEmbed(browser, server.origin, "editor", { api: v.api });
  await e.call("open", { note: noteMeta(path), notes: v.metas(), ...extra });
  await e.wait("loaded");
  await e.page.waitForSelector(".cm-content");
  return e;
}

await test("编辑器：全选复制保留子附件，外部文件只保留链接", async () => {
  const text = "[[child.png]] [[outside.png]]";
  const v = vault({"source.md":text,"dest.md":"replace"});
  const old = v.api;
  v.api = (method,path,...args) => path==="/notes/copy-source"
    ? {body:{id:"source.md",owners:["owner"]}} : old(method,path,...args);
  const files = v.metas();
  v.metas = () => [...files, noteMeta("附件/owner/child.png",{kind:"file"}),noteMeta("附件/other/outside.png",{kind:"file"})];
  const source = await openNote(v,"source.md");
  await source.page.locator(".cm-content").click();
  await source.page.keyboard.press("Control+a");
  await source.page.keyboard.press("Control+c");
  const copied = await source.wait("copyDocument");
  assert.equal(copied.text,text);
  await source.close();
  const dest = await openNote(v,"dest.md");
  await dest.page.locator(".cm-content").click();
  await dest.page.keyboard.press("Control+a");
  await dest.page.evaluate(text=>{
    const data=new DataTransfer();
    data.setData("text/plain",text);
    document.querySelector(".cm-content").dispatchEvent(new ClipboardEvent("paste",{clipboardData:data,bubbles:true,cancelable:true}));
  },text);
  await waitFor(async()=>await dest.call("cmd","text")==="[[粘贴的图.png]] [[outside.png]]","子附件粘贴失败");
  assert.deepEqual(v.saved.filter(i=>i.attach),[{attach:"child.png",bytes:PNG.length}]);
  await dest.close();
});

await test("编辑器：view 块使用同一 API 和表格渲染器", async () => {
  const spec = { version: 1, source: { kind: 'table', tableId: 't1' }, query: { kind: 'rows' }, presentation: { kind: 'table' } };
  const v = vault({ '视图.md': '# 演示\n\n```view\n' + JSON.stringify(spec) + '\n```\n\n结束' });
  const original = v.api;
  v.api = (method, path, body) => path === '/tables/view' ? { body: { version: 1, source: { table: { id: 't1', name: '演示表' }, view: null }, data: { kind: 'rows', columns: [{ id: 'name', name: '名称', type: 'text' }], rows: [{ id: 'r1', values: { name: 'EditorRow' }, links: {} }], total: 1 }, page: { offset: 0, size: 20, total: 1, hasMore: false }, dependencies: { tablesSeq: 1 }, generatedAt: '2026-12-14T00:00:00Z', warnings: [], markdown: '' } } : original(method, path, body);
  const e = await openNote(v, '视图.md');
  await e.page.getByText('EditorRow', { exact: true }).waitFor();
  assert.deepEqual(e.errors, []);
  await e.close();
});

await test("编辑器：打开笔记，内容来自 App 的笔记库，排版成实时预览", async () => {
  const v = vault({ "日记.md": "# 今天\n\n- [ ] 写测试\n- [x] 开会\n\n链到 [[清单]]。\n", "清单.md": "# 清单\n" });
  const e = await openNote(v, "日记.md");
  assert.equal(await e.call("cmd", "text"), v.files["日记.md"]);
  assert.ok(e.messages.some((m) => m.type === "api" && m.method === "GET" && m.path.startsWith("/notes/file?")), "内容要向 App 要");
  // 待办渲染成勾选框（光标不在那一行时）
  await e.page.waitForSelector(".cm-content input[type=checkbox]");
  assert.equal(await e.page.locator(".cm-content input[type=checkbox]").count(), 2);
  assert.deepEqual(e.errors, []);
  await e.close();
});

await test("编辑器：复制代码块交给 App，保持换行与缩进", async () => {
  const code = "if (ready) {\n  start();\n}";
  const v = vault({ "示例.md": "示例\n\n~~~js\n" + code + "\n~~~\n" });
  const e = await openNote(v, "示例.md");
  await e.page.locator(".cm-code-head button").click();
  assert.equal((await e.wait("copy")).text, code);
  assert.equal(await e.call("cmd", "text"), v.files["示例.md"]);
  assert.deepEqual(e.errors, []);
  await e.close();
});

await test("编辑器：助理只写入原文版本，连续改写保留完整选区", async () => {
  const e = await openNote(vault({ "a.md": "今天很好，也很好。" }), "a.md");
  const edit = { path: "a.md", original: "今天很好，也很好。", from: 2, to: 4, insert: "很棒" };
  assert.equal(await e.call("cmd", "noteEdit", { ...edit, path: "b.md" }), false);
  assert.equal(await e.call("cmd", "noteEdit", edit), true);
  await e.wait("selection", (m) => m.from === 2 && m.to === 4);
  assert.equal(await e.call("cmd", "noteEdit", edit), false);
  assert.equal(await e.call("cmd", "text"), "今天很棒，也很好。");
  await e.close();
});

await test("编辑器：打字后自动保存到 App（带 baseRev），工具栏命令能用", async () => {
  const v = vault({ "a.md": "第一行\n" });
  const e = await openNote(v, "a.md");
  await e.call("cmd", "cursor", 3);
  await e.page.waitForFunction(() => document.activeElement?.classList.contains("cm-content"));
  await e.page.keyboard.type("，接着写");
  assert.equal(await e.call("cmd", "text"), "第一行，接着写\n");
  assert.equal((await e.wait("selection", (m) => m.focused)).focused, true);
  await waitFor(() => v.saved.length > 0, "编辑器没有把修改存给 App");
  assert.equal(v.saved.at(-1).content, "第一行，接着写\n");
  assert.equal(v.saved.at(-1).baseRev, 1);
  // 键盘工具栏（原生按钮调 cmd）
  await e.call("cmd", "cursor", 3);
  await e.call("cmd", "wrap", "**", "**");
  await e.call("cmd", "insert", "粗");
  assert.match(await e.call("cmd", "text"), /\*\*粗\*\*/);
  const bold = await e.call("cmd", "text");
  await e.call("cmd", "undo");
  assert.notEqual(await e.call("cmd", "text"), bold);
  await e.call("cmd", "redo");
  assert.equal(await e.call("cmd", "text"), bold);
  // 按钮清单和网页编辑栏、选中格式条是同一份（ui/notes/tools.ts）；App 按 id 调回来
  const spec = await e.call("tools");
  assert.deepEqual(spec.bar.map((x) => x.id), ["heading", "list", "todo", "due", "link", "attach", "outdent", "indent", "undo", "ai", "redo", "dictate"]);
  assert.equal(spec.bar[0].label, "标题");
  assert.deepEqual(spec.bar[0].menu, ["正文", "一级标题", "二级标题", "三级标题"]);
  assert.equal(spec.bar.find((x) => x.id === "undo").label, "撤销", "名字去掉快捷键");
  assert.deepEqual(spec.selection.map((x) => x.id), ["bold", "italic", "strike", "highlight", "code", "link", "ai"]);
  await e.call("cmd", "replaceAll", "一行字\n", 0);
  await e.call("cmd", "cursor", 1);
  await e.call("tool", "heading", 2);
  assert.equal(await e.call("cmd", "text"), "## 一行字\n");
  await e.call("tool", "todo");
  assert.match(await e.call("cmd", "text"), /- \[ \] /);
  await e.call("cmd", "select", 0, 0);
  const n = (await e.call("cmd", "text")).length;
  await e.call("cmd", "select", n - 4, n - 1);
  await e.call("selTool", "strike");
  assert.match(await e.call("cmd", "text"), /~~一行字~~/);
  const from = e.messages.length;
  await e.call("tool", "attach");
  await e.wait("pickImage", () => true, { from });
  // 离开页面前马上保存
  await e.call("cmd", "replaceAll", "全新内容\n", 0);
  assert.equal(await e.call("saveNow"), true);
  assert.equal(v.files["a.md"], "全新内容\n");
  await e.close();
});

await test("编辑器：同篇超时报错后重开能恢复，放回池里调用 close 会卸载并取消挂起请求", async () => {
  const path = "日记/2027-01-01.md";
  const v = vault({ [path]: "# 2027-01-01\n\n今天写下的内容\n" });
  let dropFileRead = true;
  let readCount = 0;
  const e = await openEmbed(browser, server.origin, "editor", {
    api: (method, raw, body, base64) => {
      if (method === "GET" && raw.startsWith("/notes/file?")) {
        readCount++;
        if (dropFileRead) return new Promise(() => {});
      }
      return v.api(method, raw, body, base64);
    },
  });
  try {
    await e.page.clock.install();
    // 1. 模拟宿主未回答导致超时出现 "App did not answer"
    await e.call("open", { note: noteMeta(path), notes: v.metas() });
    await e.wait("api", (m) => m.method === "GET" && m.path.startsWith("/notes/file?"));
    await e.page.clock.fastForward(61_000);
    await e.page.locator(".empty").getByText("App did not answer", { exact: true }).waitFor();
    assert.equal(readCount, 1);

    // 2. 再次打开同一篇笔记：不能卡在旧的 loadError，应重新挂载并成功加载
    dropFileRead = false;
    const fromReload = e.messages.length;
    await e.call("open", { note: noteMeta(path), notes: v.metas() });
    await e.wait("loaded", () => true, { from: fromReload });
    await e.page.waitForSelector(".cm-content");
    assert.equal(await e.page.locator(".empty").count(), 0);
    assert.equal(readCount, 2);
    assert.equal(await e.call("cmd", "text"), v.files[path]);

    // 3. 归还池时调用 close()：卸载编辑器；即使之前有挂起请求，也不会在池里 60 秒后弹出超时错误
    await e.call("close");
    await waitFor(async () => (await e.page.locator(".cm-content").count()) === 0, "close 后编辑器应卸载");
    dropFileRead = true;
    const fromHanging = e.messages.length;
    await e.call("open", { note: noteMeta(path), notes: v.metas() });
    await e.wait("api", (m) => m.method === "GET" && m.path.startsWith("/notes/file?"), { from: fromHanging });
    await e.call("close");
    await e.page.clock.fastForward(61_000);
    assert.equal(await e.page.locator(".empty").count(), 0);

    // 4. 再次从池里取出打开同一篇：正常加载
    dropFileRead = false;
    const fromReopen = e.messages.length;
    await e.call("open", { note: noteMeta(path), notes: v.metas() });
    await e.wait("loaded", () => true, { from: fromReopen });
    await e.page.waitForSelector(".cm-content");
    assert.equal(await e.call("cmd", "text"), v.files[path]);
    assert.deepEqual(e.errors, []);
  } finally {
    await e.close();
  }
});

const sound = Buffer.from(new Int16Array(1600).fill(5300).buffer).toString("base64");
const silence = Buffer.alloc(3200).toString("base64");

async function connectSpeech(e, mode) {
  await e.call("start", mode, true);
  if (mode === "chat") {
    await e.wait("mic", m => m.on);
    await e.call("micStarted");
    await e.wait("recording");
  }
  const { id } = await e.wait("speechOpen");
  await e.call("speechSocket", id, "open");
  await e.wait("speechSend", m => m.id === id && JSON.parse(m.text).partial);
  return data => e.call("speechSocket", id, "message", JSON.stringify(data));
}

await test("聊天听写：默认不打开实时连接、不轮询预览，停止后仍准确交付", async () => {
  const e = await openEmbed(browser, server.origin, "speech", {
    api: () => ({ body: { text: "保留原话" } }),
  });
  try {
    const now = Date.now();
    await e.page.clock.install({ time: now });
    await e.page.clock.pauseAt(now + 1000);
    await e.call("start", "chat");
    await e.wait("mic", m => m.on);
    await e.call("micStarted");
    await e.wait("recording");
    for (let i = 0; i < 50; i++) {
      await e.call("pcm", sound);
      await e.page.clock.fastForward(100);
    }
    assert.ok(!e.messages.some(m => ["speechOpen", "preview", "api"].includes(m.type)));
    await e.call("stop");
    assert.equal((await e.wait("result")).text, "保留原话");
    assert.ok(!e.messages.some(m => ["speechOpen", "preview"].includes(m.type)));
    assert.deepEqual(e.messages.filter(m => m.type === "api").map(m => m.path), ["/speech/transcribe", "/speech/tidy"]);
    assert.deepEqual(e.errors, []);
  } finally { await e.close(); }
});

await test("聊天听写：灰字覆盖，打断时只交付一次，整理篡改数字时保留原话", async () => {
  const raw = "明天上午十点开会，预算是3500元。";
  const e = await openEmbed(browser, server.origin, "speech", {
    api: (_, path) => ({ body: { text: path === "/speech/tidy" ? "明天不开会，预算是八万。" : raw } }),
  });
  try {
    const send = await connectSpeech(e, "chat");
    await send({ type: "ready" });
    for (let i = 0; i < 9; i++) await e.call("pcm", sound);
    await send({ type: "partial", sentence: 0, text: "明天" });
    await send({ type: "partial", sentence: 0, text: "明天上午" });
    await e.wait("preview", m => m.text === "明天上午");
    assert.ok(!e.messages.some(m => m.type === "result"));
    await e.call("micEnded", "来电");
    await e.call("stop");
    await e.wait("stopping");
    assert.equal((await e.wait("result")).text, raw);
    assert.equal(e.messages.filter(m => m.type === "result").length, 1);
    assert.deepEqual(e.messages.filter(m => m.type === "api").map(m => m.path), ["/speech/transcribe", "/speech/tidy"]);
    assert.deepEqual(e.errors, []);
  } finally { await e.close(); }
});

await test("聊天听写：取消时不交付已在途的识别结果", async () => {
  let release;
  const e = await openEmbed(browser, server.origin, "speech", {
    api: () => new Promise(resolve => { release = resolve; }),
  });
  try {
    const send = await connectSpeech(e, "chat");
    await send({ type: "unavailable", disabled: true });
    for (let i = 0; i < 8; i++) await e.call("pcm", sound);
    await e.call("stop");
    await e.wait("api");
    await e.call("cancel");
    release({ body: { text: "旧的草稿" } });
    await e.page.waitForTimeout(150);
    assert.ok(!e.messages.some(m => m.type === "result" || m.type === "preview"));
    assert.equal(e.messages.filter(m => m.type === "api").length, 1);
    assert.deepEqual(e.errors, []);
  } finally { await e.close(); }
});

await test("会议字幕：和听写同一个引擎，不另开麦克风；实时识别出灰字，断了改成整段识别，取消时不交付", async () => {
  const heard = [];
  const e = await openEmbed(browser, server.origin, "speech", {
    api: (method, path) => { heard.push(path); return { body: { text: "整段识别的话" } }; },
  });
  try {
    const send = await connectSpeech(e, "captions");
    for (let i = 0; i < 4; i++) await e.call("pcm", sound);
    assert.ok(!e.messages.some(m => m.b64));
    await send({ type: "ready", opus: true });
    for (let i = 0; i < 4; i++) await e.call("pcm", sound);
    for (let i = 0; i < 7; i++) await e.call("pcm", silence);
    await e.wait("speechSend", m => m.text === '{"type":"commit"}');
    assert.ok(e.messages.some(m => m.text === '{"type":"opus"}'));
    // 实时识别的文字是灰字（还没定稿）
    await send({ type: "partial", sentence: 0, text: "第一句", revision: 1, stable_chars: 1 });
    await e.wait("captionLive", m => m.text === "第一句");
    // 实时识别断了：和听写一样改成把还没定稿的声音整段识别，结果照样显示成灰字
    const from = e.messages.length;
    const sock = e.messages.find(m => m.type === "speechOpen").id;
    await e.call("speechSocket", sock, "close");
    for (let i = 0; i < 30; i++) { await e.call("pcm", sound); await e.page.waitForTimeout(50); }
    await e.wait("api", m => m.path === "/speech/transcribe", { from });
    await e.wait("captionLive", m => m.text.includes("整段识别的话"), { from });
    await e.call("cancel");
    await e.page.waitForTimeout(100);
    assert.ok(!e.messages.some(m => ["mic", "result"].includes(m.type)));
    assert.ok(!heard.includes("/speech/tidy"), "字幕不整理");
    assert.deepEqual(e.errors, []);
  } finally { await e.close(); }
});

await test("会议字幕：定稿时灰字直接转黑字，不再整段识别（转写稿由服务器出，不重复识别）", async () => {
  const e = await openEmbed(browser, server.origin, "speech", { api: () => ({ body: { text: "不该用到" } }) });
  try {
    const now = Date.now();
    await e.page.clock.install({ time: now });
    await e.page.clock.pauseAt(now + 1000);
    const send = await connectSpeech(e, "captions");
    await send({ type: "ready", opus: true });
    // 说 16 秒（实时识别正常，每秒出一次字），停顿：到了定稿的时候
    const words = "第一句说完了，这是会议里说的一段很长的话，一直在说没有停";
    for (let i = 0; i < 160; i++) {
      if (i % 10 === 0) await send({ type: "partial", sentence: 0, text: words.slice(0, i / 10 + 1), revision: i, stable_chars: i / 10 });
      await e.call("pcm", sound);
      await e.page.clock.fastForward(100);
    }
    const said = words.slice(0, 16);
    await e.wait("captionLive", m => m.text === said);
    const before = e.messages.filter(m => m.type === "api").length;
    for (let i = 0; i < 10; i++) { await e.call("pcm", silence); await e.page.clock.fastForward(100); }
    await e.wait("caption", m => m.text === said);
    await e.wait("captionLive", m => m.text === "");
    // 接着说的是新的灰字，黑字留着
    for (let i = 0; i < 5; i++) { await e.call("pcm", sound); await e.page.clock.fastForward(100); }
    await send({ type: "partial", sentence: 1, text: "第二句", revision: 1, stable_chars: 1 });
    await e.wait("captionLive", m => m.text === "第二句");
    // 实时识别一直正常出字：灰字不用补整段识别，定稿也不发
    assert.equal(before, 0, "实时识别正常时不补整段识别");
    assert.equal(e.messages.filter(m => m.type === "api").length, 0, "定稿不发整段识别");
    await e.call("cancel");
    assert.deepEqual(e.errors, []);
  } finally { await e.close(); }
});

/// 听写测试共用：笔记、假的识别服务（按调用次数给「第N段」，整理加上「整理：」）、开始听写
async function startDictation({ refreshMs = 1500, transcribe, tidy, virtualClock, keepAudioEncoder } = {}) {
  const v = vault({ "a.md": "开头。结尾\n" });
  const heard = [];
  const tidied = [];
  const api = (method, path, body, base64, type) => {
    if (method === "POST" && path === "/speech/transcribe") {
      heard.push({ bytes: Buffer.from(base64, "base64").length, type });
      return transcribe?.(heard.length) ?? { body: { text: `第${heard.length}段` } };
    }
    if (method === "POST" && path === "/speech/tidy") { tidied.push(body.text); return tidy?.(body.text) ?? { body: { text: `整理：${body.text}` } }; }
    return v.api(method, path, body, base64);
  };
  const e = await openEmbed(browser, server.origin, "editor", { api });
  await e.call("open", { note: noteMeta("a.md"), notes: v.metas() });
  await e.wait("loaded");
  await e.page.waitForSelector(".cm-content");
  if (virtualClock) {
    if (!keepAudioEncoder) await e.page.evaluate(() => { window.AudioEncoder = undefined; });
    const now = Date.now();
    await e.page.clock.install({ time: now });
    await e.page.clock.pauseAt(now + 1000);
  }
  await e.page.evaluate((ms) => { window.ardelvaTest = { dictationRefreshMs: ms }; }, refreshMs);
  await e.call("cmd", "cursor", 3);
  const from = e.messages.length;
  await e.call("tool", "dictate");
  await e.wait("mic", (m) => m.on === true, { from });
  await e.wait("dictating", (m) => m.on === true, { from });
  await e.call("micStarted");
  const open = await e.wait("speechOpen", () => true, { from });
  // 0.1 秒一块 16 kHz PCM16，和原生一样用 base64
  let k = 0;
  const speak = async (n, loud = true) => {
    for (let i = 0; i < n; i++, k++) {
      const pcm = new Int16Array(1600);
      for (let j = 0; j < pcm.length; j++) pcm[j] = loud ? Math.round(10000 * Math.sin(2 * Math.PI * 440 * (k * 1600 + j) / 16000)) : 0;
      await e.call("pcm", Buffer.from(pcm.buffer).toString("base64"));
      if (virtualClock) await e.page.clock.fastForward(100);
      else await new Promise((r) => setTimeout(r, 100));
    }
  };
  const gray = () => e.page.locator(".cm-dictating-text").textContent().catch(() => "");
  return { e, heard, tidied, open, speak, gray };
}

await test("编辑器：首个 HTTP 回显能纠正未稳定的起音，不能覆盖已确认或更新过的灰字", async () => {
  for (const state of ["provisional", "confirmed", "newer", "punctuation"]) {
    let resolve;
    const response = new Promise(r => { resolve = r; });
    const { e, heard, open, gray, speak } = await startDictation({
      virtualClock: true, refreshMs: 30000,
      transcribe: () => response,
    });
    const send = data => e.call("speechSocket", open.id, "message", JSON.stringify(data));
    try {
      await e.call("speechSocket", open.id, "open");
      await send({ type: "ready", mode: "preview", chunkMs: 5000 });
      await speak(14);
      await waitFor(() => heard.length === 1, "首次 HTTP 回显没有发出");
      const part = { type: "partial", sentence: 0, text: "是。" };
      await send({ ...part, provisional: true });
      assert.equal(await gray(), "是。", "不要等分段确认才显示");
      if (state === "confirmed") await send(part);
      if (state === "newer") await send({ ...part, provisional: true, text: "西班" });
      resolve({ body: { text: state === "punctuation" ? "西……" : "西班牙。" } });
      await e.page.waitForTimeout(100);
      assert.equal(await gray(), state === "provisional" ? "西班牙。" : state === "newer" ? "西班" : "是。", state);
      await send({ ...part, text: "西班牙人开始了" });
      assert.equal(await gray(), "西班牙人开始了");
      assert.equal(heard.length, 1);
      assert.deepEqual(e.errors, []);
    } finally { await e.close(); }
  }
});

await test("编辑器：HTTP 先出字时，不让无关的未确认起音覆盖它，吻合即恢复预览", async () => {
  const { e, open, gray, speak } = await startDictation({
    virtualClock: true, refreshMs: 30000, transcribe: () => ({ body: { text: "西班牙。" } }),
  });
  try {
    const send = data => e.call("speechSocket", open.id, "message", JSON.stringify(data));
    await e.call("speechSocket", open.id, "open");
    await send({ type: "ready", mode: "preview", chunkMs: 5000 });
    await speak(14);
    await waitFor(async () => await gray() === "西班牙。", "未收到 HTTP 起音");
    const part = { type: "partial", sentence: 0, stable_chars: 0 };
    await send({ ...part, revision: 1, text: "Okay." });
    assert.equal(await gray(), "西班牙。");
    await send({ ...part, revision: 2, text: "." });
    assert.equal(await gray(), "西班牙。");
    await send({ ...part, revision: 3, text: "西班牙人开始。" });
    assert.equal(await gray(), "西班牙人开始。");
  } finally { await e.close(); }
});

await test("编辑器：同文稳定边界前进，拒绝乱序、冲突与 HTTP 覆盖，允许缩短未稳定尾部", async () => {
  const { e, heard, open, gray, speak } = await startDictation({
    virtualClock: true, refreshMs: 30000,
    transcribe: n => ({ body: { text: n === 1 ? "🌏错字不能覆盖前缀" : "🌏明早九点见" } }),
  });
  try {
    const send = data => e.call("speechSocket", open.id, "message", JSON.stringify(data));
    await e.call("speechSocket", open.id, "open");
    await send({ type: "ready", mode: "preview", chunkMs: 5000 });
    const part = (revision, text, stable_chars, sentence = 0) => send({ type: "partial", sentence, text, revision, stable_chars });
    await speak(6);
    await part(1, "🌏明天下午", 1);
    await part(2, "🌏明天下午", 2);
    await part(2, "🌏明天过期", 4);
    await part(3, "🌏去年", 3);
    assert.equal(await gray(), "🌏明天下午");
    await part(4, "🌏明早", 0);
    assert.equal(await gray(), "🌏明早");
    await speak(38);
    await waitFor(() => heard.length === 1, "未补字");
    await e.page.waitForTimeout(100);
    assert.equal(await gray(), "🌏明早");
    await speak(38);
    await waitFor(async () => await gray() === "🌏明早九点见", "允许同前缀的 HTTP 补字");
    await part(5, "🌏明晚", 3);
    assert.equal(await gray(), "🌏明晚");
    await part(1, "再见", 1, 1);
    await part(6, "🌏明晚过期", 3);
    assert.equal(await gray(), "🌏明晚再见");
    assert.deepEqual(e.errors, []);
  } finally { await e.close(); }
});

await test("编辑器：实时连接停滞时回显补位，迟到的回显不覆盖恢复后的新字", async () => {
  let resolveSlow;
  const slow = new Promise((r) => { resolveSlow = r; });
  const { e, heard, open, gray } = await startDictation({
    virtualClock: true, refreshMs: 30000,
    transcribe: (n) => n === 1 ? { body: { text: "嗯。" } }
      : n === 2 ? { body: { text: "西班牙人开始了长达" } }
      : n === 3 ? slow : { body: { text: "西班牙人开始了长达三个世纪的殖民时期。" } },
  });
  const send = (data) => e.call("speechSocket", open.id, "message", JSON.stringify(data));
  const pcm = (ms) => e.call("pcm", Buffer.alloc(32 * ms, 12).toString("base64"));
  await e.call("speechSocket", open.id, "open");
  await send({ type: "ready" });
  await pcm(500);
  await e.page.clock.fastForward(500);
  assert.equal(heard.length, 0);
  await pcm(800);
  await e.page.clock.fastForward(800);
  await waitFor(() => heard.length === 1, "没有首次回显请求");
  await e.page.waitForTimeout(100);
  assert.equal(await gray(), "", "开头只有一声嗯时不应闪现灰字");
  await send({ type: "delta", text: "西班牙人" });
  await pcm(3800);
  await e.page.clock.fastForward(3800);
  await waitFor(async () => (await gray()) === "西班牙人开始了长达", "停滞时没有补字");
  await pcm(3800);
  await e.page.clock.fastForward(3800);
  await waitFor(() => heard.length === 3, "未发送第二次补字请求");
  assert.equal(heard[2].bytes, 6800 * 32 + 44, "首次补传只需尾段");
  await pcm(7200);
  await e.page.clock.fastForward(7200);
  await waitFor(() => heard.length === 4, "补字超时后没有追赶新音频");
  assert.equal(heard[3].bytes, 16100 * 32 + 44, "追赶时不能重复使用可能无法拼接的切点");
  await waitFor(async () => (await gray()) === "西班牙人开始了长达三个世纪的殖民时期。", "较新的补字没有显示");
  await send({ type: "delta", text: "开始了长达三个世纪的殖民时期。后来" });
  resolveSlow({ body: { text: "这是过期的回显，不能把实时的新文字换掉" } });
  await e.page.waitForTimeout(100);
  assert.equal(await gray(), "西班牙人开始了长达三个世纪的殖民时期。后来");
  const from = e.messages.length;
  await e.call("tool", "dictate");
  await e.wait("dictating", (m) => !m.on, { from });
  assert.deepEqual(e.errors, []);
  await e.close();
});

await test("编辑器：补字只送重叠尾音，匹配失败时保留灰字，定稿仍送完整录音", async () => {
  const texts = ["第一段。准备工作已经完成。", "工作已经完成，下一步开始。", "完全无关。", "完整正文。"];
  const { e, open, heard, gray } = await startDictation({
    virtualClock: true, refreshMs: 30000,
    transcribe: n => ({ body: { text: texts[n - 1] } }),
  });
  try {
    const send = data => e.call("speechSocket", open.id, "message", JSON.stringify(data));
    const advance = async ms => {
      await e.call("pcm", Buffer.alloc(32 * ms, 12).toString("base64"));
      await e.page.clock.fastForward(ms);
    };
    await e.call("speechSocket", open.id, "open");
    await send({ type: "ready", mode: "rolling" });
    await send({ type: "partial", sentence: 0, text: "第一段。" });
    await advance(8000);
    await waitFor(async () => await gray() === texts[0], "没有补字");
    await advance(4000);
    const joined = "第一段。准备工作已经完成，下一步开始。";
    await waitFor(async () => await gray() === joined, "未接上新尾句");
    assert.equal(heard[1].bytes, 7000 * 32 + 44);
    await advance(4000);
    await waitFor(() => heard.length === 3, "没有第三次补字");
    await e.page.waitForTimeout(100);
    assert.equal(await gray(), joined);
    const from = e.messages.length;
    await e.call("tool", "dictate");
    await e.wait("dictating", m => !m.on && !m.busy, { from });
    assert.equal(heard[3].bytes, 16000 * 32 + 44);
    assert.equal((await e.call("cmd", "text")).trim(), "开头。整理：完整正文。结尾");
  } finally {
    await e.close();
  }
});

await test("编辑器：停顿期间返回相同的灰字，不把重叠起点移进静音", async () => {
  const first = "迈出的重要一步。";
  const next = first + "身为国家安全顾问。";
  const { e, open, heard, gray } = await startDictation({
    virtualClock: true, refreshMs: 30000,
    transcribe: n => ({ body: { text: n < 3 ? first : next } }),
  });
  try {
    await e.call("speechSocket", open.id, "open");
    await e.call("speechSocket", open.id, "message", JSON.stringify({ type: "ready", mode: "rolling" }));
    for (const ms of [4900, 3600, 4000]) {
      const count = heard.length;
      await e.call("pcm", Buffer.alloc(32 * ms, 12).toString("base64"));
      await e.page.clock.fastForward(ms);
      await waitFor(() => heard.length > count, "补字请求未送出");
      await e.page.waitForTimeout(100);
    }
    assert.equal(heard[2].bytes, 12500 * 32 + 44);
    assert.equal(await gray(), next);
  } finally {
    await e.close();
  }
});

await test("编辑器：复用滚动识别已完成的句子，只补传停顿后的音频", async () => {
  const { e, open, heard, gray } = await startDictation({
    virtualClock: true, refreshMs: 30000,
    transcribe: () => ({ body: { text: "下一句。" } }),
  });
  try {
    const send = data => e.call("speechSocket", open.id, "message", JSON.stringify(data));
    const pcm = (ms, level) => e.call("pcm", Buffer.alloc(32 * ms, level).toString("base64"));
    await e.call("speechSocket", open.id, "open");
    await send({ type: "ready", mode: "rolling" });
    await pcm(3000, 12);
    await pcm(600, 0);
    await send({ type: "partial", sentence: 0, text: "前一句。" });
    await send({ type: "partial", sentence: 1, text: "下" });
    await pcm(4000, 12);
    await e.page.clock.fastForward(4000);
    await waitFor(async () => await gray() === "前一句。下一句。", "灰字拼接失败");
    assert.equal(heard[0].bytes, 4000 * 32 + 44);
  } finally {
    await e.close();
  }
});

async function checkStreamBacklog(stalled) {
  const { e, open, gray } = await startDictation({
    virtualClock: true, refreshMs: 10000, transcribe: n => ({ body: { text: n === 1 ? "已确认。" : "新" } }),
  });
  try {
    const send = (id, data) => e.call("speechSocket", id, "message", JSON.stringify(data));
    const pcm = (ms, level) => e.call("pcm", Buffer.alloc(32 * ms, level).toString("base64"));
    await e.call("speechSocket", open.id, "open");
    await send(open.id, { type: "ready", mode: "rolling" });
    await pcm(2200, 12);
    await pcm(600, 0);
    await pcm(2200, 12);
    await pcm(600, 0);
    await send(open.id, { type: "partial", sentence: 0, text: "第一句" });
    const from = e.messages.length;
    // 已有两次 commit，但只收到第 0 句。第 0 句的迟到更新也算连接仍在工作。
    await e.page.clock.fastForward(3000);
    if (!stalled) await send(open.id, { type: "partial", sentence: 0, text: "第一句。" });
    await e.page.clock.fastForward(5000);
    await waitFor(async () => (await e.call("cmd", "text")).includes("已确认。"), "正文未写入");
    if (!stalled) {
      await send(open.id, { type: "partial", sentence: 2, text: "新句子" });
      assert.equal(await gray(), "新句子");
      assert.ok(!e.messages.slice(from).some(m => m.type === "speechClose"));
      return;
    }
    await e.wait("speechClose", m => m.id === open.id, { from });
    await pcm(500, 18);
    await e.page.clock.fastForward(1100);
    const next = await e.wait("speechOpen", () => true, { from });
    await e.call("speechSocket", next.id, "open");
    await send(next.id, { type: "ready", mode: "rolling" });
    const audio = await e.wait("speechSend", m => m.id === next.id && m.b64, { from });
    assert.deepEqual(Buffer.from(audio.b64, "base64"), Buffer.alloc(500 * 32, 18));
    await send(next.id, { type: "partial", sentence: 0, text: "新句子" });
    await send(open.id, { type: "partial", sentence: 1, text: "迟到的旧句子" });
    assert.equal(await gray(), "新句子");
    assert.equal((await e.call("cmd", "text")).trim(), "开头。已确认。结尾");
  } finally {
    await e.close();
  }
}

await test("编辑器：实时识别落后但仍在返回文字时保留原连接", () => checkStreamBacklog(false));
await test("编辑器：实时识别积压且停滞时重连，不重发已写入的声音", () => checkStreamBacklog(true));

await test("编辑器：上一段回显卡住不阻塞下一段，迟到的旧结果不能覆盖新灰字", async () => {
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  const { e, open, gray, heard } = await startDictation({
    virtualClock: true, refreshMs: 10000,
    transcribe: n => n === 1 ? slow : { body: { text: n === 2 ? "前段。" : "后段。" } },
  });
  try {
    const send = data => e.call("speechSocket", open.id, "message", JSON.stringify(data));
    const advance = async ms => {
      await e.call("pcm", Buffer.alloc(32 * ms, 12).toString("base64"));
      await e.page.clock.fastForward(ms);
    };
    await e.call("speechSocket", open.id, "open");
    await send({ type: "ready", mode: "rolling" });
    await send({ type: "partial", sentence: 0, text: "前段" });
    await advance(4000);
    await waitFor(() => heard.length === 1, "未启动补字");
    await advance(6000);
    await waitFor(async () => (await e.call("cmd", "text")).includes("前段。"), "正文未写入");
    await advance(4000);
    await waitFor(async () => await gray() === "后段。", "上一段请求阻塞了下一段");
    release({ body: { text: "过期的旧结果" } });
    await e.page.waitForTimeout(100);
    assert.equal(await gray(), "后段。");
  } finally {
    await e.close();
  }
});

await test("编辑器：正文转写长时间无响应时继续补字，定稿时只留下切点后的灰字", async () => {
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  const { e, open, gray, heard } = await startDictation({
    virtualClock: true, refreshMs: 10000,
    transcribe: n => n === 1 ? slow : { body: { text: "第一段。下一句。" } },
  });
  try {
    const send = data => e.call("speechSocket", open.id, "message", JSON.stringify(data));
    const advance = async ms => {
      await e.call("pcm", Buffer.alloc(32 * ms, 12).toString("base64"));
      await e.page.clock.fastForward(ms);
    };
    await e.call("speechSocket", open.id, "open");
    await send({ type: "ready", mode: "rolling" });
    await send({ type: "partial", sentence: 0, text: "第一段。" });
    await advance(10000);
    await waitFor(() => heard.length === 1, "没有定时转写");
    await advance(4000);
    assert.equal(heard.length, 1);
    await advance(3200);
    await waitFor(async () => await gray() === "第一段。下一句。", "等待正文时未补字");
    release({ body: { text: "第一段。" } });
    await waitFor(async () => await gray() === "下一句。", "补字没有对齐正文");
    assert.equal((await e.call("cmd", "text")).trim(), "开头。第一段。结尾");
  } finally {
    await e.close();
  }
});

await test("编辑器：末句 partial 未 commit，写入正文后等待整理期间不重复显示", async () => {
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  const { e, open, gray, tidied } = await startDictation({
    virtualClock: true, refreshMs: 30000,
    transcribe: () => ({ body: { text: "末句正文。" } }),
    tidy: () => slow,
  });
  try {
    const send = data => e.call("speechSocket", open.id, "message", JSON.stringify(data));
    await e.call("speechSocket", open.id, "open");
    await send({ type: "ready", mode: "rolling" });
    await e.call("pcm", Buffer.alloc(32000, 12).toString("base64"));
    await send({ type: "partial", sentence: 0, text: "末句预览。" });
    assert.equal(await gray(), "末句预览。");
    const from = e.messages.length;
    await e.call("tool", "dictate");
    await waitFor(() => tidied.length === 1, "未开始整理");
    assert.equal((await e.call("cmd", "text")).trim(), "开头。末句正文。结尾");
    assert.equal(await gray(), "");
    release({ body: { text: "整理结果。" } });
    await e.wait("dictating", m => !m.on && !m.busy, { from });
    assert.equal((await e.call("cmd", "text")).trim(), "开头。整理结果。结尾");
  } finally {
    await e.close();
  }
});

await test("编辑器：长录音停止后整理只用剩余时间，不能截断尾段识别或迟到覆盖", async () => {
  for (const asrMs of [1200, 2300]) {
    let transcribed, revised;
    const asr = new Promise(resolve => { transcribed = resolve; });
    const tidy = new Promise(resolve => { revised = resolve; });
    const { e, heard, tidied, open } = await startDictation({
      virtualClock: true, refreshMs: 60000, transcribe: () => asr, tidy: () => tidy,
    });
    try {
      await e.call("speechSocket", open.id, "open");
      await e.call("speechSocket", open.id, "message", JSON.stringify({ type: "ready", mode: "rolling" }));
      await e.call("pcm", Buffer.alloc(45 * 32000, 12).toString("base64"));
      await e.page.clock.fastForward(100);
      const from = e.messages.length;
      await e.call("tool", "dictate");
      await waitFor(() => heard.length === 1, "未送出最后一段");
      await e.page.clock.fastForward(asrMs);
      assert.ok(!e.messages.slice(from).some(m => m.type === "dictating" && !m.on && !m.busy));
      transcribed({ body: { text: "最后的原话" } });
      if (asrMs < 1500) {
        await waitFor(() => tidied.length === 1, "没有使用剩下的整理时间");
        await e.page.clock.fastForward(300);
      }
      await e.wait("dictating", m => !m.on && !m.busy, { from });
      assert.equal(tidied.length, asrMs < 1500 ? 1 : 0);
      revised({ body: { text: "最后的原话。" } });
      await e.page.waitForTimeout(100);
      assert.equal((await e.call("cmd", "text")).trim(), "开头。最后的原话结尾");
    } finally {
      await e.close();
    }
  }
});

await test("编辑器：断线后保留灰字，rolling 追上后允许整句回改", async () => {
  const { e, open, gray } = await startDictation({ virtualClock: true });
  try {
    const send = (id, data) => e.call("speechSocket", id, "message", JSON.stringify(data));
    const connect = async (id) => {
      await e.call("speechSocket", id, "open");
      await send(id, { type: "ready", mode: "rolling" });
    };
    const part = (id, text) => send(id, { type: "partial", sentence: 0, text });
    await connect(open.id);
    await e.call("pcm", Buffer.alloc(3200, 12).toString("base64"));
    await part(open.id, "明天开会");
    const from = e.messages.length;
    await e.call("speechSocket", open.id, "close");
    assert.equal(await gray(), "明天开会");
    await e.page.clock.fastForward(1000);
    const next = await e.wait("speechOpen", () => true, { from });
    await connect(next.id);
    await part(next.id, "明天");
    assert.equal(await gray(), "明天开会");
    await part(next.id, "明天开会开会");
    assert.equal(await gray(), "明天开会开会");
    await part(next.id, "明天开会。");
    assert.equal(await gray(), "明天开会。");
  } finally {
    await e.close();
  }
});

await test("编辑器：preview 10 分钟稳定前缀、尾部回改、乱序与断线重连", () => replayDictation(startDictation, true));
await test("编辑器：10 分钟持续灰字、识别延迟与断线重连", () => replayDictation(startDictation));

await test("编辑器：听写（App 录音，灰字回显，定时写正文，停止时只识别最后没写进去的、整理后替换）", async () => {
  // 固定首个回显、写正文和停止的时序，避免机器繁忙时在停止前多触发一次回显。
  const { e, heard, tidied, open, speak, gray } = await startDictation({ virtualClock: true, keepAudioEncoder: true });
  // 实时识别连不上：灰字用整段识别回显
  await e.call("speechSocket", open.id, "close");
  await speak(13);
  await waitFor(async () => /^第\d+段$/.test(await gray()), "没有灰字回显");
  assert.match(await e.call("cmd", "text"), /^开头。结尾/, "灰字不写进笔记");
  // 不按停顿切句：到了时间才把新说的写成正文
  await speak(2);
  await waitFor(async () => /^开头。第\d+段结尾/.test(await e.call("cmd", "text")), "到时间没有写正文");
  await speak(5);
  // 浏览器能编 Opus 时送 Ogg Opus（小十几倍），不能时送 WAV
  const opus = await e.page.evaluate(() => typeof AudioEncoder !== "undefined");
  assert.ok(heard.every((h) => h.type === (opus ? "audio/ogg" : "audio/wav")), `交给 App 转发的是 ${opus ? "Ogg Opus" : "WAV"}：${heard.map((h) => h.type)}`);
  // 停止：只识别最后没写进去的那段（不把 2 秒全部重新识别），接上以后把这次听写的正文整理后替换
  const written = (await e.call("cmd", "text")).match(/^开头。(.*?)结尾/)[1];
  const before = heard.length;
  const stopAt = e.messages.length;
  await e.call("tool", "dictate");
  await e.wait("mic", (m) => m.on === false, { from: stopAt });
  // 点了停止：按钮马上变成「识别整理中」（灰色、不能点），结束后才恢复
  const busyAt = e.messages.findIndex((m, i) => i >= stopAt && m.type === "dictating");
  await e.wait("dictating", (m) => m.on === false && !m.busy, { from: stopAt });
  const states = e.messages.slice(stopAt).filter((m) => m.type === "dictating").map((m) => !!m.busy);
  assert.deepEqual(states, [true, false], `停止后的按钮状态：${JSON.stringify(states)}（${busyAt}）`);
  const tail = heard[before];
  assert.ok(tail && tail.bytes < 44 + 16000 * 2 * 2, `只识别最后一段：${tail?.bytes} 字节`);
  assert.equal(tidied.length, 1);
  assert.equal(tidied[0], `${written}第${before + 1}段`);
  assert.match(await e.call("cmd", "text"), new RegExp(`^开头。整理：${written}第${before + 1}段结尾`));
  assert.equal(await e.page.locator(".cm-dictating").count(), 0);
  // 原生打不开麦克风：提示原因
  const failAt = e.messages.length;
  await e.call("tool", "dictate");
  await e.wait("mic", (m) => m.on === true, { from: failAt });
  await e.call("micError", "没有麦克风权限");
  await e.wait("dictating", (m) => m.on === false && !m.busy, { from: failAt });
  await e.page.getByText("没有麦克风权限").waitFor();
  assert.deepEqual(e.errors, []);
  await e.close();
});

await test("编辑器：听写的灰字来自实时识别（App 转发），出字前先用回显，写进正文的部分从灰字里去掉", async () => {
  // 识别服务一律答「第1段」（回显、定时写正文都是），整段识别答「全文」
  let stopping = false;
  const { e, heard, tidied, open, speak, gray } = await startDictation({
    refreshMs: 3500, transcribe: () => ({ body: { text: stopping ? "全文" : "第1段" } }),
  });
  await e.call("speechSocket", open.id, "open");
  await e.call("speechSocket", open.id, "message", JSON.stringify({ type: "ready" }));
  await speak(5);
  // 声音原样（PCM16）交给 App 发出去
  const sent = await e.wait("speechSend", (m) => m.id === open.id && m.b64);
  assert.equal(Buffer.from(sent.b64, "base64").length, 3200);
  // 实时接口还没出字（要攒够一段）：灰字先用整段识别回显
  await waitFor(async () => (await gray()) === "第1段", "实时接口出字前没有回显灰字");
  await e.call("speechSocket", open.id, "message", JSON.stringify({ type: "delta", text: "第1" }));
  await e.call("speechSocket", open.id, "message", JSON.stringify({ type: "delta", text: "段，后面" }));
  await waitFor(async () => (await gray()) === "第1段，后面", "实时识别的文字没有显示成灰字");
  // 出字以后不再回显：之后的识别只有定时写正文
  const echoed = heard.length;
  // 到时间写正文（识别出「第1段」）：灰字里对上的部分去掉
  await speak(22);
  await waitFor(async () => /^开头。第1段结尾/.test(await e.call("cmd", "text")), "到时间没有写正文");
  await waitFor(async () => (await gray()) === "后面", "写进正文的部分没有从灰字里去掉");
  assert.equal(heard.length, echoed + 1, "出字以后还在回显");
  // 写正文以后又说了几句：停止时这段还没写进去
  await speak(3);
  // 停止：马上关掉实时识别（不等它把最后一点识别完）；最后一段识别完接上，整理后替换
  stopping = true;
  const stopAt = e.messages.length;
  await e.call("tool", "dictate");
  await e.wait("speechClose", (m) => m.id === open.id, { from: stopAt });
  await e.wait("dictating", (m) => m.on === false && !m.busy, { from: stopAt });
  assert.deepEqual(tidied, ["第1段全文"]);
  assert.match(await e.call("cmd", "text"), /^开头。整理：第1段全文结尾/);
  assert.deepEqual(e.errors, []);
  await e.close();
});

await test("编辑器：协商 Opus 后才压缩，两句尾音都在 commit 前发出", async () => {
  const { e, open } = await startDictation({ refreshMs: 60000 });
  try {
    await e.call("speechSocket", open.id, "open");
    await e.call("speechSocket", open.id, "message", JSON.stringify({ type: "ready", opus: true }));
    const pcm = data => e.call("pcm", data.toString("base64"));
    const start = e.messages.length;
    for (let i = 0; i < 2; i++) {
      await pcm(Buffer.alloc(16000, 12));
      await pcm(Buffer.alloc(16000));
    }
    const controls = () => e.messages.slice(start).filter(m => m.type === "speechSend");
    const isCommit = m => m.text === JSON.stringify({ type: "commit" });
    await waitFor(() => controls().filter(isCommit).length === 2, "没有发完两句");
    const packets = controls();
    if (await e.page.evaluate(() => typeof AudioEncoder !== "undefined")) {
      assert.equal(packets.shift().text, JSON.stringify({ type: "opus" }));
      let samples = 0, bytes = 0;
      for (const packet of packets) {
        if (isCommit(packet)) {
          assert.equal(samples, 16000, "分句时不能多发填充或丢尾音");
          assert.ok(bytes < 8000, "压缩后仍过大");
          samples = bytes = 0;
        } else {
          const b = Buffer.from(packet.b64, "base64");
          samples += b.readUInt16BE(0);
          bytes += b.length;
        }
      }
      assert.equal(samples, 0);
    } else {
      assert.equal(Buffer.from(packets[0].b64, "base64").length, 16000);
    }
    assert.deepEqual(e.errors, []);
  } finally { await e.close(); }
});

await test("编辑器：客户端没有 AudioEncoder 时即使服务器支持 Opus 也原样发送 PCM", async () => {
  const { e, open } = await startDictation({ virtualClock: true });
  try {
    await e.call("speechSocket", open.id, "open");
    await e.call("speechSocket", open.id, "message", JSON.stringify({ type: "ready", opus: true }));
    const pcm = Buffer.alloc(3200, 12).toString("base64");
    await e.call("pcm", pcm);
    const sent = await e.wait("speechSend", m => !!m.b64);
    assert.equal(sent.b64, pcm);
    assert.ok(!e.messages.some(m => m.text === JSON.stringify({ type: "opus" })));
  } finally { await e.close(); }
});

await test("编辑器：服务端解码失败时重连补发 PCM，不在原连接混发", async () => {
  const { e, open } = await startDictation({ refreshMs: 60000 });
  try {
    const ready = async id => {
      await e.call("speechSocket", id, "open");
      await e.call("speechSocket", id, "message", JSON.stringify({ type: "ready", opus: true }));
    };
    await ready(open.id);
    const pcm = Buffer.alloc(6400, 12).toString("base64");
    await e.call("pcm", pcm);
    const first = await e.wait("speechSend", m => m.id === open.id && m.b64);
    if (first.b64 === pcm) return; // 浏览器本身不支持 Opus
    const from = e.messages.length;
    await e.call("speechSocket", open.id, "message", JSON.stringify({ type: "error", message: "opus" }));
    const next = await e.wait("speechOpen", () => true, { from });
    await ready(next.id);
    const replay = await e.wait("speechSend", m => m.id === next.id && m.b64, { from });
    assert.equal(replay.b64, pcm);
    assert.ok(!e.messages.slice(from).some(m => m.text === JSON.stringify({ type: "opus" })));
    assert.deepEqual(e.errors, []);
  } finally { await e.close(); }
});

await test("编辑器：听写的实时识别只送说话的部分，一句说完（静音 500 ms）发 commit，再说话时接着送", async () => {
  const { e, open, speak } = await startDictation({ refreshMs: 60000 });
  await e.call("speechSocket", open.id, "open");
  await e.call("speechSocket", open.id, "message", JSON.stringify({ type: "ready" }));
  await speak(5);
  await e.wait("speechSend", (m) => m.id === open.id && m.b64);
  const quietAt = e.messages.length;
  await speak(9, false);
  await e.wait("speechSend", (m) => m.id === open.id && m.text === JSON.stringify({ type: "commit" }), { from: quietAt });
  // 说完以后的静音不送
  const afterCommit = e.messages.length;
  await speak(5, false);
  assert.equal(e.messages.slice(afterCommit).filter((m) => m.type === "speechSend").length, 0, "静音时还在送");
  // 再说话：接着送（开头补上前面一点）
  await speak(3);
  const again = await e.wait("speechSend", (m) => m.id === open.id && m.b64, { from: afterCommit });
  assert.ok(Buffer.from(again.b64, "base64").length >= 3200 * 3, "开头没有补上前面的声音");
  assert.deepEqual(e.errors, []);
  await e.close();
});

await test("编辑器：听写的实时识别开头说认 partial；partial 按句覆盖灰字（识别服务回头改字、改标点）", async () => {
  const { e, open, speak, gray } = await startDictation({ refreshMs: 60000 });
  const openedAt = e.messages.length;
  await e.call("speechSocket", open.id, "open");
  const hello = await e.wait("speechSend", (m) => m.id === open.id && m.text, { from: openedAt });
  assert.equal(hello.text, JSON.stringify({ type: "hello", partial: true }), "连上后第一条不是 hello");
  await e.call("speechSocket", open.id, "message", JSON.stringify({ type: "ready", mode: "rolling" }));
  await speak(3);
  const part = (sentence, text) => e.call("speechSocket", open.id, "message", JSON.stringify({ type: "partial", sentence, text }));
  await part(0, "大江东去，浪淘尽，千古。");
  await waitFor(async () => (await gray()) === "大江东去，浪淘尽，千古。", "partial 没有显示成灰字");
  // 同一句的新全文：整句覆盖（去掉了块尾的句号）
  await part(0, "大江东去，浪淘尽，千古风流人物。");
  await waitFor(async () => (await gray()) === "大江东去，浪淘尽，千古风流人物。", "partial 没有覆盖这一句");
  // 下一句接在后面；前一句再改也跟着变
  await part(1, "故垒西边。");
  await waitFor(async () => (await gray()) === "大江东去，浪淘尽，千古风流人物。故垒西边。", "下一句没有接上");
  await part(1, "故垒西边，人道是。");
  await waitFor(async () => (await gray()) === "大江东去，浪淘尽，千古风流人物。故垒西边，人道是。", "下一句没有覆盖");
  assert.deepEqual(e.errors, []);
  await e.close();
});

await test("编辑器：说完一句（停顿）且说了一半时间以上就写正文，写进去的那几句（按 commit 数）不再显示成灰字", async () => {
  const { e, open, speak, gray } = await startDictation({ refreshMs: 4000 });
  await e.call("speechSocket", open.id, "open");
  await e.call("speechSocket", open.id, "message", JSON.stringify({ type: "ready", mode: "rolling" }));
  const part = (sentence, text) => e.call("speechSocket", open.id, "message", JSON.stringify({ type: "partial", sentence, text }));
  await speak(5);
  await part(0, "第一句");
  await waitFor(async () => (await gray()) === "第一句", "partial 没有显示成灰字");
  await speak(20);
  const quietAt = e.messages.length;
  await speak(8, false); // 停顿：一句说完
  await e.wait("speechSend", (m) => m.id === open.id && m.text === JSON.stringify({ type: "commit" }), { from: quietAt });
  await part(0, "第一句。");
  // 说了 2 秒（一半时间）以上又刚说完一句：不等 4 秒，写到这句结尾
  await waitFor(async () => /^开头。第\d+段结尾/.test(await e.call("cmd", "text")), "说完一句没有写正文");
  await waitFor(async () => (await gray()) === "", "写进正文的那句还显示成灰字");
  await speak(3);
  await part(1, "第二句");
  await waitFor(async () => (await gray()) === "第二句", "下一句的灰字没有显示");
  assert.deepEqual(e.errors, []);
  await e.close();
});

await test("编辑器：静音切点早于实时句尾，保留未写入的灰字且下一句不重复", async () => {
  const body = "他们的两个孩子和四岁的。";
  const { e, open, gray } = await startDictation({
    refreshMs: 3000, virtualClock: true, transcribe: () => ({ body: { text: body } }),
  });
  try {
    const send = (msg) => e.call("speechSocket", open.id, "message", JSON.stringify(msg));
    await e.call("speechSocket", open.id, "open");
    await send({ type: "ready", mode: "rolling" });
    const pcm = Buffer.alloc(32000 * 3, 12);
    pcm.fill(0, 32000 * 2, 32000 * 2.05);
    await e.call("pcm", pcm.toString("base64"));
    await send({ type: "partial", sentence: 0, text: "他们的两个孩子和4岁的路易斯。" });
    await e.page.clock.fastForward(3000);
    await waitFor(async () => (await e.call("cmd", "text")).includes(body), "未写正文");
    assert.equal(await gray(), "路易斯。");
    await send({ type: "partial", sentence: 1, text: "路易斯和妹妹。" });
    assert.equal(await gray(), "路易斯和妹妹。");
  } finally {
    await e.close();
  }
});

await test("编辑器：一直没停顿，到了时间照样写正文，同时让实时接口在这里结束一句", async () => {
  const { e, open, speak } = await startDictation({ refreshMs: 3000 });
  await e.call("speechSocket", open.id, "open");
  await e.call("speechSocket", open.id, "message", JSON.stringify({ type: "ready", mode: "rolling" }));
  const from = e.messages.length;
  await speak(40); // 一直在说
  assert.match(await e.call("cmd", "text"), /^开头。第\d+段/, "到时间没有写正文");
  assert.ok(e.messages.slice(from).some((m) => m.type === "speechSend" && m.text === JSON.stringify({ type: "commit" })), "没有让实时接口结束一句");
  assert.deepEqual(e.errors, []);
  await e.close();
});

await test("编辑器：听写期间改过正文，停止时不整段替换，只接上没写进去的", async () => {
  const { e, tidied, open, speak } = await startDictation();
  await e.call("speechSocket", open.id, "close");
  await speak(20);
  await waitFor(async () => /^开头。第\d+段/.test(await e.call("cmd", "text")), "到时间没有写正文");
  // 在第一段中间改字。慢机器上说话和停止之间可能触发额外的定时写入。
  const beforeEdit = await e.call("cmd", "text");
  const at = beforeEdit.indexOf("段");
  await e.call("cmd", "cursor", at);
  await e.page.keyboard.insertText("改");
  await speak(5);
  const stopAt = e.messages.length;
  await e.call("tool", "dictate");
  await e.wait("dictating", (m) => m.on === false && !m.busy, { from: stopAt });
  assert.equal(tidied.length, 0);
  const text = await e.call("cmd", "text");
  assert.match(text.trimEnd(), /^开头。第\d+改段(?:第\d+段)+结尾$/, text);
  const edited = beforeEdit.slice(0, at) + "改" + beforeEdit.slice(at);
  assert.ok(text.startsWith(edited.slice(0, edited.indexOf("结尾"))), text);
  // 灰字预览也会占用识别序号，正文允许跳号，但不能重复或倒序。
  const seq = [...text.matchAll(/第(\d+)/g)].map(m => Number(m[1]));
  assert.ok(seq.every((n, i) => !i || n > seq[i - 1]), text);
  assert.deepEqual(e.errors, []);
  await e.close();
});

await test("编辑器：听写的识别临时出错不提示、下次一起识别；停止时识别服务一直出错，把实时识别的灰字写进正文", async () => {
  let failing = false;
  const fail = { status: 502, body: { error: "error code: 502" } };
  // 第 1 次（定时写正文）网关出错；停止后一直出错
  const { e, heard, tidied, open, speak, gray } = await startDictation({ refreshMs: 1500, transcribe: (n) => (n === 1 || failing ? fail : null) });
  await e.call("speechSocket", open.id, "open");
  await e.call("speechSocket", open.id, "message", JSON.stringify({ type: "ready" }));
  await speak(18);
  // 第一次定时写正文失败：不提示，下一次连同这段一起识别
  await waitFor(async () => heard.length >= 2, "第一次失败后没有再识别");
  await waitFor(async () => /^开头。第2段结尾/.test(await e.call("cmd", "text")), "失败的那段没有在下一次写进正文");
  assert.ok(heard[1].bytes > heard[0].bytes, "下一次应该连同失败的那段一起识别");
  assert.equal(await e.page.getByText("error code: 502").count(), 0, "临时的错误不提示");
  // 实时识别的灰字（还没写进正文的部分）
  await e.call("speechSocket", open.id, "message", JSON.stringify({ type: "delta", text: "第2段，最后几句" }));
  await waitFor(async () => (await gray()) === "最后几句", "灰字不对");
  await speak(3);
  failing = true;
  const before = heard.length;
  const stopAt = e.messages.length;
  await e.call("tool", "dictate");
  await e.wait("dictating", (m) => m.on === false && !m.busy, { from: stopAt, timeout: 30000 });
  assert.ok(heard.length - before >= 3, `重试了：${heard.length - before} 次`);
  assert.equal(tidied.length, 0);
  assert.match(await e.call("cmd", "text"), /^开头。第2段最后几句结尾/, "灰字没有写进正文");
  await e.page.getByText(/最后一段用了灰字/).waitFor();
  assert.deepEqual(e.errors, []);
  await e.close();
});

await test("编辑器：Mac 上顶上显示编辑栏（含听写，⇧⌘D 也能开关），右键菜单只在页面上选中了文字时加格式项", async () => {
  const v = vault({ "a.md": "第一行\n" });
  const e = await openEmbed(browser, server.origin, "editor", { api: v.api });
  await e.call("open", { note: noteMeta("a.md"), notes: v.metas() });
  await e.wait("loaded");
  assert.equal(await e.page.locator(".embed-format-bar").count(), 0, "默认不显示（iPhone、iPad 用键盘上方原生的一排）");
  await e.call("bar", true);
  await e.page.waitForSelector(".embed-format-bar .format-bar");
  // 点标题菜单的二级标题
  await e.call("cmd", "cursor", 1);
  await e.page.click(".embed-format-bar .fb-menu-wrap .icon-btn");
  await e.page.click(".fb-menu-item.h2");
  assert.equal(await e.call("cmd", "text"), "## 第一行\n");
  // 听写按钮：App 录音
  let from = e.messages.length;
  await e.page.click(".embed-format-bar .fb-dictate");
  await e.wait("mic", (m) => m.on === true, { from });
  await e.wait("dictating", (m) => m.on === true, { from });
  await e.page.waitForSelector(".embed-format-bar .fb-dictate.dictate-on");
  from = e.messages.length;
  await e.page.keyboard.press("Meta+Shift+D");
  await e.wait("dictating", (m) => m.on === false && !m.busy, { from });
  await e.page.waitForSelector(".embed-format-bar .fb-dictate:not(.dictate-on)");
  // 只读时不显示
  await e.call("readOnly", true);
  await waitFor(async () => (await e.page.locator(".embed-format-bar").count()) === 0, "只读时还显示编辑栏");
  await e.call("readOnly", false);
  // 页面上的选区
  from = e.messages.length;
  await e.call("cmd", "select", 3, 6);
  await e.page.locator(".cm-content").focus();
  await e.call("cmd", "select", 3, 6);
  await e.wait("domSelected", (m) => m.on === true, { from });
  from = e.messages.length;
  await e.call("cmd", "select", 6, 6);
  await e.wait("domSelected", (m) => m.on === false, { from });
  await e.close();
});

await test("编辑器：字号用 App 给的正文字号（无衬线也一样）", async () => {
  const v = vault({ "a.md": "正文\n" });
  const e = await openNote(v, "a.md");
  for (const reading of ["serif", "sans"]) {
    await e.call("look", { theme: "light", reading, fontSize: 19 });
    assert.equal(await e.page.$eval(".cm-editor", (el) => getComputedStyle(el).fontSize), "19px", reading);
  }
  await e.close();
});

await test("编辑器：只读、换篇、[[链接]] 和标签交给 App", async () => {
  const v = vault({ "a.md": "甲 [[b]] #标签一\n", "b.md": "乙\n" });
  const e = await openNote(v, "a.md", { readOnly: true });
  assert.equal(await e.page.locator(".cm-content").getAttribute("contenteditable"), "false");
  await e.page.locator(".cm-content a, .cm-content .cm-wikilink, .cm-content [data-wikilink]").first().click();
  assert.equal((await e.wait("open")).target, "b");
  // 换一篇：新的一篇准备好才换上来
  const from = e.messages.length;
  await e.call("open", { note: noteMeta("b.md"), notes: v.metas() });
  await e.wait("loaded", () => true, { from });
  await e.page.waitForFunction(() => window.ardelva.cmd("text") === "乙\n");
  await e.call("readOnly", false);
  await e.page.waitForFunction(() => document.querySelector(".cm-content")?.getAttribute("contenteditable") === "true");
  // 再打开正在显示的同一篇（App 从链接、别的页面回来）：也要马上回「loaded」，不然 App 把编辑器藏着等 0.8 秒的兜底
  const again = e.messages.length;
  await e.call("open", { note: noteMeta("b.md"), notes: v.metas() });
  await e.wait("loaded", () => true, { from: again, timeout: 500 });
  assert.equal(await e.page.evaluate(() => window.ardelva.cmd("text")), "乙\n");
  await e.close();
});

await test("编辑器：查询块的结果由 App 算，粘贴的图片交给 App 存", async () => {
  const v = vault({ "a.md": "待办：\n\n```tasks\nnot done\n```\n\n结尾\n", "清单.md": "" });
  const e = await openNote(v, "a.md");
  await e.wait("api", (m) => m.path === "/embed/query");
  await e.page.waitForSelector(".embed-query li");
  assert.match(await e.page.textContent(".embed-query"), /买菜/);
  await e.page.locator(".embed-query a", { hasText: "清单" }).click();
  assert.equal((await e.wait("open")).target, "清单");
  // 查询块整块不进原文（点结果、方向键都不会）：「原文」按钮把光标放进去，露出查询条件可以改
  await e.page.locator(".cm-query-raw").click();
  await e.page.waitForFunction(() => [...document.querySelectorAll(".cm-line")].some((l) => l.textContent === "```tasks"));
  assert.equal(await e.page.locator(".embed-query").count(), 0);
  // 粘贴图片
  await e.call("cmd", "cursor", 3);
  await e.page.evaluate((b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], "shot.png", { type: "image/png" }));
    document.querySelector(".cm-content").dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, PNG.toString("base64"));
  await e.wait("api", (m) => m.path.startsWith("/notes/attach"));
  await e.page.waitForFunction(() => window.ardelva.cmd("text").includes("粘贴的图.png"));
  assert.equal(v.saved.find((s) => s.attach)?.bytes, PNG.length);
  await e.close();
});

// MARK: 表格页

await test("表格页：列表和表格内容都向 App 要（App 转给服务器），跳出表格交给 App", async () => {
  const table = {
    id: "t1", name: "客户", description: "", rev: 1, seq: 1, created: 1, mtime: 1, rows: 2,
    columns: [{ id: "c1", name: "名称", type: "text" }, { id: "c2", name: "金额", type: "number" }],
    views: [{ id: "v1", name: "全部", filters: [], sorts: [], hidden: [] }],
  };
  const asked = [];
  let sug = [
    { id: "s1", action: "add", rowId: null, rowTitle: "", missing: false, fields: [{ id: "c1", name: "名称", old: "", value: "丙公司" }, { id: "c2", name: "金额", old: "", value: "320" }], reason: "用户说新签了丙公司", source: "周会", ts: Date.now() - 60_000 },
    { id: "s2", action: "update", rowId: "r1", rowTitle: "甲公司", missing: false, fields: [{ id: "c2", name: "金额", old: "100", value: "180" }], reason: "合同金额改了", source: "周会", ts: Date.now() - 60_000 },
  ];
  let logs = [
    { n: 3, rowId: "r1", ts: Date.now() - 3_600_000, action: "update", actor: "assistant", title: "甲公司", fields: [{ id: "c2", name: "金额", old: "80", value: "100" }], undone: false, restorable: true },
    { n: 2, rowId: "r9", ts: Date.now() - 7_200_000, action: "delete", actor: "user", title: "丁公司", fields: [{ id: "c1", name: "名称", old: "丁公司", value: "" }, { id: "c2", name: "金额", old: "40", value: "" }], undone: false, restorable: true },
    { n: 1, rowId: "r1", ts: Date.now() - 86_400_000, action: "add", actor: "import", title: "甲公司", fields: [{ id: "c1", name: "名称", old: "", value: "甲公司" }], undone: false, restorable: true },
  ];
  const shot = async (page, name) => { if (process.env.EMBED_SHOTS) await page.screenshot({ path: `${process.env.EMBED_SHOTS}/${name}.png` }); };
  const e = await openEmbed(browser, server.origin, "tables", {
    viewport: { width: 1024, height: 768 },
    api: (method, path, body) => {
      asked.push(`${method} ${path}`);
      if (method === "GET" && (path === "/tables?directory=1" || path === "/tables?active=1")) {
        const { id, name, description, mtime, rows, columns } = table;
        const summary = { id, name, description, mtime, rows, columnCount: columns.length };
        return { body: { tables: [path === "/tables?directory=1" ? summary : table], trash: [], seq: 1, suggestions: sug.length ? { t1: sug.length } : {} } };
      }
      if (method === "GET" && path === "/tables/t1/suggestions") return { body: { suggestions: sug } };
      if (method === "POST" && path === "/tables/t1/suggestions/s1/accept") { sug = sug.filter((x) => x.id !== "s1"); return { body: { row: {} } }; }
      if (method === "POST" && path === "/tables/t1/suggestions/s2/reject") { sug = sug.filter((x) => x.id !== "s2"); return { body: { ok: true } }; }
      if (method === "GET" && path.startsWith("/tables/t1/history")) return { body: { entries: logs, more: false } };
      if (method === "POST" && path === "/tables/t1/history/3/restore") { logs = logs.map((l) => (l.n === 3 ? { ...l, undone: true, restorable: false } : l)); return { body: { ok: true, rowId: "r1" } }; }
      if (path === "/tables/_selected") return { body: { ids: ["t1"], seq: 1 } };
      if (method === "GET" && path === "/tables/t1") return { body: table };
      if (method === "POST" && path === "/tables/t1/query") {
        const row = (id, c1, c2) => ({ id, rev: 1, seq: 1, created: 1, mtime: 1, values: { c1, c2 }, links: {} });
        return { body: { seq: 1, total: 2, rows: [row("r1", "甲公司", 100), row("r2", "乙公司", 250)] } };
      }
    },
  });
  await e.page.waitForFunction(() => document.body.innerText.includes("客户"));
  assert.ok(asked.includes("GET /tables?directory=1"));
  assert.match(await e.page.locator(".dt-home-row").innerText(), /2 列/);
  await e.call("go", "/tables/t1");
  await e.wait("api", (m) => m.path.startsWith("/tables/t1"));
  assert.ok(asked.includes("GET /tables?active=1"));
  await e.page.waitForFunction(() => document.body.innerText.includes("甲公司") && document.body.innerText.includes("250"), null, { timeout: 10_000 });
  // 助理的记录建议：显示在表格上方，接受 / 忽略后消失
  await e.page.getByText("助理建议 2 条记录").waitFor();
  assert.match(await e.page.locator(".dt-sug").innerText(), /丙公司[\s\S]*320[\s\S]*100[\s\S]*→[\s\S]*180/);
  await shot(e.page, "suggestions");
  await e.page.locator(".dt-sug-item").first().getByRole("button", { name: "接受" }).click();
  await e.wait("api", (m) => m.path === "/tables/t1/suggestions/s1/accept");
  await e.page.getByText("助理建议 1 条记录").waitFor();
  await e.page.locator(".dt-sug-item").first().getByRole("button", { name: "忽略" }).click();
  await e.page.locator(".dt-sug").waitFor({ state: "detached" });
  await e.page.getByRole("button", { name: "更多" }).click();
  await e.page.getByText("让助理添加行…", { exact: true }).click();
  const adding = await e.wait("agent", (m) => !!m.addPrompt);
  assert.match(adding.addPrompt, /table_insert/);
  assert.equal(adding.id, "t1");
  assert.deepEqual(adding.rows, []);
  await e.page.getByRole("button", { name: "更多" }).click();
  await e.page.getByText("链接分享", { exact: true }).click();
  await e.wait("shareTable", (m) => m.source === "t1:v1");

  // 修改记录：更多 → 修改记录；恢复一条
  await e.page.getByRole("button", { name: "更多" }).click();
  await e.page.getByText("修改记录", { exact: true }).click();
  await e.page.locator(".dt-log-item").nth(2).waitFor();
  assert.match(await e.page.locator(".dt-log-item").first().innerText(), /修改[\s\S]*甲公司[\s\S]*助理[\s\S]*80[\s\S]*→[\s\S]*100/);
  assert.match(await e.page.locator(".dt-log-item").nth(1).innerText(), /删除[\s\S]*丁公司/);
  await shot(e.page, "history");
  await e.page.locator(".dt-log-item").first().getByRole("button", { name: "恢复" }).click();
  await e.wait("api", (m) => m.path === "/tables/t1/history/3/restore");
  await e.page.locator(".dt-log-item.undone").waitFor();
  await e.page.keyboard.press("Escape");
  await e.page.locator(".dt-crumb-back").click();
  await e.wait("nav", (m) => m.href === "/notes?tab=tables");
  assert.deepEqual(e.errors, []);
  await e.close();
});

await browser.close();
await server.close();
if (failed) { console.error(`[embed] ${failed} 项没通过`); process.exit(1); }
log("全部通过");
