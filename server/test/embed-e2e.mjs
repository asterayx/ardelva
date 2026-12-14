// App 内置网页（阅读器、笔记编辑器、表格）的端到端测试：不需要 Mac 和模拟器。
// 用浏览器打开构建产物（Ardelva/Resources/WebEmbed），测试顶替 App 那一侧（test/embed/host.mjs）：
// 收网页发来的消息、回答 /api/… 请求、调 window.ardelva 上的方法，检查网页显示和发回来的东西。
// 用法：npm run embed:build && node test/embed-e2e.mjs
import assert from "node:assert/strict";
import { launchBrowser, openEmbed, startEmbedServer } from "./embed/host.mjs";

const log = (...a) => console.log("[embed]", ...a);
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");

const server = await startEmbedServer({ "/api/notes/raw": { type: "image/png", body: PNG } });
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

/// 听写测试共用：笔记、假的识别服务（按调用次数给「第N段」，整理加上「整理：」）、开始听写
async function startDictation({ refreshMs = 1500, transcribe } = {}) {
  const v = vault({ "a.md": "开头。结尾\n" });
  const heard = [];
  const tidied = [];
  const api = (method, path, body, base64, type) => {
    if (method === "POST" && path === "/speech/transcribe") {
      heard.push({ bytes: Buffer.from(base64, "base64").length, type });
      return transcribe?.(heard.length) ?? { body: { text: `第${heard.length}段` } };
    }
    if (method === "POST" && path === "/speech/tidy") { tidied.push(body.text); return { body: { text: `整理：${body.text}` } }; }
    return v.api(method, path, body, base64);
  };
  const e = await openEmbed(browser, server.origin, "editor", { api });
  await e.call("open", { note: noteMeta("a.md"), notes: v.metas() });
  await e.wait("loaded");
  await e.page.waitForSelector(".cm-content");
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
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const gray = () => e.page.locator(".cm-dictating-text").textContent().catch(() => "");
  return { e, heard, tidied, open, speak, gray };
}

await test("编辑器：听写（App 录音，灰字回显，定时写正文，停止时整段识别、整理后替换）", async () => {
  const { e, heard, tidied, open, speak, gray } = await startDictation();
  // 实时识别连不上：灰字用整段识别回显
  await e.call("speechSocket", open.id, "close");
  await speak(8);
  await waitFor(async () => /^第\d+段$/.test(await gray()), "没有灰字回显");
  assert.match(await e.call("cmd", "text"), /^开头。结尾/, "灰字不写进笔记");
  // 不按停顿切句：到了时间才把新说的写成正文
  await speak(12);
  await waitFor(async () => /^开头。第\d+段结尾/.test(await e.call("cmd", "text")), "到时间没有写正文");
  assert.ok(heard.every((h) => h.type === "audio/wav"), "交给 App 转发的是 WAV");
  // 停止：整段录音（2 秒）重新识别一次，整理后替换这次听写写进去的正文
  const before = heard.length;
  const stopAt = e.messages.length;
  await e.call("tool", "dictate");
  await e.wait("mic", (m) => m.on === false, { from: stopAt });
  await e.wait("dictating", (m) => m.on === false, { from: stopAt });
  const full = heard[before];
  assert.ok(full && full.bytes >= 44 + 16000 * 2 * 2, `整段录音：${full?.bytes} 字节`);
  assert.equal(tidied.length, 1);
  assert.equal(tidied[0], `第${before + 1}段`);
  assert.match(await e.call("cmd", "text"), new RegExp(`^开头。整理：第${before + 1}段结尾`));
  assert.equal(await e.page.locator(".cm-dictating").count(), 0);
  // 原生打不开麦克风：提示原因
  const failAt = e.messages.length;
  await e.call("tool", "dictate");
  await e.wait("mic", (m) => m.on === true, { from: failAt });
  await e.call("micError", "没有麦克风权限");
  await e.wait("dictating", (m) => m.on === false, { from: failAt });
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
  // 停止：告诉实时接口说完了；整段重新识别、整理后替换
  stopping = true;
  const stopAt = e.messages.length;
  await e.call("tool", "dictate");
  await e.wait("speechSend", (m) => m.id === open.id && m.text === JSON.stringify({ type: "end" }), { from: stopAt });
  await e.wait("dictating", (m) => m.on === false, { from: stopAt });
  assert.deepEqual(tidied, ["全文"]);
  assert.match(await e.call("cmd", "text"), /^开头。整理：全文结尾/);
  assert.deepEqual(e.errors, []);
  await e.close();
});

