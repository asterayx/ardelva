// Opt in only. A disposable Worker runs the branch under test. The relay observes
// actual outgoing prompts and forwards unmodified synthetic data to the demo gateway.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { EnvHttpProxyAgent, WebSocket as RemoteSocket } from "undici";
import { WebSocketServer } from "ws";
import { defaultConfig } from "../src/defaults.ts";
import { startDevServer } from "./embed/host.mjs";

const gateway = "https://tg.ardelva.ai/v1";
const config = defaultConfig(false, { baseURL: gateway });
const llm = config.providers[0].model;
const speech = config.services.find(s => s.kind === "openaiTranscription");
const asr = speech.model;
const catalog = await fetch(gateway + "/models", { redirect: "error", signal: AbortSignal.timeout(20000) });
assert.equal(catalog.status, 200);
const models = (await catalog.json()).data.map(m => m.id);
assert.ok(models.includes(asr) && models.includes(llm));
console.log(JSON.stringify({ models, llm, asr }));

const sample = fileURLToPath(new URL("./fixtures/qinglan.flac", import.meta.url));
const audio = execFileSync("ffmpeg", ["-v", "error", "-i", sample, "-ar", "16000", "-ac", "1", "-f", "wav", "pipe:1"]);
const start = audio.indexOf("data", 36) + 8;
assert.ok(start >= 44);
audio.writeUInt32LE(audio.length - 8, 4);
audio.writeUInt32LE(audio.length - start, start - 4);

const recordings = [], chats = [], sessions = [];
const relay = createServer(async (req, res) => {
  if (req.method !== "POST" || !["/v1/audio/transcriptions", "/v1/chat/completions"].includes(req.url))
    return res.writeHead(404).end();
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const headers = { "content-type": req.headers["content-type"] };
    const recording = req.url.endsWith("transcriptions");
    let prompt;
    if (recording) {
      const form = await new Response(body, { headers }).formData();
      assert.equal(form.get("model"), asr);
      assert.ok(audio.equals(Buffer.from(await form.get("file").arrayBuffer())));
      prompt = form.get("prompt");
    } else {
      const payload = JSON.parse(body);
      assert.equal(payload.model, llm);
      chats.push(payload.messages);
    }
    // Retry only transient gateway responses to inference, never a state-changing Worker request.
    let upstream;
    for (let attempt = 0; attempt < 3; attempt++) {
      upstream = await fetch(new URL(req.url, gateway), {
        method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(90000),
      });
      if (![502, 503, 504].includes(upstream.status) || attempt === 2) break;
      console.warn("gateway retry", req.url, upstream.status, attempt + 1);
      await upstream.body?.cancel();
      await delay(1500 * (attempt + 1));
    }
    const bytes = Buffer.from(await upstream.arrayBuffer());
    if (recording && upstream.ok) recordings.push({ prompt, raw: JSON.parse(bytes).text });
    res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") }).end(bytes);
  } catch (e) {
    console.error(e.message);
    res.writeHead(502).end();
  }
});

// The real /realtime endpoint initiates the session. No synthesized model events.
const dispatcher = new EnvHttpProxyAgent();
const sockets = new WebSocketServer({ server: relay, path: "/v1/realtime" });
sockets.on("connection", local => {
  const remote = new RemoteSocket(gateway.replace("https:", "wss:") + "/realtime", { dispatcher });
  const session = {};
  sessions.push(session);
  local.on("message", bytes => {
    const msg = JSON.parse(bytes.toString());
    if (msg.type === "session.update") Object.assign(session, { model: msg.model, prompt: msg.prompt });
    if (remote.readyState === 1) remote.send(bytes.toString());
  });
  remote.onmessage = e => {
    const msg = JSON.parse(e.data);
    if (msg.type === "transcription.done") session.raw = msg.text;
    if (local.readyState === 1) local.send(e.data);
  };
  local.on("close", () => remote.close());
  remote.onerror = remote.onclose = () => local.close();
});

const token = crypto.randomUUID();
let dev;
async function stream() {
  const socket = new WebSocket(dev.base.replace("http:", "ws:") + "/api/speech/stream?token=" + token);
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("realtime timeout")), 45000);
      socket.onclose = () => { clearTimeout(timer); reject(Error("realtime closed before done")); };
      socket.onmessage = e => {
        const msg = JSON.parse(e.data);
        if (msg.type === "ready") {
          for (let i = start; i < audio.length; i += 16000) socket.send(audio.subarray(i, i + 16000));
          socket.send(JSON.stringify({ type: "end" }));
        }
        if (msg.type === "done") resolve(msg.text);
        if (["error", "unavailable"].includes(msg.type)) reject(Error(JSON.stringify(msg)));
      };
    });
  } finally { socket.close(); }
}

