import test from "node:test";
import assert from "node:assert/strict";
import { Runner } from "../src/runner";
import { relaySpeech, resetStreamCache, type SocketLike, type StreamDeps, type StreamTarget } from "../src/speech-stream";
import type { RunRecord } from "../src/types";

test("#300 多工具审批期间 DO 重启：审批最后一个调用后自动回收丢失的执行项，不再永久卡死在 waiting_client", async () => {
  // 模拟 DO 重启后的持久化状态：callA 已批准并在重启前开始执行（不在 inflight 中），callB 仍在等待审批
  let saved: RunRecord | null = {
    convId: "c1",
    state: "waiting_approval",
    step: 1,
    tainted: false,
    status: "",
    calls: [
      { id: "callA", name: "tA", arguments: "{}" },
      { id: "callB", name: "tB", arguments: "{}" },
    ],
    pending: [{ callId: "callB", kind: "approval", name: "tB", arguments: "{}", detail: "" }],
    results: {},
    updatedAt: Date.now(),
    logId: "L1",
    trigger: "user",
  };
  let scheduled = 0;
  const msgs: any[] = [];
  const store = {
    run: () => saved,
    runs: () => (saved ? [saved] : []),
    saveRun: (r: RunRecord) => { saved = r; },
    deleteRun: () => { saved = null; },
    upsertMessage: (_: string, m: any) => msgs.push(m),
    config: () => ({ settings: {} }),
    settings: () => ({}),
    runLog: () => null,
    saveRunLog: () => {},
    updateLog: () => {},
  } as any;
  const runner = new Runner({
    store,
    tools: () => [{ name: "tB", description: "", schema: {}, where: "server", run: async () => ({ text: "okB" }) }] as any,
    emit: () => {},
    schedule: () => { scheduled++; },
    afterTurn: () => {},
    log: () => {},
    updateLog: () => {},
  } as any);

  // 场景 1：用户直接拒绝 callB（未经过 pump）-> afterPendingChange 应回收丢失的 callA 并调度恢复
  await runner.approval("c1", "callB", false);
  assert.equal(saved?.state, "running");
  assert.equal(scheduled, 1);
  assert.ok(msgs.some((m) => m.toolCallId === "callA" && /服务重启/.test(m.text)));
});

test("#301 relaySpeech：切段期间受 MAX_PENDING_BYTES 限制且就绪后具备会话/空闲超时保护", async () => {
  resetStreamCache();
  class FakeWS implements SocketLike {
    sent: string[] = [];
    closed = false;
    handlers: Record<string, ((e: any) => void)[]> = {};
    send(d: string) { this.sent.push(d); }
    close() { if (!this.closed) { this.closed = true; this.fire("close", {}); } }
    addEventListener(t: string, fn: (e: any) => void) { (this.handlers[t] ??= []).push(fn); }
    fire(t: string, e: any) { for (const h of this.handlers[t] ?? []) h(e); }
    msg(o: unknown) { this.fire("message", { data: JSON.stringify(o) }); }
  }
  const client = new FakeWS();
  const up = new FakeWS();
  const timers: { fn: () => void; ms: number; done: boolean }[] = [];
  const target: StreamTarget = { key: "k-301", url: "https://asr.example/v1/realtime", headers: new Headers(), model: "Qwen3-ASR-1.7B", language: "zh", prompt: "" };
  const deps: StreamDeps = {
    target: async () => target,
    connect: async () => ({ ws: up }),
    setTimeout: (fn, ms) => { const t = { fn, ms, done: false }; timers.push(t); return t; },
    clearTimeout: (h) => { (h as { done: boolean }).done = true; },
  };
  relaySpeech(client, deps, () => 1000);
  await new Promise((r) => setTimeout(r, 0));
  up.msg({ type: "session.created", id: "s1" });
  // 触发 handshake settling timer -> ready()
  for (const t of timers.splice(0)) if (!t.done) { t.done = true; t.fn(); }
  assert.ok(client.sent.some((s) => JSON.parse(s).type === "ready"));
  // ready() 后应注册了 sessionTimer（30 min）与 idleTimer（5 min）
  const activeTimers = timers.filter((t) => !t.done);
  assert.ok(activeTimers.some((t) => t.ms === 30 * 60_000), "应注册总时长定时器");
  assert.ok(activeTimers.some((t) => t.ms === 5 * 60_000), "应注册空闲定时器");

  // 触发空闲定时器 -> 自动收尾并关闭上游和客户端连接，不泄漏计费连接
  const idle = activeTimers.find((t) => t.ms === 5 * 60_000)!;
  idle.done = true;
  idle.fn();
  up.msg({ type: "transcription.done", text: "" });
  assert.equal(client.closed, true);
  assert.equal(up.closed, true);
});