await test("编辑器：听写期间改过正文，停止时不整段替换，只接上没写进去的", async () => {
  const { e, tidied, open, speak } = await startDictation();
  await e.call("speechSocket", open.id, "close");
  await speak(20);
  await waitFor(async () => /^开头。第\d+段结尾/.test(await e.call("cmd", "text")), "到时间没有写正文");
  // 用户在听写写进去的正文中间改了字
  const at = (await e.call("cmd", "text")).indexOf("段");
  await e.call("cmd", "cursor", at);
  await e.page.keyboard.insertText("改");
  await speak(5);
  const stopAt = e.messages.length;
  await e.call("tool", "dictate");
  await e.wait("dictating", (m) => m.on === false, { from: stopAt });
  assert.equal(tidied.length, 0);
  const text = await e.call("cmd", "text");
  assert.match(text, /^开头。第\d+改段第\d+段结尾/, text);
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
  await e.wait("dictating", (m) => m.on === false, { from: stopAt, timeout: 30000 });
  assert.ok(heard.length - before >= 6, `重试了：${heard.length - before} 次`);
  assert.equal(tidied.length, 0);
  assert.match(await e.call("cmd", "text"), /^开头。第2段最后几句结尾/, "灰字没有写进正文");
  await e.page.getByText(/最后一段用了灰字/).waitFor();
  assert.deepEqual(e.errors, []);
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
      asked.push(`${method} ${path.split("?")[0]}`);
      if (method === "GET" && path === "/tables") return { body: { tables: [table], trash: [], seq: 1, suggestions: sug.length ? { t1: sug.length } : {} } };
      if (method === "GET" && path === "/tables/t1/suggestions") return { body: { suggestions: sug } };
      if (method === "POST" && path === "/tables/t1/suggestions/s1/accept") { sug = sug.filter((x) => x.id !== "s1"); return { body: { row: {} } }; }
      if (method === "POST" && path === "/tables/t1/suggestions/s2/reject") { sug = sug.filter((x) => x.id !== "s2"); return { body: { ok: true } }; }
      if (method === "GET" && path.startsWith("/tables/t1/history")) return { body: { entries: logs, more: false } };
      if (method === "POST" && path === "/tables/t1/history/3/restore") { logs = logs.map((l) => (l.n === 3 ? { ...l, undone: true, restorable: false } : l)); return { body: { ok: true, rowId: "r1" } }; }
      if (method === "GET" && path === "/tables/t1") return { body: table };
      if (method === "POST" && path === "/tables/t1/query") {
        const row = (id, c1, c2) => ({ id, rev: 1, seq: 1, created: 1, mtime: 1, values: { c1, c2 }, links: {} });
        return { body: { total: 2, rows: [row("r1", "甲公司", 100), row("r2", "乙公司", 250)] } };
      }
    },
  });
  await e.page.waitForFunction(() => document.body.innerText.includes("客户"));
  assert.ok(asked.includes("GET /tables"));
  await e.call("go", "/tables/t1");
  await e.wait("api", (m) => m.path.startsWith("/tables/t1"));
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
  assert.deepEqual(e.errors, []);
  await e.close();
});

await browser.close();
await server.close();
if (failed) { console.error(`[embed] ${failed} 项没通过`); process.exit(1); }
log("全部通过");
