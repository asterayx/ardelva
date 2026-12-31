import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { RerankClient } from "../src/memory/retrieval";
import { sendJSON, retryConfig } from "../src/memory/http";
import { MemoryService, TOOL_SEARCH_TIMEOUT } from "../src/memory/service";
import { ApiLog, installApiTracking, isInternalHost, safeError, withApiLabel, withApiSink, type ApiCall } from "../src/apilog";
import { clearPageCache, localExtract, readWebPage, resetJinaCooldown } from "../src/tools/web";
import { runExploreSubagent } from "../src/tools/explore";
import { clampAuxiliaryText } from "../src/llm";
import { LLMError, type CompleteOptions, type LLMClient, type LLMResult } from "../src/llm/core";
import { sandboxTool, type RunResult, type SandboxHandle } from "../src/tools/sandbox";
import { clearCachedMCPClients, parallelResults } from "../src/tools/parallel";
import { pdfText } from "../src/attach";
import { INTERACTIVE_WAIT_MS, Runner, STALLED_RUNNING_MS, type RunHost } from "../src/runner";
import { describeSchedule, nextRun, normalizeSchedule, TaskService, type TaskHost } from "../src/tasks";
import { Spaces } from "../src/org/spaces";
import { CompanySkillRepository } from "../src/org/companySkills";
import { SkillsService } from "../src/skills";
import { NotesService } from "../src/notes";
import { MeetingService } from "../src/meetings";
import { CalendarService } from "../src/calendar";
import { noteSettings } from "../src/notes/template";
import { emptyConfig, type Env, type Provider, type RunRecord, type ScheduledTask, type ServiceConfig, type UserConfig } from "../src/types";
import type { AgentToolDef, ToolContext } from "../src/tool";
import type { GoogleAuth } from "../src/google/auth";

// MARK: #468 & #620 — Rerank batching & HTTP transport errors

test("#468 & #620: RerankClient chunks into bounded batches, preserves original indices, and splits on HTTP 413/400", async () => {
  const prevFetch = globalThis.fetch;
  const seenBatchSizes: number[] = [];
  const seenMaxChars: number[] = [];
  let failBigOnce = true;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { documents: string[] };
    seenBatchSizes.push(body.documents.length);
    seenMaxChars.push(body.documents.reduce((n, d) => n + d.length, 0));
    if (failBigOnce && body.documents.length > 6) {
      failBigOnce = false;
      return new Response("", { status: 413 });
    }
    return Response.json({
      results: body.documents.map((doc, i) => ({
        index: i,
        relevance_score: Number(/doc-(\d+)/.exec(doc)?.[1] ?? 0) / 100,
      })),
    });
  }) as typeof fetch;
  try {
    const cfg: ServiceConfig = {
      id: "r1", name: "Rerank", kind: "rerank", baseURL: "https://rerank.example.test/v1",
      model: "qwen3-reranker-4b", language: "", extraHeaders: "",
    };
    const docs = Array.from({ length: 25 }, (_, i) => `doc-${i} ` + "x".repeat(900));
    const res = await new RerankClient(cfg, "k").rerank("query", docs, 5);
    assert.ok(seenBatchSizes.every((n) => n <= RerankClient.maxBatchDocs), `batch sizes exceeded cap: ${seenBatchSizes}`);
    assert.ok(seenMaxChars.every((c) => c <= RerankClient.maxBatchChars + 2000), `batch chars too large: ${seenMaxChars}`);
    assert.ok(seenBatchSizes.length >= 3, "should split into multiple batches and retry split on 413");
    assert.equal(res.length, 5);
    assert.deepEqual(res.map((r) => r.index), [24, 23, 22, 21, 20]);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("#620: memory/http localizes raw transport errors and avoids dangling colon on empty HTTP body", async () => {
  const prevFetch = globalThis.fetch;
  const prevDelay = retryConfig.baseDelayMs;
  retryConfig.baseDelayMs = 1;
  try {
    globalThis.fetch = (async () => { throw new TypeError("Network connection lost"); }) as typeof fetch;
    await assert.rejects(
      sendJSON("https://embed.example.test/v1/embeddings", { method: "POST", body: "{}" }),
      (e: Error) => {
        assert.equal(e.message, "无法连接到服务，请检查服务地址和网络状态");
        return true;
      },
    );

    globalThis.fetch = (async () => { throw Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }); }) as typeof fetch;
    await assert.rejects(
      sendJSON("https://embed.example.test/v1/embeddings", { method: "POST", body: "{}" }),
      (e: Error) => {
        assert.equal(e.message, "连接超时");
        return true;
      },
    );

    globalThis.fetch = (async () => new Response("   ", { status: 400 })) as typeof fetch;
    await assert.rejects(
      sendJSON("https://embed.example.test/v1/embeddings", { method: "POST", body: "{}" }),
      (e: Error) => {
        assert.equal(e.message, "HTTP 400");
        return true;
      },
    );
  } finally {
    globalThis.fetch = prevFetch;
    retryConfig.baseDelayMs = prevDelay;
  }
});

// MARK: #540, #548-1, #543 (apilog), #622 (server apilog)