try {
  await new Promise(resolve => relay.listen(0, "127.0.0.1", resolve));
  const baseURL = "http://127.0.0.1:" + relay.address().port + "/v1";
  config.providers[0].baseURL = speech.baseURL = baseURL;
  config.services = [speech];
  config.activeServiceIDs.speech = speech.id;
  dev = await startDevServer(19049, token);
  const api = dev.api;
  await api("PUT", "/config", { config });
  const settings = async patch => {
    const { rev } = await api("GET", "/config");
    await api("POST", "/config/ops", { baseRev: rev, ops: [{ op: "settings", patch }] });
  };
  const hints = async () => (await api("GET", "/speech-hints")).hints;
  const refresh = async () => {
    const before = chats.length;
    const { vocabulary } = await api("POST", "/memory/vocabulary/refresh", { wait: true });
    assert.ok(chats.length > before && JSON.stringify(chats.at(-1)).includes("准备热词表"));
    console.log(JSON.stringify({ vocabulary }));
    return vocabulary;
  };
  const recognize = async stage => {
    const terms = await hints();
    const before = recordings.length;
    const response = await fetch(dev.base + "/api/speech/transcribe", {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "audio/wav" },
      body: audio, signal: AbortSignal.timeout(120000),
    });
    if (!response.ok) throw Error(stage + " HTTP " + response.status + " " + (await response.text()).slice(0, 240));
    const { text } = await response.json();
    assert.equal(recordings.length, before + 1);
    const { prompt, raw } = recordings.at(-1);
    console.log(JSON.stringify({ stage, terms, prompt, raw, text }));
    assert.equal(prompt, terms.length ? "以下对话中可能出现这些词：" + terms.join("、") + "。" : null);
    assert.ok(raw && text);
    return { raw, text };
  };
  const tidy = async text => {
    const terms = await hints();
    const before = chats.length;
    const result = await api("POST", "/speech/tidy", { text });
    assert.ok(chats.length > before);
    const messages = chats.at(-1);
    const system = messages.find(m => m.role === "system").content;
    assert.ok(system.includes("整理一份语音听写稿"));
    assert.ok(terms.length ? system.includes(terms.join("、")) : !system.includes("用户常用的词"));
    console.log(JSON.stringify({ input: text, tidy: result.text, terms }));
    assert.match(result.text, /周五|星期五/);
    assert.match(result.text, /九点|9[点:：]/);
    assert.match(result.text, /苏州/);
    return result.text;
  };

  const baseline = await recognize("baseline");
  assert.deepEqual(await hints(), []);
  await tidy(baseline.text);
  const source = "我的项目叫青岚，项目代号是 Ardelva，办公地点在苏州。";
  await api("POST", "/memory", { content: source });
  const generated = await refresh();
  assert.ok(generated.length && generated.every(w => source.includes(w)));
  assert.ok(generated.includes("青岚"));
  const automatic = await recognize("generated");
  assert.match(automatic.raw, /青岚/);
  const exclude = excluded => api("PUT", "/memory/vocabulary/exclusions", { word: "青岚", excluded });
  await exclude(true);
  assert.ok(!(await refresh()).includes("青岚"));
  assert.deepEqual((await api("GET", "/memory")).excludedVocabulary, ["青岚"]);
  assert.ok(!(await hints()).includes("青岚"));
  const excluded = await recognize("excluded");
  assert.equal(excluded.raw, excluded.text);
  await settings({ speechCustomWords: "青岚，Ardelva、ardelva\n虹桥" });
  assert.deepEqual((await hints()).slice(0, 3), ["青岚", "Ardelva", "虹桥"]);
  assert.equal((await hints()).filter(w => w.toLowerCase() === "ardelva").length, 1);
  const custom = await recognize("custom");
  assert.match(custom.raw, /青岚/);
  assert.match(await tidy(custom.text), /青岚/);
  // Compare Inkling with and without hints on identical, uncorrected ASR input.
  await tidy(baseline.text);
  await settings({ speechCustomWords: "" });
  await exclude(false);
  assert.ok((await hints()).includes("青岚"));
  const restored = await recognize("restored");
  assert.equal(restored.raw, restored.text);
  const rule = async (previous, next) => (await api("PATCH", "/memory/speech-fixes", { previous, next })).speechFixes[0];
  // Reproduce a known misrecognition. A stable control also tests replacement
  // if the upstream model eventually starts spelling the project name correctly.
  const wrong = baseline.raw.includes("秦岚") ? "秦岚" : "九点";
  const right = wrong === "秦岚" ? "青岚" : "9点";
  const first = await rule(null, { wrong, right: "待更新" });
  const edited = await rule(first, { wrong, right });
  assert.equal((await hints())[0], right);
  assert.ok(!(await hints()).includes("待更新"));
  await settings({ speechMemoryHints: false });
  assert.deepEqual(await hints(), []);
  const fixed = await recognize("disabled-with-fix");
  assert.ok(fixed.raw.includes(wrong), "Unexpected baseline spelling, review the raw ASR output");
  assert.equal(fixed.text, fixed.raw.replaceAll(wrong, right));
  await rule(edited, null);
  await settings({ speechMemoryHints: true });
  const after = await recognize("deleted");
  assert.equal(after.text, after.raw);
  assert.deepEqual((await api("GET", "/memory")).speechFixes, []);
  const text = await stream();
  const session = sessions.at(-1);
  console.log(JSON.stringify({ realtime: session, text }));
  assert.equal(session.model, asr);
  assert.equal(session.prompt, recordings.at(-1).prompt);
  assert.ok(session.raw && text);
  assert.match(text, /苏州/);
  assert.match(text, /周五|星期五/);
  assert.match(await tidy(text), /青岚/);
  // A hint alone does not guarantee the requested spelling in rolling mode.
  const correction = await rule(null, { wrong: "秦岚", right: "青岚" });
  const corrected = await stream();
  const second = sessions.at(-1);
  console.log(JSON.stringify({ realtimeWithFix: second, corrected }));
  assert.notEqual(second, session);
  assert.equal(second.model, asr);
  assert.ok(second.prompt.includes("青岚"));
  assert.ok(second.raw);
  assert.match(corrected, /青岚/);
  assert.doesNotMatch(corrected, /秦岚/);
  await rule(correction, null);
  console.log("PASS", { recordings: recordings.length, chats: chats.length, sessions: sessions.length });
} finally {
  dev?.stop();
  for (const socket of sockets.clients) socket.terminate();
  sockets.close();
  relay.close();
  await dispatcher.close();
}
