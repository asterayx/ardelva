// 不访问麦克风和外部识别服务。合成 PCM 经过浏览器里的采集、切段、编码和重传队列。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chromium } from "playwright";
import { startDevServer, waitUntil } from "./embed/host.mjs";

const dev = await startDevServer(18789, "alice-token", { "bob-token": "bob" });
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const ctx = await browser.newContext({ locale: "zh-CN" });
  const page = await ctx.newPage();
  await page.goto(dev.base + "/chat");
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await page.getByRole("button", { name: "进入" }).click();
  await page.locator(".composer textarea").waitFor();

  // 走真实的 Composer 和浏览器录音适配层，只有麦克风与识别接口由测试替换。
  const chat = await ctx.newPage();
  await chat.goto(dev.base + "/chat");
  const draft = chat.locator(".composer textarea");
  await draft.fill("原稿");
  const routes = [];
  await chat.route("**/api/speech/**", route => {
    const path = new URL(route.request().url()).pathname;
    routes.push(path);
    return route.fulfill({ json: { text: path.endsWith("tidy") ? "语音结果。" : "语音结果" } });
  });
  await chat.evaluate(() => {
    window.speechConnections = 0;
    window.tracksStopped = 0;
    navigator.mediaDevices.getUserMedia = async () => ({
      getTracks: () => [{ stop: () => { window.tracksStopped++; } }],
    });
    window.AudioContext = class {
      sampleRate = 16000;
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createScriptProcessor() { return window.capture = { connect() {}, disconnect() {} }; }
      async close() {}
    };
    const Socket = WebSocket;
    window.WebSocket = class {
      constructor(url, ...args) {
        if (new URL(url).pathname !== "/api/speech/stream") return new Socket(url, ...args);
        window.speechConnections++;
        queueMicrotask(() => this.onopen?.());
      }
      send(data) {
        if (typeof data === "string" && JSON.parse(data).type === "hello") {
          this.onmessage({ data: JSON.stringify({ type: "ready" }) });
          window.capture.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(12800).fill(0.2) } });
          this.onmessage({ data: JSON.stringify({ type: "partial", sentence: 0, text: "临时预览" }) });
        }
      }
      close() {}
    };
  });
  const start = chat.locator('.composer [aria-label="语音输入"]');
  const preview = chat.locator(".composer-voice-preview");
  await start.click();
  await chat.waitForFunction(() => !!window.capture?.onaudioprocess);
  await chat.evaluate(() => window.capture.onaudioprocess({
    inputBuffer: { getChannelData: () => new Float32Array(32000).fill(0.2) },
  }));
  await chat.waitForTimeout(1800);
  assert.equal(await chat.evaluate(() => window.speechConnections), 0);
  assert.equal(await preview.count(), 0);
  assert.deepEqual(routes, []);
  assert.equal(await draft.inputValue(), "原稿");
  await draft.fill("录音时手打");
  await draft.press("Enter");
  assert.equal(await draft.inputValue(), "录音时手打");
  await draft.blur();
  const compact = chat.locator(".composer-entry.compact");
  await compact.waitFor();
  await chat.locator('.composer [aria-label="停止录音"]').click();
  await start.waitFor();
  assert.equal(await draft.inputValue(), "录音时手打语音结果。");
  assert.equal(await compact.locator(".draft-summary").innerText(), "录音时手打语音结果。");
  assert.equal(await draft.evaluate(el => document.activeElement === el), false);
  assert.deepEqual(routes, ["/api/speech/transcribe", "/api/speech/tidy"]);
  await chat.evaluate(() => localStorage.setItem("ardelva.chatLivePreview", "true"));
  await start.click();
  await preview.waitFor();
  assert.equal(await preview.innerText(), "临时预览");
  await chat.keyboard.press("Escape");
  await preview.waitFor({ state: "hidden" });
  assert.equal(await draft.inputValue(), "录音时手打语音结果。");
  assert.equal(await chat.evaluate(() => window.tracksStopped), 2);
  assert.equal(routes.length, 2);
  await chat.evaluate(() => localStorage.removeItem("ardelva.chatLivePreview"));
  await chat.close();
  console.log("✓ 聊天默认零预览请求、开启后独立预览、保护手打草稿、禁止抢发、结束插入一次、Esc 取消");

  const { meeting: minutes } = await dev.api("POST", "/meetings", { title: "自动整理" });
  const note = await ctx.newPage();
  let scenario = "direct", cached, clears = 0, postAt = 0;
  const reply = Promise.withResolvers();
  const started = Promise.withResolvers();
  await note.route("**/api/meetings/*/enhance", async route => {
    if (route.request().method() === "DELETE") {
      clears++;
      return route.fulfill({ json: { ok: true } });
    }
    if (route.request().method() === "GET") return route.fulfill({ json: { status: "done", result: cached } });
    const { content } = route.request().postDataJSON();
    const sourceHash = createHash("sha256").update(scenario === "stale" ? "旧版本" : content).digest("hex");
    cached = { noteId: minutes.noteId, sourceHash, content: content + "\n会议整理结果" };
    postAt = Date.now();
    if (scenario === "interrupted") return route.abort();
    if (scenario === "editing") { started.resolve(); await reply.promise; }
    return route.fulfill({ contentType: "application/x-ndjson", body: JSON.stringify({ done: true, text: JSON.stringify(cached) }) + "\n" });
  });
  await note.goto(dev.base + "/notes/" + minutes.noteId);
  const edit = note.locator(".cm-content[contenteditable=true]").first();
  const enhance = note.getByRole("button", { name: "整理笔记", exact: true });
  await edit.waitFor();
  const original = await edit.innerText();
  for (scenario of ["direct", "interrupted"]) {
    // 清理是异步请求。先等待本次清理返回，再开始下一次整理。
    const cleared = note.waitForResponse(r => r.request().method() === "DELETE" &&
      new URL(r.url()).pathname === "/api/meetings/" + minutes.id + "/enhance");
    await enhance.click();
    await edit.getByText("会议整理结果").waitFor();
    await cleared;
    assert.equal(await note.locator(".enhance-modal, .ai-diff").count(), 0);
    await note.keyboard.press("Control+z");
    await note.waitForFunction(text => document.querySelector(".cm-content[contenteditable=true]").innerText === text, original);
  }
  scenario = "stale";
  await enhance.click();
  const conflict = note.getByText("整理期间笔记又改过了，请重新生成");
  await conflict.waitFor();
  assert.equal(await edit.innerText(), original);
  assert.equal(clears, 2);
  await note.getByRole("button", { name: "取消", exact: true }).click();
  scenario = "editing";
  await enhance.click();
  await started.promise;
  await edit.click();
  await note.keyboard.press("Control+End");
  await note.keyboard.insertText("手动补充");
  reply.resolve();
  await conflict.waitFor();
  assert.match(await edit.innerText(), /手动补充/);
  assert.doesNotMatch(await edit.innerText(), /会议整理结果/);

  // 录音中点「整理笔记」：先停掉录音，等最后一段转写完再整理（纪要不漏结尾）
  await note.getByRole("button", { name: "取消", exact: true }).click();
  scenario = "direct";
  await note.evaluate(async (id) => {
    const { useRecorder, MeetingsAPI } = await import("/web/lib/meetings.ts");
    const get = MeetingsAPI.get;
    window.waitLog = { stoppedAt: 0 };
    // 停止后 3 秒内服务器上还有 1 段在转写
    MeetingsAPI.get = async (mid) => {
      const m = await get(mid);
      const { stoppedAt } = window.waitLog;
      const busy = mid === id && (!stoppedAt || Date.now() < stoppedAt + 3000);
      return busy ? { ...m, chunks: { ...m.chunks, pending: 1 } } : m;
    };
    useRecorder.setState({ meetingId: id, startedAt: Date.now(), stop: async () => {
      window.waitLog.stoppedAt = Date.now();
      useRecorder.setState({ meetingId: null });
    } });
  }, minutes.id);
  postAt = 0;
  await note.getByRole("button", { name: "停止" }).waitFor();
  await enhance.click();
  await note.getByText("先等最后 1 段转写完…").waitFor();
  assert.equal(postAt, 0, "还在转写时不应开始整理");
  await edit.getByText("会议整理结果").waitFor({ timeout: 15000 });
  const { stoppedAt } = await note.evaluate(() => window.waitLog);
  assert.ok(stoppedAt > 0, "整理前要先停掉录音");
  assert.ok(postAt >= stoppedAt + 3000, "要等最后一段转写完再整理");
  assert.equal(await note.getByRole("button", { name: "停止" }).count(), 0, "录音条回到没在录的样子");
  await note.close();
  console.log("✓ 会议整理和断线恢复均直接写入、单步撤销，过期结果与并发修改不覆盖；录音中整理先停录、等转写完");

  const result = await page.evaluate(async () => {
    const { useRecorder, MeetingsAPI } = await import("/web/lib/meetings.ts");
    const { oggOpusSupported } = await import("/web/lib/oggopus.ts");
    const { noteSettings } = await import("/src/notes/template.ts");
    const state = useRecorder.getState;
    window.realUpload = MeetingsAPI.chunk;
    const nodes = [], tracks = [], uploads = [];
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const until = async condition => {
      const end = Date.now() + 12000;
      while (!condition()) {
        if (Date.now() > end) throw new Error("等待录音队列超时");
        await sleep(20);
      }
    };
    navigator.mediaDevices.getUserMedia = async () => {
      const track = Object.assign(new EventTarget(), { stop() {} });
      tracks.push(track);
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    };
    window.AudioContext = class {
      sampleRate = 16000;
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createScriptProcessor() {
        const node = { connect() {}, disconnect() {} };
        nodes.push(node);
        return node;
      }
      async close() {}
    };
    const feed = (node, seconds, level) => node.onaudioprocess({
      inputBuffer: { getChannelData: () => new Float32Array(16000 * seconds).fill(level) },
    });
    let socket;
    const NativeSocket = window.WebSocket;
    window.WebSocket = class {
      constructor(url, ...args) {
        if (new URL(url).pathname !== "/api/speech/stream") return new NativeSocket(url, ...args);
        if (socket) throw new Error("字幕连接不可用");
        socket = this;
        this.user = new URL(url).searchParams.get("expectedUser");
      }
      readyState = 1;
      send() {}
      close() { this.readyState = 3; }
      emit(msg) { this.onmessage({ data: JSON.stringify(msg) }); }
    };
    MeetingsAPI.chunk = async (id, info, blob) => {
      uploads.push({ id, ...info, format: await blob.slice(0, 4).text(), size: blob.size });
      if (uploads.length === 1) throw Object.assign(new Error("临时失败"), { status: 503 });
    };
    const opus = await oggOpusSupported();
    const a = { id: "a", title: "上午" };
    await Promise.all([state().start(a, false), state().start(a, false)]);
    // 设置里默认打开字幕；这次录音没要字幕（这个会议单独关了）就不连实时识别
    const defaultOff = noteSettings({}).liveCaptions && noteSettings({ meetingLiveCaptions: false }).liveCaptions === false && !socket && tracks.length === 1;
    const startA = state().startedAt;
    feed(nodes[0], 1, 0.17);
    await state().stop();
    const queued = state().queued;
    await until(() => state().uploadError);
    const warn = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(warn);

    Object.defineProperty(window, "AudioEncoder", { value: undefined });
    await state().start({ id: "b", title: "下午" }, false, { captions: true });
    tracks[0].dispatchEvent(new Event("ended"));
    const startB = state().startedAt;
    for (const [sentence, text] of ["旧句", "第二句", "第三句"].entries()) {
      socket.emit({ type: "partial", sentence, text });
    }
    // 和听写一样：实时识别的文字是灰字
    const caption = state().captionLive;
    state().setCaptions(false);
    const toggledOff = !state().captionsOn && !state().captionLive && socket.readyState === 3;
    state().setCaptions(true);
    const toggledOn = state().captionsOn;
    const stillRecording = state().meetingId === "b" && toggledOff && toggledOn;
    feed(nodes[1], 17, 0.25);
    feed(nodes[1], 1, 0);
    feed(nodes[1], 1, 0.2);
    await state().stop();
    await until(() => !state().queued);
    const done = !state().uploadError && window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

    // 构造字幕连接时抛错也不应中断录音。
    await state().start({ id: "c", title: "晚上" }, false, { captions: true });
    const fallback = state().meetingId === "c";
    await state().stop();
    return { opus, defaultOff, startA, startB, queued, warned: warn.defaultPrevented, uploads,
      caption, user: socket.user, stillRecording, done, fallback };
  });
  assert.ok(result.defaultOff && result.warned && result.stillRecording && result.done && result.fallback);
  assert.equal(result.queued, 1);
  assert.equal(result.user, "tester");
  assert.match(result.caption, /第三句$/);
  assert.equal(result.uploads.length, 4);
  // 第一段临时失败：不挡住后面的段，后面的先传，失败的那段到点重试
  const [first, ...rest] = result.uploads;
  const retry = rest.find((u) => u.id === "a");
  const [b, tail] = rest.filter((u) => u.id === "b");
  assert.deepEqual(retry, first);
  assert.ok(result.uploads.indexOf(b) < result.uploads.indexOf(retry), "后面的段不等失败的那段");
  assert.equal(first.id, "a");
  assert.equal(first.start, result.startA);
  assert.equal(first.format, result.opus ? "OggS" : "RIFF");
  assert.notEqual(b.session, first.session);
  assert.equal(b.start, result.startB);
  assert.equal(b.id, "b");
  assert.equal(b.format, "RIFF");
  assert.equal(tail.session, b.session);
  assert.equal(tail.seq, b.seq + 1);
  assert.equal(tail.at, b.at + b.duration);
  assert.equal(tail.duration + b.duration, 19000);
  assert.ok(b.duration >= 15000 && b.duration < 19000);
  console.log("✓ Web 录音、停顿切段、跨场重试、离页提醒、字幕降级", first.format, b.format);

  // 配额耗尽时，用本页内存补传，恢复网络事件打断退避等待。
  const quota = await page.evaluate(async () => {
    const { useRecorder, MeetingsAPI } = await import("/web/lib/meetings.ts");
    const { recordings } = await import("/web/lib/recordingStore.ts");
    const save = recordings.save;
    recordings.save = async () => { throw new DOMException("full", "QuotaExceededError"); };
    const original = AudioContext.prototype.createScriptProcessor;
    let processor;
    AudioContext.prototype.createScriptProcessor = function () { return processor = original.call(this); };
    let attempts = 0;
    MeetingsAPI.chunk = async () => {
      if (++attempts === 1) throw new Error("offline");
      return { status: "pending" };
    };
    const state = useRecorder.getState;
    await state().start({ id: "quota", title: "空间不足" }, false);
    processor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(16000).fill(0.2) } });
    await state().stop();
    const deadline = Date.now() + 3000;
    while (!state().uploadError && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
    const warned = state().storageWarning && !!state().queued;
    window.dispatchEvent(new Event("online"));
    while (state().queued && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
    recordings.save = save;
    AudioContext.prototype.createScriptProcessor = original;
    return { attempts, warned, cleared: !state().queued && !state().storageWarning };
  });
  assert.deepEqual(quota, { attempts: 2, warned: true, cleared: true });
  console.log("✓ 本地配额耗尽有警告，网络恢复后用内存副本补传");

  // 在真实的浏览器存储里留下一段，模拟上传请求被中断，随后关闭页面。
  const { meeting } = await dev.api("POST", "/meetings", { title: "断网恢复" });
  let offline = true, interrupted;
  const sent = [];
  await ctx.route("**/api/meetings/" + meeting.id + "/chunks?*", async route => {
    const r = route.request();
    if (offline) {
      interrupted = r.postDataBuffer();
      return route.abort("internetdisconnected");
    }
    sent.push([r.headers()["x-ardelva-user"], r.postDataBuffer()]);
    await new Promise(resolve => setTimeout(resolve, 250));
    return route.continue();
  });
  await page.evaluate(async meeting => {
    const { useRecorder, MeetingsAPI } = await import("/web/lib/meetings.ts");
    MeetingsAPI.chunk = window.realUpload;
    const original = AudioContext.prototype.createScriptProcessor;
    let processor;
    AudioContext.prototype.createScriptProcessor = function () { return processor = original.call(this); };
    await useRecorder.getState().start(meeting, false);
    processor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(16000).fill(0.2) } });
    await useRecorder.getState().stop();
    window.recorder = useRecorder;
  }, meeting);
  await page.waitForFunction(() => window.recorder.getState().uploadError);
  assert.ok(interrupted.length > 1000);
  const pending = p => p.evaluate(async () => {
    const { recordings } = await import("/web/lib/recordingStore.ts");
    return (await recordings.keys("tester")).length;
  });
  assert.equal(await pending(page), 1, "断网的分段尚未写入 IndexedDB");
  // Account reset while a second track is still capturing. Before ending the
  // session its PCM has not reached the normal 15–30 s cut point.
  await page.evaluate(async meeting => {
    const { useRecorder } = await import("/web/lib/meetings.ts");
    const { finishSession } = await import("/web/lib/api.ts");
    const orig = AudioContext.prototype.createScriptProcessor;
    let node;
    AudioContext.prototype.createScriptProcessor = function () { return node = orig.call(this); };
    await useRecorder.getState().start(meeting, false);
    node.onaudioprocess({inputBuffer:{getChannelData:() => new Float32Array(16000).fill(0.15)}});
    await finishSession();
    if (useRecorder.getState().meetingId) throw new Error("Account reset left microphone active");
  }, meeting);
  assert.equal(await pending(page), 2, "账号切换前必须保存录音尾段");
  // Complete the actual HttpOnly exchange before opening a new tab. Waiting for
  // networkidle alone does not guarantee that React has committed the new identity.
  const switchTo = (p, token) => p.evaluate(async token => {
    const { auth } = await import("/web/lib/api.ts");
    await auth.logout();
    return (await auth.exchange(token)).userId;
  }, token);
  assert.equal(await switchTo(page, "bob-token"), "bob");
  await page.close();
  offline = false;
  const bob = await ctx.newPage();
  await bob.goto(dev.base + "/chat", { waitUntil: "networkidle" });
  await bob.waitForFunction(() => localStorage.getItem("ardelva.activeAccount") === "bob");
  assert.equal(await bob.evaluate(async () => (await import("/web/lib/api.ts")).auth.userId), "bob");
  assert.equal(sent.length, 0);
  assert.equal(await pending(bob), 2, "换账号后保留原录音");
  assert.equal(await switchTo(bob, dev.token), "tester");
  await bob.close();
  const tabs = await Promise.all([ctx.newPage(), ctx.newPage()]);
  await Promise.all(tabs.map(p => p.goto(dev.base + "/chat", { waitUntil: "networkidle" })));
  await waitUntil(tabs[0], async () => {
    const { recordings } = await import("/web/lib/recordingStore.ts");
    return (await recordings.keys("tester")).length === 0;
  });
  const { chunks } = (await dev.api("GET", "/meetings/" + meeting.id)).meeting;
  assert.equal(chunks.done + chunks.failed + chunks.pending, 2);
  // 「已转写」只算转写出来的（这里没有识别服务，转写不了的不算）
  assert.ok(chunks.recordedMs <= 2000);
  assert.equal(sent.length, 2, "双标签页每段只应补传一次");
  assert.ok(sent.every(([user]) => user === "tester"));
  assert.ok(sent.some(([,blob]) => blob?.equals(interrupted)), "重传的音频必须与原片段一致");
  console.log("✓ 断网关页、换账号不补传、原账号双标签恢复一次、音频一致、确认后清理");
} finally {
  await browser?.close();
  dev.stop();
}