test("#540/#543/#622: isInternalHost, safeError 4xx code preservation, and ApiLog masking", () => {
  for (const h of ["localhost", "127.0.0.1", "127.0.1.1", "::1", "[::1]", "0.0.0.0", "10.0.0.8", "192.168.1.5", "172.16.0.1", "172.31.9.9", "printer.local", "llm.internal"]) {
    assert.equal(isInternalHost(h), true, `expected internal: ${h}`);
  }
  for (const h of ["api.openai.com", "172.32.0.1", "8.8.8.8", "example.com"]) {
    assert.equal(isInternalHost(h), false, `expected external: ${h}`);
  }

  assert.equal(safeError("HTTP 400 (context_length_exceeded)", 400), "HTTP 400 (context_length_exceeded)");
  assert.equal(safeError("HTTP 400 (token=SECRET_PII)", 400), "HTTP 400");
  assert.equal(safeError("HTTP 500 (internal_secret)", 500), "HTTP 500");

  const sql = fakeSql();
  const log = new ApiLog(sql);
  log.init();
  log.record({
    ts: Date.now(), kind: "embedding", service: "192.168.1.10", model: "qwen", method: "POST",
    host: "192.168.1.10", path: "/v1/embeddings", status: 200, ok: true, ttfbMs: 10, durationMs: 20,
    bytesIn: 10, bytesOut: 10, error: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, note: null,
  });
  const rows = log.list({});
  assert.equal(rows[0].host, "internal");
  assert.equal(rows[0].service, "内置向量服务");
});

