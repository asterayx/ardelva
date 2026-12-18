import assert from "node:assert/strict";

// 10 分钟的录音按半秒编号，编号写进每块 PCM 的首尾。识别只看实际收到的音频，
// 断线后漏发、重发、发错起点都会体现在文字上。时间用 Playwright 虚拟时钟。
export async function replayDictation(startDictation) {
  const { e, open } = await startDictation({ refreshMs: 30000, virtualClock: true });
  const { page } = e;
  try {
    await page.evaluate((id) => {
      const host = window.webkit.messageHandlers.ardelva;
      const original = host.postMessage;
      const app = window.ardelva;
      const source = Array.from({ length: 1200 }, (_, i) => "第" + String(i + 1).padStart(4, "0") + "句。");
      const full = source.join("");
      let frame = 0, socket, previous = "", lastAdvance = 0;
      let lastNode, lastBody;
      const stats = { replaced: 0, connections: 0, deltas: 0, fallback: 0, samples: 0, regressions: 0, invalid: 0, stall: 0, examples: [] };
      function check() {
        const body = app.cmd("text").trim().slice(3, -2);
        const node = document.querySelector(".cm-dictating-text");
        if (lastNode && node && lastNode !== node && lastBody === body) stats.replaced++;
        lastNode = node;
        lastBody = body;
        // 实时识别有同音字，比较进度时归一化；定稿仍须逐字完全正确。
        const gray = (node?.textContent ?? "").replaceAll("据", "句");
        const visible = body + gray;
        if (visible === previous) return;
        stats.samples++;
        if (visible.length < previous.length) stats.regressions++;
        if (!full.startsWith(visible) || visible.length > frame * 7) stats.invalid++;
        if ((!visible.startsWith(previous) || !full.startsWith(visible)) && stats.examples.length < 4)
          stats.examples.push([frame, previous.slice(-28), visible.slice(-28)]);
        if (visible.length > previous.length) {
          stats.stall = Math.max(stats.stall, (frame - lastAdvance) / 2);
          lastAdvance = frame;
        }
        previous = visible;
      }
      new MutationObserver(check).observe(document.querySelector(".cm-content"), { subtree: true, childList: true, characterData: true });
      const emit = (s, data) => app.speechSocket(s.id, "message", JSON.stringify(data));
      function connect(id) {
        stats.connections++;
        const s = socket = { id, queue: [], start: frame };
        setTimeout(() => app.speechSocket(id, "open"), 500);
        setTimeout(() => {
          s.ready = true;
          emit(s, { type: "ready" });
        }, 1500);
      }
      function index(bin, offset) {
        return bin.charCodeAt(offset) + 256 * bin.charCodeAt(offset + 1) - 2000;
      }
      host.postMessage = (m) => {
        if (m.type === "speechOpen") return connect(m.id);
        if (m.type === "speechSend" && m.b64) {
          if (!socket?.ready) throw new Error("握手完成前补发了音频");
          const bin = atob(m.b64);
          for (let j = 0; j < bin.length; j += 16000) socket.queue.push(index(bin, j));
          return;
        }
        if (m.type === "api" && m.path === "/speech/transcribe") {
          const bin = atob(m.base64);
          const from = index(bin, 44), to = index(bin, bin.length - 2) + 1;
          const text = source.slice(from, to).join("");
          if (to - from < 60) stats.fallback++;
          setTimeout(() => app.apiReply(m.id, 200, JSON.stringify({ text }), false), to - from >= 60 ? 3000 : 1000);
          return;
        }
        if (m.type === "api" && m.path === "/speech/tidy") {
          setTimeout(() => app.apiReply(m.id, 200, m.body, false), 500);
          return;
        }
        original(m);
      };
      connect(id);
      window.stepAudio = () => {
        const pcm = new Int16Array(8000).fill(2000 + frame++);
        // 每半秒留 40 ms 低电平供 VAD 估计底噪，短于结束一句的 500 ms。
        pcm.fill(300, 7200, 7360);
        pcm.fill(0, 7360, 7999);
        app.pcm(btoa(String.fromCharCode(...new Uint8Array(pcm.buffer))));
        // 首包等 5 秒。之后模拟 0.5～4 秒延迟，包含跨过定时写正文的断线。
        if ([235, 501, 956].includes(frame)) {
          const old = socket;
          socket = null;
          if (old) {
            app.speechSocket(old.id, "close");
            setTimeout(() => emit(old, { type: "delta", text: "旧连接" }), 2000);
          }
        }
        if (!socket || frame - socket.start < 10) return;
        const lag = frame % 80 < 20 ? 8 : 1;
        if (socket.queue.length > lag) {
          const text = socket.queue.splice(0, socket.queue.length - lag).map((i) => i % 3 === 2 ? source[i].replace("句", "据") : source[i]).join("");
          emit(socket, { type: "delta", text });
          stats.deltas++;
        }
      };
      window.replayResult = () => ({ stats, correct: app.cmd("text").trim() === "开头。" + full + "结尾" });
    }, open.id);
    for (let i = 0; i < 1200; i++) {
      await page.evaluate(() => window.stepAudio());
      await page.clock.fastForward(500);
    }
    const from = e.messages.length;
    await e.call("tool", "dictate");
    for (let i = 0; i < 12; i++) await page.clock.fastForward(500);
    await e.wait("dictating", (m) => !m.on && !m.busy, { from });
    const { stats, correct } = await page.evaluate(() => window.replayResult());
    console.log("[dictation replay]", stats);
    assert.deepEqual(e.errors, []);
    assert.ok(correct, "最终正文缺字或重复");
    assert.equal(stats.connections, 4);
    assert.ok(stats.deltas > 900 && stats.fallback > 0 && stats.samples > 900);
    assert.equal(stats.replaced, 0);
    assert.equal(stats.regressions, 0);
    assert.equal(stats.invalid, 0);
    assert.ok(stats.stall <= 6);
  } finally {
    await e.close();
  }
}
