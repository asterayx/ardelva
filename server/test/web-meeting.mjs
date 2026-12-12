// 不访问麦克风和外部识别服务。合成 PCM 经过浏览器里的采集、切段、编码和重传队列。
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startDevServer } from "./embed/host.mjs";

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
    const defaultOff = !noteSettings({}).liveCaptions && !socket && tracks.length === 1;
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
    const caption = state().caption;
    socket.emit({ type: "unavailable", disabled: true });
    const stillRecording = state().meetingId === "b" && !state().caption;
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
  assert.match(result.caption, /^第二句\s*第三句$/);
  assert.equal(result.uploads.length, 4);
  const [first, retry, b, tail] = result.uploads;
  assert.deepEqual(retry, first);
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

  // 在真实的浏览器存储里留下一段，模拟上传请求被中断，随后关闭页面。
  let interrupted;
  await ctx.route("**/api/meetings/lost/chunks?*", route => {
    interrupted = route.request().postDataBuffer();
    return route.abort("internetdisconnected");
  });
  await page.evaluate(async () => {
    const { useRecorder, MeetingsAPI } = await import("/web/lib/meetings.ts");
    MeetingsAPI.chunk = window.realUpload;
    const original = AudioContext.prototype.createScriptProcessor;
    let processor;
    AudioContext.prototype.createScriptProcessor = function () { return processor = original.call(this); };
    await useRecorder.getState().start({ id: "lost", title: "断网" }, false);
    processor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(16000).fill(0.2) } });
    await useRecorder.getState().stop();
    window.recorder = useRecorder;
  });
  await page.waitForFunction(() => window.recorder.getState().uploadError);
  assert.ok(interrupted.length > 1000);
  await ctx.unroute("**/api/meetings/lost/chunks?*");
  await page.evaluate(() => localStorage.setItem("ardelva.token", "bob-token"));
  await page.close();
  const sent = [];
  await ctx.route("**/api/meetings/lost/chunks?*", async route => {
    const r = route.request();
    sent.push([r.headers()["x-ardelva-user"], r.postDataBuffer()]);
    await new Promise(resolve => setTimeout(resolve, 250));
    await route.fulfill({ json: { status: "pending" } });
  });
  const bob = await ctx.newPage();
  await bob.goto(dev.base + "/chat", { waitUntil: "networkidle" });
  assert.equal(await bob.evaluate(() => localStorage.getItem("ardelva.activeAccount")), "bob");
  assert.equal(sent.length, 0);
  await bob.evaluate(token => localStorage.setItem("ardelva.token", token), dev.token);
  await bob.close();
  const tabs = await Promise.all([ctx.newPage(), ctx.newPage()]);
  await Promise.all(tabs.map(p => p.goto(dev.base + "/chat", { waitUntil: "networkidle" })));
  await tabs[0].waitForFunction(async () => {
    const { recordings } = await import("/web/lib/recordingStore.ts");
    return (await recordings.keys("tester")).length === 0;
  });
  assert.deepEqual(sent, [["tester", interrupted]]);
  console.log("✓ 断网关页、换账号不补传、原账号双标签恢复一次、音频一致、确认后清理");
} finally {
  await browser?.close();
  dev.stop();
}