test("#540/#548-1/#543/#622: installApiTracking treats 3xx as ok, extracts 4xx code, handles cancel cleanly, and masks internal hosts", async () => {
  const prevFetch = globalThis.fetch;
  let nextResp: (() => Promise<Response>) | null = null;
  globalThis.fetch = (async () => nextResp!()) as typeof fetch;
  installApiTracking();
  const trackedFetch = globalThis.fetch;

  const calls: ApiCall[] = [];
  const sink = { record: (c: ApiCall) => calls.push(c) };
  try {
    await withApiSink(sink, async () => {
      // 1. 302 redirect is ok and has no error
      nextResp = async () => new Response(null, { status: 302, headers: { location: "https://example.com/next" } });
      await trackedFetch("https://example.com/old");

      // 2. 400 JSON body preserves safe error code
      nextResp = async () => new Response(JSON.stringify({ error: { code: "context_length_exceeded", message: "secret user prompt" } }), {
        status: 400, headers: { "content-type": "application/json" },
      });
      const r400 = await withApiLabel({ kind: "llm", service: "OpenAI" }, () => trackedFetch("https://api.openai.com/v1/chat/completions", { method: "POST" }));
      await r400.text();

      // 3. Cancelled 404 stream preserves HTTP 404 without overwriting
      let cancelled404 = false;
      nextResp = async () => new Response(new ReadableStream<Uint8Array>({
        start(ctrl) { ctrl.enqueue(new TextEncoder().encode("not found")); },
        cancel() { cancelled404 = true; },
      }), { status: 404 });
      await assert.rejects(localExtract(new URL("https://example.com/missing")), /HTTP 404/);
      assert.equal(cancelled404, true, "localExtract must cancel unread 404 response body");

      // 4. Cancelled 200 stream records AbortError instead of RequestFailed
      nextResp = async () => new Response(new ReadableStream<Uint8Array>({
        start(ctrl) { ctrl.enqueue(new TextEncoder().encode("partial")); },
      }), { status: 200 });
      const r200 = await trackedFetch("https://example.com/stream");
      await r200.body!.cancel();

      // 5. Internal host is masked in host and service
      nextResp = async () => new Response("{}", { status: 200 });
      const rLocal = await withApiLabel({ kind: "llm" }, () => trackedFetch("http://127.0.0.1:8080/v1/chat/completions", { method: "POST" }));
      await rLocal.text();
    });

    assert.equal(calls.length, 5);
    assert.equal(calls[0].status, 302);
    assert.equal(calls[0].ok, true);
    assert.equal(calls[0].error, null);

    assert.equal(calls[1].status, 400);
    assert.equal(calls[1].ok, false);
    assert.equal(calls[1].error, "HTTP 400 (context_length_exceeded)");

    assert.equal(calls[2].status, 404);
    assert.equal(calls[2].ok, false);
    assert.equal(calls[2].error, "HTTP 404");

    assert.equal(calls[3].status, 200);
    assert.equal(calls[3].ok, false);
    assert.equal(calls[3].error, "AbortError");

    assert.equal(calls[4].host, "internal");
    assert.equal(calls[4].service, "内置模型");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("#548-1: unauthenticated Jina Reader 401/429 triggers 10-minute cooldown and falls back to localExtract", async () => {
  resetJinaCooldown();
  clearPageCache();
  const prevFetch = globalThis.fetch;
  const hitHosts: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const u = new URL(input instanceof Request ? input.url : String(input));
    hitHosts.push(u.hostname);
    if (u.hostname === "r.jina.ai") return new Response('{"error":"Unauthorized"}', { status: 401 });
    return new Response("<html><head><title>Direct Page</title></head><body><main><p>Hello fallback content</p></main></body></html>", {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }) as typeof fetch;
  try {
    const cfg: UserConfig = {
      ...emptyConfig(),
      services: [{ id: "jina1", name: "Jina Reader", kind: "jinaReader", baseURL: "https://r.jina.ai", model: "", language: "", extraHeaders: "" }],
      activeServiceIDs: { extract: "jina1" },
    };
    const ctx = { userId: "u1", signal: new AbortController().signal, secret: async () => "" };
    const p1 = await readWebPage(new URL("https://example.com/a"), cfg, ctx);
    assert.equal(p1.source, "本机");
    assert.match(p1.content, /Hello fallback content/);
    assert.deepEqual(hitHosts, ["r.jina.ai", "example.com"]);

    // Second URL during cooldown should skip r.jina.ai completely
    const p2 = await readWebPage(new URL("https://example.com/b"), cfg, ctx);
    assert.equal(p2.source, "本机");
    assert.deepEqual(hitHosts, ["r.jina.ai", "example.com", "example.com"]);
  } finally {
    globalThis.fetch = prevFetch;
    resetJinaCooldown();
    clearPageCache();
  }
});

// MARK: #542 & #548-3 — explore concurrency/dedup/streaming & memory circuit breaker

test("#542: runExploreSubagent caps memory_search concurrency, deduplicates identical calls, streams, and retries once on RequestFailed", async () => {
  let inflight = 0;
  let maxInflight = 0;
  let memRuns = 0;
  let llmAttempts = 0;
  let sawNoStream: boolean | undefined;

  const provider: Provider = {
    id: "p1", name: "Test", format: "openai", baseURL: "https://llm.example.test/v1",
    model: "test-model", stream: true, contextWindow: 128_000, maxTokens: 4096,
  };
  const fakeClient: LLMClient = {
    async complete(opts: CompleteOptions): Promise<LLMResult> {
      sawNoStream = opts.noStream;
      llmAttempts += 1;
      if (llmAttempts === 1) throw new Error("RequestFailed");
      if (llmAttempts === 2) {
        return {
          text: "", reasoning: "", stopReason: "tool_calls",
          toolCalls: [
            { id: "c1", name: "memory_search", arguments: JSON.stringify({ query: "q1", limit: 5 }) },
            { id: "c2", name: "memory_search", arguments: JSON.stringify({ limit: 5, query: "q1" }) }, // duplicate with reordered keys
            { id: "c3", name: "memory_search", arguments: JSON.stringify({ query: "q2" }) },
            { id: "c4", name: "memory_search", arguments: JSON.stringify({ query: "q3" }) },
            { id: "c5", name: "memory_search", arguments: JSON.stringify({ query: "q4" }) },
          ],
        };
      }
      return { text: "综合结论完成。", reasoning: "", toolCalls: [], stopReason: "stop" };
    },
  };

  const memTool: AgentToolDef = {
    name: "memory_search", description: "search", schema: { type: "object", properties: {} },
    where: "server", sideEffect: false,
    async run(args) {
      memRuns += 1;
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      await new Promise((r) => setTimeout(r, 20));
      inflight -= 1;
      return { text: `hit:${args.query}` };
    },
  };

  const ctx: ToolContext = {
    env: {} as Env, userId: "u1", convId: "c1", config: emptyConfig(),
    secret: async () => "", saveFile: async () => { throw new Error("unused"); },
    signal: new AbortController().signal, timeZone: "Asia/Shanghai",
    readBlob: async () => null, attachments: () => [],
  };

  const res = await runExploreSubagent({ question: "查资料", scope: "library" }, ctx, {
    parentTools: () => [memTool],
    resolveProvider: () => ({ provider, client: fakeClient, beforeSend: async () => undefined }),
    isParentTainted: () => false,
    language: "zh", timeZone: "Asia/Shanghai", nowText: () => "2026-12-31 10:00",
  });

  assert.equal(res.isError, undefined);
  assert.equal(sawNoStream, undefined, "noStream should not be forced to true");
  assert.equal(llmAttempts, 3, "should retry once on transient RequestFailed");
  assert.equal(memRuns, 4, "duplicate (toolName, normalizedArgs) call should be deduplicated");
  assert.ok(maxInflight <= 2, `memory_search concurrency should be <= 2, got ${maxInflight}`);
});

test("#548-3: MemoryService tightens TOOL_SEARCH_TIMEOUT, trips rerank circuit breaker after 2 timeouts, and reports degraded status", async (t) => {
  assert.deepEqual(TOOL_SEARCH_TIMEOUT, { embed: 5000, rerank: 6000 });
  const sql = fakeSql();
  const cfg: UserConfig = {
    ...emptyConfig(),
    services: [
      { id: "r1", name: "Rerank", kind: "rerankAPI", baseURL: "https://rerank.example.test/v1", model: "qwen3-reranker-4b", language: "", extraHeaders: "" },
    ],
    activeServiceIDs: { rerank: "r1" },
  };
  const svc = new MemoryService({
    sql, config: () => cfg, secret: async () => "k",
    complete: async () => "", readText: async () => null,
    note: () => undefined, changed: () => undefined, timeZone: () => "Asia/Shanghai",
  });
  svc.init();
  await svc.add("用户喜欢喝拿铁咖啡", "偏好", false, null, "测试");

  let rerankCalls = 0;
  t.mock.method(RerankClient.prototype, "rerank", async () => {
    rerankCalls += 1;
    const err = new Error("请求超时（6 秒）");
    err.name = "TimeoutError";
    throw err;
  });

  const statuses: string[] = [];
  const tool = svc.tools().find((x) => x.name === "memory_search")!;
  const ctx: ToolContext = {
    env: {} as Env, userId: "u1", convId: "c1", config: cfg,
    secret: async () => "k", saveFile: async () => { throw new Error("unused"); },
    signal: new AbortController().signal, timeZone: "Asia/Shanghai",
    readBlob: async () => null, attachments: () => [],
    reportStatus: (s) => statuses.push(s),
  };

  const r1 = await tool.run!({ query: "咖啡" }, ctx);
  const r2 = await tool.run!({ query: "咖啡" }, ctx);
  const r3 = await tool.run!({ query: "咖啡" }, ctx);

  assert.equal(rerankCalls, 2, "3rd call should be short-circuited by rerank circuit breaker");
  assert.match(r1.text, /拿铁咖啡/);
  assert.match(r3.text, /近期多次超时，已暂时跳过重排/);
  assert.ok(statuses.some((s) => s.includes("检索已降级")));
});

// MARK: #543 (llm part) — Auxiliary completeText context guard

test("#543: clampAuxiliaryText caps oversized input to safe budget and respects small contextWindow", () => {
  const bigProvider: Provider = {
    id: "p1", name: "Big", format: "openai", baseURL: "https://example.test/v1",
    model: "m", stream: false,
  };
  const huge = "开头" + "中".repeat(120_000) + "结尾";
  const clamped = clampAuxiliaryText(bigProvider, "system prompt", huge);
  assert.ok(clamped.length <= 48_000);
  assert.ok(clamped.startsWith("开头"));
  assert.ok(clamped.endsWith("结尾"));
  assert.match(clamped, /中间内容过长已省略/);

  const smallProvider: Provider = { ...bigProvider, contextWindow: 16_000, maxTokens: 2_000 };
  const clampedSmall = clampAuxiliaryText(smallProvider, "sys", huge);
  assert.ok(clampedSmall.length <= 5_000, `expected <= 5000 chars for 16k window, got ${clampedSmall.length}`);
});

// MARK: #544 — run_python user script exit code != HTTP 500

test("#544: run_python records non-zero user script exitCode as status 200 ok with exit code in note", async () => {
  const calls: ApiCall[] = [];
  const sink = { record: (c: ApiCall) => calls.push(c) };
  const makeBox = (runRes: Partial<RunResult>): SandboxHandle => ({
    prepare: async () => false,
    writeFile: async () => undefined,
    listFiles: async () => [],
    readFile: async () => new Uint8Array(),
    runPython: async () => ({ exitCode: 0, stdout: "", stderr: "", stdoutBytes: 0, stderrBytes: 0, timedOut: false, durationMs: 5, ...runRes }),
    abort: async () => undefined,
  });
  const ctx: ToolContext = {
    env: { SANDBOX: {} } as Env, userId: "u1", convId: "c1", config: emptyConfig(),
    secret: async () => "", saveFile: async () => { throw new Error("unused"); },
    signal: new AbortController().signal, timeZone: "Asia/Shanghai",
    readBlob: async () => null, attachments: () => [],
  };

  const t1 = sandboxTool({ SANDBOX: {} } as Env, () => makeBox({ exitCode: 2, stderr: "ValueError: bad" }))!;
  const out1 = await withApiSink(sink, () => t1.run!({ code: "raise ValueError('bad')" }, ctx));
  assert.equal(out1.isError, true, "tool output itself still indicates script error");
  assert.equal(calls[0].status, 200);
  assert.equal(calls[0].ok, true);
  assert.equal(calls[0].error, null);
  assert.match(calls[0].note ?? "", /脚本退出码 2/);

  const t2 = sandboxTool({ SANDBOX: {} } as Env, () => makeBox({ exitCode: 124, timedOut: true }))!;
  await withApiSink(sink, () => t2.run!({ code: "while True: pass" }, ctx));
  assert.equal(calls[1].status, 504);
  assert.equal(calls[1].ok, false);
});

// MARK: #547 — Reuse MCP session for search.parallel.ai

test("#547: parallelResults reuses cached MCPClient session across repeated calls", async () => {
  clearCachedMCPClients();
  const prevFetch = globalThis.fetch;
  const methods: string[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
    methods.push(body.method);
    if (body.method === "initialize") {
      return Response.json(
        { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "p", version: "1" } } },
        { headers: { "Mcp-Session-Id": "sess-1" } },
      );
    }
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    return Response.json({
      jsonrpc: "2.0", id: body.id,
      result: { content: [{ type: "text", text: JSON.stringify({ results: [{ title: "ok" }] }) }], isError: false },
    });
  }) as typeof fetch;

  try {
    const cfg: ServiceConfig = { id: "p", name: "Parallel", kind: "parallelSearch", baseURL: "", model: "", language: "", extraHeaders: "" };
    await parallelResults(cfg, "token-1", "web_search", { objective: "first" });
    await parallelResults(cfg, "token-1", "web_search", { objective: "second" });
    assert.deepEqual(methods, ["initialize", "notifications/initialized", "tools/call", "tools/call"]);

    // Changing token creates a distinct cached client
    await parallelResults(cfg, "token-2", "web_search", { objective: "third" });
    assert.equal(methods.filter((m) => m === "initialize").length, 2);
  } finally {
    globalThis.fetch = prevFetch;
    clearCachedMCPClients();
  }
});

