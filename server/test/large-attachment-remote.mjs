// 网页个人知识库不下载大附件（personalSync 的 REMOTE_OVER，8 MB）：只在本机登记，内容留在服务器。
// 文件列表里照样有它；打开时带着那一版的 hash 向服务器要；断网时说明原因；改名照常同步，不会被当成本机删了。
import assert from "node:assert/strict";
import { startDevServer, launchBrowser } from "./embed/host.mjs";

const dev = await startDevServer(19256, "large-remote", {}, "PERSONAL_STORAGE=sync\n");
const browser = await launchBrowser();
const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1280, height: 800 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
const big = new Uint8Array(9 * 1024 * 1024).map((_, i) => i % 251);
const put = async (path, body, type) => {
  const res = await fetch(`${dev.base}/api/notes/blob?path=${encodeURIComponent(path)}&baseRev=0`, {
    method: "PUT", headers: { authorization: `Bearer ${dev.token}`, "content-type": type }, body,
  });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return JSON.parse(text).note;
};
try {
  await dev.api("PUT", "/notes/file", { path: "资料/说明.md", baseRev: 0, content: "# 说明\n\n[录屏](录屏.mp4)\n" });
  await put("资料/图.png", new Uint8Array([137, 80, 78, 71, 1, 2, 3]), "image/png");
  const video = await put("资料/录屏.mp4", big, "video/mp4");
  const deck = await put("资料/演示.pptx", big, "application/vnd.openxmlformats-officedocument.presentationml.presentation");

  const raw = [];
  let offline = false, lastURL;
  await page.route(/\/api\/notes\/raw\?/, (route) => {
    const u = new URL(route.request().url());
    raw.push(u.searchParams.get("id"));
    if (u.searchParams.get("id") === video.id) lastURL = u;
    return offline ? route.abort("internetdisconnected") : route.continue();
  });
  await page.goto(dev.base + "/notes");
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await page.getByRole("button", { name: "进入", exact: true }).click();
  await page.locator(".notes-home").getByText("资料", { exact: true }).waitFor({ timeout: 30000 });

  const local = (expr, arg) => page.evaluate(async ([expr, arg]) => {
    const { api, libraryFetch, auth } = await import("/web/lib/api.ts");
    return new Function("api", "libraryFetch", "auth", "arg", `return (async () => { ${expr} })()`)(api, libraryFetch, auth, arg);
  }, [expr, arg]);
  const listed = () => local(`return JSON.stringify(await api("GET", "/notes"));`);
  let list;
  for (let i = 0; i < 60; i++) {
    list = await listed();
    if (list.includes("资料/图.png") && list.includes("资料/录屏.mp4")) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.ok(list.includes("资料/录屏.mp4"), "大附件在本机列表里");
  assert.ok(list.includes("资料/图.png"), "小附件照常下载");
  assert.ok(!raw.includes(video.id), "同步时没有下载大附件");

  // 打开：向服务器要那一版
  const read = (range) => local(`
    const h = new Headers(); auth.headers(h);
    if (arg.range) h.set("range", arg.range);
    const res = await libraryFetch("/notes/raw?id=" + encodeURIComponent(arg.id), { headers: h });
    const buf = new Uint8Array(await res.arrayBuffer());
    return { status: res.status, size: buf.length, head: [...buf.slice(0, 4)], text: buf.length < 500 ? new TextDecoder().decode(buf) : "" };
  `, { id: video.id, range });
  const whole = await read();
  assert.equal(whole.status, 200, whole.text);
  assert.equal(whole.size, big.length);
  assert.deepEqual(whole.head, [0, 1, 2, 3]);
  assert.ok(raw.includes(video.id), "打开时才向服务器要");
  // 地址带 v=那一版的 hash：服务器给长期缓存，浏览器再打开不用重新下载
  assert.equal(lastURL.searchParams.get("v"), video.hash);
  const cached = await fetch(dev.base + "/api" + lastURL.pathname.replace(/^\/api/, "") + lastURL.search, { headers: { authorization: `Bearer ${dev.token}`, range: "bytes=0-3" } });
  assert.match(cached.headers.get("cache-control") ?? "", /immutable/);
  // 整份取过一次就进了缓存：再读（整份、按范围）不再向服务器要
  const count = () => raw.filter((id) => id === video.id).length;
  const fetched = count();
  assert.equal((await read()).size, big.length);
  assert.equal(count(), fetched, "第二次打开来自缓存");
  const part = await read("bytes=251-254");
  assert.equal(part.status, 206);
  assert.deepEqual(part.head, [0, 1, 2, 3], "按范围读");

  // 文档预览要整份下载：限速后打开，看得到「正在从服务器下载 x / 9.0 MB」
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: 1024 * 1024, uploadThroughput: -1 });
  await page.goto(dev.base + "/notes/" + deck.id);
  const status = page.locator(".doc-opening");
  await status.filter({ hasText: /正在从服务器下载 .+ \/ 9\.0 MB/ }).waitFor({ timeout: 30000 });
  const seen = [];
  for (let i = 0; i < 40; i++) {
    const t = await status.innerText().catch(() => "");
    if (!t.includes("从服务器下载")) break;
    seen.push(t);
    await page.waitForTimeout(250);
  }
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  assert.ok(new Set(seen).size >= 2, "进度在变：" + JSON.stringify([...new Set(seen)].slice(0, 5)));

  // 附件页面：能打开，不显示「已存至本机」这类保存状态（内容只在服务器上）
  await page.goto(dev.base + "/notes/" + video.id);
  await page.getByText("录屏.mp4").first().waitFor();
  assert.equal(await page.locator(".save-badge").count(), 0, "附件页面不显示保存状态");

  // 断网：说明要联网
  offline = true;
  assert.equal((await read()).size, big.length, "缓存过的断网也能打开");
  await page.evaluate(async () => { for (const k of await caches.keys()) await caches.delete(k); });
  await assert.rejects(read(), /联网后才能打开/, "没缓存、断网时说明要联网");
  offline = false;

  // 改名：照常同步，服务器上的文件还在、内容不变
  const meta = JSON.parse(list).notes?.find?.((n) => n.path === "资料/录屏.mp4") ?? video;
  await local(`await api("POST", "/notes/move", { id: arg.id, from: "资料/录屏.mp4", baseRev: arg.rev, to: "资料/录屏-改名.mp4" });`, { id: meta.id, rev: meta.rev });
  let server;
  for (let i = 0; i < 60; i++) {
    server = await dev.api("GET", "/notes/file?id=" + encodeURIComponent(video.id)).catch(() => null);
    if (server?.note?.path === "资料/录屏-改名.mp4") break;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.equal(server?.note?.path, "资料/录屏-改名.mp4", "改名同步到服务器");
  assert.equal(server.note.hash, video.hash, "服务器上的内容没变");
  assert.equal((await read()).size, big.length, "改名后照样能打开");

  // 服务器上删了：同步后浏览器缓存里那一份也清掉
  const cachedKeys = () => page.evaluate(async () => {
    const out = [];
    for (const name of await caches.keys()) for (const r of await (await caches.open(name)).keys()) out.push(new URL(r.url).pathname);
    return out;
  });
  assert.ok((await cachedKeys()).some((k) => k.includes(video.id)), "打开过的在缓存里");
  const latest = (await dev.api("GET", "/notes/file?id=" + encodeURIComponent(video.id))).note;
  await dev.api("DELETE", "/notes/file?id=" + encodeURIComponent(video.id) + "&baseRev=" + latest.rev);
  await page.goto(dev.base + "/notes");
  let left;
  for (let i = 0; i < 60; i++) {
    left = (await cachedKeys()).filter((k) => k.includes(video.id));
    if (!left.length) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.deepEqual(left, [], "删除后缓存清掉");
  assert.deepEqual(errors, []);
  console.log("large-attachment-remote: 大附件只登记不下载、打开时向服务器要并缓存、断网说明原因、改名照常同步 OK");
} finally {
  await browser.close();
  dev.stop();
}