// MARK: #548-2 — Short native-text PDF not misclassified as scanned OCR

function buildSimplePdf(pageText: string): Uint8Array {
  const escaped = pageText.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const stream = pageText ? `BT /F1 18 Tf 72 720 Td (${escaped}) Tj ET` : "";
  const objs = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj\n",
    "4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
    `5 0 obj << /Length ${stream.length} >> stream\n${stream}\nendstream endobj\n`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const o of objs) {
    offsets.push(pdf.length);
    pdf += o;
  }
  const xrefPos = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

test("#548-2: short native-text PDF page without raster images skips OCR while 0-text page still triggers OCR", async () => {
  let sandboxCalls = 0;
  const deps = {
    sandbox: () => { sandboxCalls += 1; return null; },
    newId: () => "id1",
  };
  const shortNative = await pdfText(buildSimplePdf("Cover"), deps);
  assert.equal(sandboxCalls, 0, "short native text page with no images should NOT invoke OCR");
  assert.equal(shortNative.ocrPages, 0);
  assert.deepEqual(shortNative.document.pending, []);
  assert.match(shortNative.text, /Cover/);

  const emptyPage = await pdfText(buildSimplePdf(""), deps);
  assert.equal(sandboxCalls, 1, "0-text page should still attempt OCR");
  assert.deepEqual(emptyPage.document.pending, [1]);
});

// MARK: #533 & #630-2 — Interactive run idle timeout & friendly HTTP 403

test("#533: expireWaiting closes interactive waiting runs after 24h and stalled running runs after 2h", () => {
  const now = Date.now();
  const runs: RunRecord[] = [
    {
      convId: "c-wait", state: "waiting_approval", step: 1, tainted: false, status: "", trigger: "user",
      updatedAt: now - INTERACTIVE_WAIT_MS - 1000, calls: [], pending: [{ kind: "approval", callId: "k1", name: "t", arguments: "{}", detail: "" }], results: {},
    } as unknown as RunRecord,
    {
      convId: "c-stalled", state: "running", step: 1, tainted: false, status: "", trigger: "user",
      updatedAt: now - STALLED_RUNNING_MS - 1000, calls: [], pending: [], results: {},
    } as unknown as RunRecord,
  ];
  const deleted: string[] = [];
  const notes: { convId: string; text: string }[] = [];
  const emitted: Record<string, unknown>[] = [];
  const finished: string[] = [];

  const r = new Runner({
    store: {
      runs: () => runs,
      run: (id: string) => runs.find((x) => x.convId === id) ?? null,
      deleteRun: (id: string) => { deleted.push(id); },
      upsertMessage: (convId: string, m: { text: string }) => { notes.push({ convId, text: m.text }); },
      runLog: () => null, saveRunLog: () => undefined, pruneRunLogs: () => undefined,
      config: () => ({ settings: {} }),
    },
    emit: (ev: Record<string, unknown>) => { emitted.push(ev); },
    finished: (run: RunRecord, status: string) => { finished.push(`${run.convId}:${status}`); },
    userId: () => "U",
  } as unknown as RunHost);

  assert.equal(r.nextWaitExpiry(), Math.min(runs[0].updatedAt + INTERACTIVE_WAIT_MS, runs[1].updatedAt + STALLED_RUNNING_MS));
  r.expireWaiting(now);

  assert.deepEqual(deleted.sort(), ["c-stalled", "c-wait"]);
  assert.equal(notes.length, 2);
  assert.ok(notes.every((n) => n.text === "长时间未操作，对话已自动结束"));
  assert.equal(emitted.filter((e) => e.type === "run" && e.run === null).length, 2);
  assert.deepEqual(finished.sort(), ["c-stalled:cancelled", "c-wait:cancelled"]);
});

test("#630-2: Runner converts HTTP 403 LLMError into friendly Chinese message", async () => {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("knowledge", { status: 403 })) as typeof fetch;
  try {
    const provider: Provider = {
      id: "p1", name: "Test", format: "openai", baseURL: "https://llm.example.test/v1",
      model: "m1", stream: false,
    };
    const cfg: UserConfig = { ...emptyConfig(), providers: [provider], selectedProviderID: "p1" };
    const msgs: { id: string; role: string; text: string; isNote?: boolean; toolCalls: unknown[]; isError: boolean; createdAt: number }[] = [
      { id: "u1", role: "user", text: "你好", isNote: false, toolCalls: [], isError: false, createdAt: Date.now() },
    ];
    let activeRun: RunRecord | null = {
      convId: "c1", state: "running", step: 0, tainted: false, status: "", trigger: "user",
      updatedAt: Date.now(), calls: [], pending: [], results: {},
    } as unknown as RunRecord;
    const notes: string[] = [];

    const runner = new Runner({
      env: {} as Env,
      userId: () => "u1",
      store: {
        config: () => cfg,
        overlay: () => null,
        runs: () => (activeRun ? [activeRun] : []),
        run: () => activeRun,
        saveRun: (x: RunRecord) => { activeRun = x; },
        deleteRun: () => { activeRun = null; },
        messages: () => msgs,
        indexedMessages: () => msgs.map((message, idx) => ({ idx: idx + 1, message })),
        lastUserMessage: () => msgs[0],
        lastMessage: () => msgs.at(-1),
        message: (_c: string, id: string) => msgs.find((m) => m.id === id) ?? null,
        upsertMessage: (_c: string, m: any) => {
          const i = msgs.findIndex((x) => x.id === m.id);
          if (i >= 0) msgs[i] = m; else msgs.push(m);
          if (m.isNote) notes.push(m.text);
        },
        deleteMessage: (id: string) => { const i = msgs.findIndex((x) => x.id === id); if (i >= 0) msgs.splice(i, 1); },
        conversation: () => ({ id: "c1", title: "测试" }),
        conversationAttachments: () => [],
        imagePageCache: () => new Map(),
        queued: () => [],
        takeQueued: () => [],
        runLog: () => null,
        saveRunLog: () => undefined,
        pruneRunLogs: () => undefined,
        summary: () => ({ text: "", upto: 0 }),
        saveSummary: () => undefined,
        getKV: () => null,
        setKV: () => undefined,
        clientTools: () => [],
      },
      memory: {
        recall: async () => ({ core: [], memories: [], chunks: [], pointers: [], degraded: null }),
        recallSection: () => "",
        coreSection: () => "",
        tools: () => [],
        afterTurn: async () => undefined,
      },
      secret: async () => "sk-test",
      saveFile: async () => { throw new Error("unused"); },
      readBlob: async () => null,
      emit: () => undefined,
      hasClients: () => true,
      isOnline: () => true,
      pickDevice: () => null,
      push: () => undefined,
      schedule: () => undefined,
      extraTools: () => [],
      finished: () => undefined,
    } as unknown as RunHost);

    runner.beginSlice();
    await Promise.all(runner.pump());
    assert.ok(notes.some((n) => n === "模型服务拒绝访问（HTTP 403），请检查账号权限、模型配额或联系管理员"), `got notes: ${JSON.stringify(notes)}`);
    assert.ok(!notes.some((n) => n.includes("knowledge")));
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// MARK: #556 — Recurring task `until` end date

test("#556: recurring task supports until end date, validates format, and auto-disables past until", () => {
  const tz = "Asia/Shanghai";
  assert.throws(() => normalizeSchedule({ type: "daily", time: "09:00", until: "2026-02-30" }, tz), /无效的结束日期/);
  assert.throws(() => normalizeSchedule({ type: "daily", time: "09:00", until: "2026/12/31" }, tz), /YYYY-MM-DD/);

  const sched = normalizeSchedule({ type: "daily", time: "09:00", until: "2026-12-31" }, tz);
  assert.equal((sched as { until?: string }).until, "2026-12-31");
  assert.match(describeSchedule(sched, tz), /至 2026-12-31/);

  // 2026-12-31 08:00 +08:00 -> still runs at 09:00 on 2026-12-31 (inclusive)
  const beforeEnd = Date.UTC(2026, 11, 31, 0, 0);
  const runOnEnd = nextRun(sched, beforeEnd, tz);
  assert.equal(runOnEnd, Date.UTC(2026, 11, 31, 1, 0));

  // After 2026-12-31 09:00 +08:00 -> next would be 2027-01-01 > until -> null
  assert.equal(nextRun(sched, runOnEnd!, tz), null);

  // fireDue auto-disables when nextRun returns null
  const task: ScheduledTask = {
    id: "T1", title: "日报", prompt: "写日报", schedule: sched as ScheduledTask["schedule"],
    timeZone: tz, enabled: true, convId: "C1", notify: true, createdAt: beforeEnd, nextRunAt: runOnEnd,
  };
  let savedTask: ScheduledTask | null = null;
  const svc = new TaskService({
    store: {
      tasks: () => [task],
      dueTasks: () => [task],
      saveTask: (t: ScheduledTask) => { savedTask = t; },
    } as any,
    timeZone: () => tz,
    emit: () => undefined,
    fire: () => true,
    reschedule: () => undefined,
  } as TaskHost);

  svc.fireDue(runOnEnd!);
  assert.equal(savedTask!.enabled, false);
  assert.equal(savedTask!.nextRunAt, null);

  const schemaProps = (svc.tools().find((t) => t.name === "schedule_task")!.schema as any).properties.schedule.properties;
  assert.ok(schemaProps.until, "schedule_task tool schema should expose until");
});

// MARK: #545 & #606 — Company & builtin skill display names

test("#545 & #606: CompanySkillRepository includes Chinese title and SkillsService infers builtin source without skill_sources row", async () => {
  // #545: companySkills
  const db = fakeSql();
  db.exec("CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT);CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);CREATE TABLE groups(id TEXT PRIMARY KEY);CREATE TABLE group_members(user_id TEXT,group_id TEXT);");
  db.exec("INSERT INTO members VALUES('owner','Owner','active'),('reader','Reader','active')");
  const spaces = new Spaces(db, () => undefined, true);
  spaces.ensureCommon("owner");
  spaces.ensureCompanyBrand("owner");
  const common = db.exec<{ space: string }>("SELECT space FROM space_categories WHERE category='common'").one().space;
  spaces.run("owner", "POST", ["spaces", common, "seedSkills"], { lang: "zh" });
  const repo = new CompanySkillRepository(spaces, () => ({ actor: "reader", admin: false, demo: false }), "o1", "公司", async () => "");
  const list = repo.list();
  const ppt = list.find((s) => s.name.includes("pptx"));
  assert.ok(ppt);
  assert.equal(ppt.name, "PPT 演示文稿 (pptx)");
  const brand = list.find((s) => s.brand);
  assert.equal(brand?.name, "企业品牌规范");

  // #606: personal builtin skill without skill_sources row
  const sql = fakeSql();
  const bucket = { get: async () => null, put: async () => undefined, delete: async () => undefined } as unknown as R2Bucket;
  const notes = new NotesService({ sql, bucket, blobPrefix: () => "u/", changed: () => undefined, timeZone: () => "Asia/Shanghai", settings: () => noteSettings({}) });
  notes.init();
  const skills = new SkillsService({ sql, bucket, notes });
  skills.init();
  await notes.saveMd({ path: "技能/pptx/SKILL.md", baseRev: 0, content: "---\nname: pptx\ndescription: PowerPoint\n---\nBody" }, "sync");
  const listed = skills.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].source, "builtin:pptx");
});

// MARK: #580 & #573 — Local-library meetings & calendar delete orphan meeting cleanup

test("#580: MeetingService supports local-library meetings without failing 404 or creating cloud notes", async () => {
  const sql = fakeSql();
  const blobs = new Map<string, Uint8Array>();
  const bucket = {
    put: async (k: string, v: Uint8Array) => { blobs.set(k, v); },
    get: async (k: string) => blobs.has(k) ? { arrayBuffer: async () => blobs.get(k)!.buffer } : null,
    delete: async (k: string | string[]) => { for (const x of Array.isArray(k) ? k : [k]) blobs.delete(x); },
  } as unknown as R2Bucket;
  let noteWrites = 0;
  const notes = {
    publishChanges: <T>(fn: () => Promise<T>) => fn(),
    find: () => { throw new Error("should not query server notes in local mode"); },
    saveMd: async () => { noteWrites += 1; throw new Error("should not create cloud note in local mode"); },
    folder: () => "转写",
    notify: () => undefined,
  } as unknown as NotesService;

  const meetings = new MeetingService({
    sql, bucket, blobPrefix: () => "u/meetings/", notes,
    settings: () => noteSettings({}), timeZone: () => "Asia/Shanghai",
    transcribe: async () => "大家好，开始评审第一季度的产品目标。",
    complete: async (_sys, user) => {
      assert.match(user, /第一季度的产品目标/);
      assert.match(user, /本地会议要点/);
      return "## 会议纪要\n- 评审 Q1 目标 [00:00]";
    },
    fileText: async () => "",
    splitAudio: null,
    wakeAt: () => undefined,
    changed: () => undefined,
    localLibrary: () => true,
  });
  meetings.init();

  const opened = await meetings.open({
    noteId: "local-note-1",
    notePath: "会议/2026-12-31 评审会.md",
    transcriptNoteId: "local-tr-1",
    title: "评审会",
    eventKey: "cal:ev-1",
  }, "mac");
  assert.equal(opened.created, true);
  assert.equal(opened.meeting.noteId, "LOCAL-NOTE-1");
  assert.equal(opened.meeting.notePath, "会议/2026-12-31 评审会.md");
  assert.equal(opened.meeting.transcriptId, "LOCAL-TR-1");
  assert.equal(opened.meeting.local, true);
  assert.equal(noteWrites, 0);

  // Re-opening same noteId returns existing meeting without error
  const reopened = await meetings.open({ noteId: "local-note-1" }, "mac");
  assert.equal(reopened.created, false);
  assert.equal(reopened.meeting.id, opened.meeting.id);

  // Upload audio chunk + transcribe into local transcript buffer
  await meetings.addChunk(opened.meeting.id, { session: "s1", track: "room", seq: 0, at: 1000, start: 1000, duration: 5000 }, new Uint8Array([1, 2, 3]), "audio/mp4");
  await meetings.pump();
  const tr = meetings.transcript(opened.meeting.id);
  assert.match(tr.transcript, /第一季度的产品目标/);

  // Enhance meeting using client-provided local note content + local transcript buffer
  const enhancedRaw = await meetings.enhance(opened.meeting.id, () => undefined, new AbortController().signal, "# 评审会\n\n本地会议要点");
  const enhanced = JSON.parse(enhancedRaw) as { content: string; noteId: string; path: string };
  assert.equal(enhanced.noteId, "LOCAL-NOTE-1");
  assert.equal(enhanced.path, "会议/2026-12-31 评审会.md");
  assert.match(enhanced.content, /会议纪要/);
  assert.equal(noteWrites, 0);
});

test("#573: CalendarService.remove cleans up unrecorded orphan meeting row while keeping recorded meetings", async () => {
  const sql = fakeSql();
  const bucket = { get: async () => null, put: async () => undefined, delete: async () => undefined } as unknown as R2Bucket;
  const notes = new NotesService({ sql, bucket, blobPrefix: () => "u/", changed: () => undefined, unindex: () => undefined, timeZone: () => "Asia/Shanghai", settings: () => noteSettings({}) });
  notes.init();
  const meetings = new MeetingService({
    sql, bucket, blobPrefix: () => "u/m/", notes,
    settings: () => noteSettings({}), timeZone: () => "Asia/Shanghai",
    transcribe: async () => "", complete: async () => "", fileText: async () => "",
    splitAudio: null, wakeAt: () => undefined, changed: () => undefined,
  });
  meetings.init();

  const deletedKeys: string[][] = [];
  const cal = new CalendarService({
    sql, library: () => notes, timeZone: () => "Asia/Shanghai",
    secret: async () => "", setSecret: async () => undefined,
    google: { configured: () => false, has: () => false } as unknown as GoogleAuth,
    changed: () => undefined,
    onEventDeleted: (keys) => deletedKeys.push(keys),
  });
  cal.init();

  const start1 = Date.UTC(2026, 11, 31, 2, 0);
  const start2 = Date.UTC(2026, 11, 31, 4, 0);
  const evEmpty = (await cal.create("internal", { title: "空会议", start: start1, end: start1 + 3600_000 }))!;
  const evRecorded = (await cal.create("internal", { title: "已录音会议", start: start2, end: start2 + 3600_000 }))!;

  const mEmpty = (await meetings.open({ eventKey: `cal:${evEmpty.meetingKey}`, title: evEmpty.title, start: evEmpty.start }, "web")).meeting;
  const mRecorded = (await meetings.open({ eventKey: `cal:${evRecorded.meetingKey}`, title: evRecorded.title, start: evRecorded.start }, "web")).meeting;
  await meetings.addChunk(mRecorded.id, { session: "s1", track: "room", seq: 0, at: start2, start: start2, duration: 1000 }, new Uint8Array([9, 9]), "audio/mp4");

  await cal.remove(evEmpty.id);
  await cal.remove(evRecorded.id);

  assert.equal(deletedKeys.length, 2);
  assert.throws(() => meetings.get(mEmpty.id), /会议不存在/, "unrecorded orphan meeting should be removed");
  assert.equal(meetings.get(mRecorded.id).id, mRecorded.id, "meeting with audio chunk must be preserved");
});

test("#556: a delayed alarm after local midnight disables expired schedules without firing", () => {
  for (const schedule of [{type:"daily",time:"23:00"}, {type:"monthly",day:31,time:"23:00"}, {type:"interval",minutes:60}]) {
    const task = {timeZone:"Asia/Shanghai", schedule:{...schedule,until:"2026-12-31"}, enabled:true,
      nextRunAt:Date.parse("2026-12-31T23:00:00+08:00"), lastRunAt:123};
    let saved = false;
    const svc = new TaskService({
      store:{dueTasks:()=>[task],saveTask:()=>{saved=true;},tasks:()=>[task]},
      timeZone:()=>"UTC", fire:()=>assert.fail("expired"), emit:()=>{}, reschedule:()=>{},
    } as unknown as TaskHost);
    assert.equal(svc.fireDue(Date.parse("2026-12-31T16:00:00Z")),0);
    assert.ok(saved);
    assert.equal(task.enabled,false);
    assert.equal(task.nextRunAt,null);
    assert.equal(task.lastRunAt,123);
  }
});

test("#573 / #580: rebind only the missing local event note and retain transcript data", async () => {
  const svc = new MeetingService({sql:fakeSql(), notes:{},localLibrary:()=>true, changed:()=>{},
    timeZone:()=>"UTC", settings:()=>noteSettings({})} as any);
  svc.init();
  const input = {title:"周会", eventKey:"cal:1", start:Date.now(), noteId:"A", notePath:"a.md"};
  const {meeting} = await svc.open(input,null);
  await svc.importTranscript(meeting.id,{text:"保留这段转写"});
  const next = {...input,noteId:"B", notePath:"b.md",replaceLocalNoteId:"A"};
  const rebound = (await svc.open(next,null)).meeting;
  assert.equal(rebound.id,meeting.id);
  assert.equal(rebound.noteId,"B");
  assert.equal(rebound.notePath,"b.md");
  assert.equal(rebound.transcriptId,meeting.transcriptId);
  assert.match(svc.transcript(rebound.id).transcript,/保留这段转写/);
  await assert.rejects(svc.open({...next,noteId:"C"},null),/已变化/);
  const other = await svc.open({...input,eventKey:null,noteId:"D"},null);
  assert.equal(other.meeting.noteId,"D");
  assert.notEqual(other.meeting.id,meeting.id);
});
