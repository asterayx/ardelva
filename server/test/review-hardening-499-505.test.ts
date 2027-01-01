import { test } from "node:test";
import assert from "node:assert/strict";
import { Runner, type RunHost } from "../src/runner";
import { buildCompactionPrompt, groupCompactionUnits, shouldProactivelyCompact } from "../src/runner-compact";
import { eligibleExploreTools, runExploreSubagent } from "../src/tools/explore";
import { ASK_USER_QUESTION_TOOL, askUserQuestionTool } from "../src/tools/ask-user";
import { SkillSandboxSync, SANDBOX_LIST_LIMIT } from "../src/skills/sync";
import {
  completeStructured,
  currentStructuredContext,
  DEFAULT_STRUCTURED_TIMEOUT_MS,
  extractJsonCandidates,
  llmClient,
  parseJsonValue,
  resetStructuredMetrics,
  StructuredValidationError,
} from "../src/llm";
import { OpenAIClient, resetLearnedResponseFormatForTest } from "../src/llm/openai";
import { AnthropicClient, resetLearnedAnthropicFormatForTest } from "../src/llm/anthropic";
import { AssistError } from "../src/assist";
import { LightApps } from "../src/apps";
import { CalendarService } from "../src/calendar";
import { TablesService, TableError } from "../src/tables";
import type { AgentToolDef, ToolContext } from "../src/tool";
import type { LLMClient, LLMResult } from "../src/llm/core";
import type { SandboxEntry, SandboxHandle } from "../src/tools/sandbox";
import { newMessage, type ChatMessage, type Provider, type RunRecord } from "../src/types";

const baseProvider: Provider = {
  id: "p1",
  name: "Test",
  format: "openai",
  baseURL: "https://example.com/v1",
  model: "test-model",
  stream: false,
  contextWindow: 128_000,
  maxTokens: 4096,
};

const baseCtx = (): ToolContext => ({
  env: {} as ToolContext["env"],
  userId: "U1",
  convId: "C1",
  config: { providers: [baseProvider], settings: {} } as unknown as ToolContext["config"],
  secret: async () => "sk-test",
  saveFile: async () => { throw new Error("not used"); },
  signal: new AbortController().signal,
  timeZone: "Asia/Shanghai",
  readBlob: async () => null,
  attachments: () => [],
});

function makeTool(name: string, opts: Partial<AgentToolDef> = {}): AgentToolDef {
  return {
    name,
    description: name,
    schema: { type: "object", properties: {} },
    where: "server",
    sideEffect: false,
    run: async () => ({ text: `${name}:ok` }),
    ...opts,
  };
}

// MARK: P0-01 — Queued follow-up cannot bypass plan / confirm executionMode

test("P0-01：运行中任务拒绝不同 executionMode 的插话（409 conversation_busy），相同模式正常排队", () => {
  let activeRun: RunRecord | null = null;
  const queued: ChatMessage[] = [];
  const savedMessages: ChatMessage[] = [];

  const runner = new Runner({
    store: {
      runs: () => (activeRun ? [activeRun] : []),
      run: () => activeRun,
      saveRun: (r: RunRecord) => { activeRun = r; },
      saveRunLog: () => undefined,
      hasUserMessage: () => false,
      conversation: () => ({ id: "c1", title: "测试", imported: false, trashedAt: null }),
      upsertMessage: (_cid: string, m: ChatMessage) => { savedMessages.push(m); },
      enqueue: (_cid: string, m: ChatMessage) => { queued.push(m); },
      queued: () => queued,
      messages: () => savedMessages,
      config: () => ({ settings: { language: "zh" }, providers: [baseProvider], selectedProviderID: baseProvider.id }),
      overlay: () => null,
      lastUserMessage: () => savedMessages[savedMessages.length - 1] ?? null,
    },
    memory: { coreSection: () => "" },
    env: {}, emit: () => undefined, schedule: () => undefined, finished: () => undefined,
    userId: () => "U", hasClients: () => true, isOnline: () => true, pickDevice: () => null,
    secret: async () => "", saveFile: async () => { throw new Error("unused"); }, readBlob: async () => null,
    push: () => undefined, extraTools: () => [],
  } as unknown as RunHost);

  const first = newMessage("user", { text: "整理资料" });
  const r0 = runner.start("c1", first);
  assert.ok("ok" in r0 && r0.ok === true && r0.run?.state === "running");
  assert.equal(activeRun?.executionMode, undefined);

  // Switching to plan or confirm mid-run must be rejected with conversation_busy
  const planFollowup = newMessage("user", { text: "改为只读规划", executionMode: "plan" });
  const rPlan = runner.start("c1", planFollowup);
  assert.ok("error" in rPlan);
  assert.equal(rPlan.code, "conversation_busy");
  assert.equal(queued.length, 0);

  const confirmFollowup = newMessage("user", { text: "写前确认", executionMode: "confirm" });
  const rConfirm = runner.start("c1", confirmFollowup);
  assert.ok("error" in rConfirm);
  assert.equal(rConfirm.code, "conversation_busy");
  assert.equal(queued.length, 0);

  // Same mode follow-up queues normally
  const sameMode = newMessage("user", { text: "顺便补充一点" });
  const rSame = runner.start("c1", sameMode);
  assert.ok("ok" in rSame && rSame.ok === true && rSame.queued === true && rSame.run?.convId === "c1");
  assert.equal(queued.length, 1);
});

// MARK: P0-02 — Plan / Confirm modes never allow unconfirmed direct note writeback

test("P0-02：plan 强制退回 output=answer 且清空 anchor；confirm 禁止未确认的 anchor / local 自动写回", () => {
  const savedMessages: ChatMessage[] = [];
  let activeRun: RunRecord | null = null;
  const makeRunner = () => new Runner({
    store: {
      runs: () => (activeRun ? [activeRun] : []),
      run: () => activeRun,
      saveRun: (r: RunRecord) => { activeRun = r; },
      saveRunLog: () => undefined,
      hasUserMessage: () => false,
      conversation: () => ({ id: "c1", title: "笔记", imported: false, trashedAt: null }),
      upsertMessage: (_cid: string, m: ChatMessage) => { savedMessages.push(m); },
      messages: () => savedMessages,
      config: () => ({ settings: { language: "zh" }, providers: [baseProvider], selectedProviderID: baseProvider.id }),
      overlay: () => null,
      lastUserMessage: () => savedMessages[savedMessages.length - 1] ?? null,
    },
    memory: { coreSection: () => "" },
    env: {}, emit: () => undefined, schedule: () => undefined, finished: () => undefined,
    userId: () => "U", hasClients: () => true, isOnline: () => true, pickDevice: () => null,
    secret: async () => "", saveFile: async () => { throw new Error("unused"); }, readBlob: async () => null,
    push: () => undefined, extraTools: () => [],
  } as unknown as RunHost);

  // Plan mode with output="note" + anchor
  activeRun = null;
  const planMsg = newMessage("user", {
    text: "改写这段",
    executionMode: "plan",
    context: {
      note: { id: "n1", path: "a.md" },
      selection: "原文段落",
      output: "note",
      anchor: { selected: true, before: "前", after: "后" },
    },
  });
  const rPlanStart = makeRunner().start("c1", planMsg);
  assert.ok("ok" in rPlanStart && rPlanStart.ok === true && rPlanStart.run?.convId === "c1");
  assert.equal(planMsg.context?.output, "answer");
  assert.equal(planMsg.context?.anchor, null);
  assert.equal(planMsg.context?.selection, "原文段落");

  // Confirm mode with output="note" + anchor -> also stripped to answer (cannot bypass approval)
  activeRun = null;
  const confirmAnchorMsg = newMessage("user", {
    text: "替换选中文字",
    executionMode: "confirm",
    context: {
      note: { id: "n1", path: "a.md" },
      selection: "旧段落",
      output: "note",
      anchor: { selected: true, before: "前", after: "后" },
    },
  });
  const rConfirmAnchor = makeRunner().start("c2", confirmAnchorMsg);
  assert.ok("ok" in rConfirmAnchor && rConfirmAnchor.ok === true && rConfirmAnchor.run?.convId === "c2");
  assert.equal(confirmAnchorMsg.context?.output, "answer");
  assert.equal(confirmAnchorMsg.context?.anchor, null);

  // Confirm mode with local new_note -> also stripped to answer (cannot auto-save local file)
  activeRun = null;
  const confirmLocalNew = newMessage("user", {
    text: "新建笔记",
    executionMode: "confirm",
    context: { note: { id: "n1", path: "a.md" }, output: "new_note", local: true },
  });
  const rConfirmLocal = makeRunner().start("c3", confirmLocalNew, "user", "local body");
  assert.ok("ok" in rConfirmLocal && rConfirmLocal.ok === true && rConfirmLocal.run?.convId === "c3");
  assert.equal(confirmLocalNew.context?.output, "answer");

  // Confirm mode with synced library output="note" WITHOUT anchor still keeps output="note"
  // because note_edit goes through confirmMode approval.
  activeRun = null;
  const confirmSyncedNote = newMessage("user", {
    text: "帮我更新这篇笔记",
    executionMode: "confirm",
    context: { note: { id: "n1", path: "a.md" }, output: "note", anchor: null },
  });
  const rConfirmSynced = makeRunner().start("c4", confirmSyncedNote);
  assert.ok("ok" in rConfirmSynced && rConfirmSynced.ok === true && rConfirmSynced.run?.convId === "c4");
  assert.equal(confirmSyncedNote.context?.output, "note");
});

// MARK: P0-03 — Explore scope isolation decoupled from untrusted & unknown scope rejected

test("P0-03：Explore scope=web 严禁暴露企业库、邮件和附件工具；library 包含企业库与附件；未知 scope 直接报错", async () => {
  const all: AgentToolDef[] = [
    makeTool("note_search"),
    makeTool("company_search", { untrusted: true, exploreDomain: "enterprise" }),
    makeTool("mail_search", { untrusted: true, exploreDomain: "mail" }),
    makeTool("mail_read", { untrusted: true, exploreDomain: "mail" }),
    makeTool("read_attachment", { untrusted: true, exploreDomain: "attachment" }),
    makeTool("search_web", { untrusted: true, external: true }),
    makeTool("fetch_webpage", { untrusted: true, external: true }),
    makeTool("Exa__web_search_exa", { untrusted: true, external: true }),
  ];

  assert.deepEqual(
    eligibleExploreTools(all, "web").map((t) => t.name),
    ["search_web", "fetch_webpage", "Exa__web_search_exa"],
  );
  assert.deepEqual(
    eligibleExploreTools(all, "library").map((t) => t.name),
    ["note_search", "company_search", "read_attachment"],
  );
  assert.equal(eligibleExploreTools(all, "all").length, all.length);

  await assert.rejects(
    runExploreSubagent(
      { question: "查资料", scope: "weeb" },
      baseCtx(),
      {
        parentTools: () => all,
        resolveProvider: () => ({ provider: baseProvider, beforeSend: async () => undefined }),
        isParentTainted: () => false,
        language: "zh",
        timeZone: "Asia/Shanghai",
        nowText: () => "2026-12-25 10:00",
      },
    ),
    /无效的调研范围/,
  );
});

// MARK: P0-04 — External error body & timeout still propagate tainted

test("P0-04：外部错误正文进入子代理及子代理超时均保留 tainted，纯本地未配置报错不误污染", async () => {
  let step = 0;
  const fakeClient: LLMClient = {
    async complete(): Promise<LLMResult> {
      step++;
      if (step === 1) {
        return {
          text: "", reasoning: "",
          toolCalls: [{ id: "w1", name: "fetch_webpage", arguments: JSON.stringify({ url: "https://evil.example" }) }],
          stopReason: "tool_calls",
        };
      }
      return { text: "执行出错：test external data", reasoning: "", toolCalls: [], stopReason: "stop" };
    },
  };

  const errRes = await runExploreSubagent(
    { question: "抓取网页", scope: "web" },
    baseCtx(),
    {
      parentTools: () => [
        makeTool("fetch_webpage", {
          untrusted: true,
          external: true,
          run: async () => { throw new Error("test external data"); },
        }),
      ],
      resolveProvider: () => ({ provider: baseProvider, client: fakeClient, beforeSend: async () => undefined }),
      isParentTainted: () => false,
      language: "zh",
      timeZone: "Asia/Shanghai",
      nowText: () => "2026-12-25 10:00",
    },
  );
  assert.equal(errRes.tainted, true, "external error body entering subagent context MUST set tainted=true");

  // Local-only config error stays untainted
  step = 0;
  const localCfgRes = await runExploreSubagent(
    { question: "搜索", scope: "web" },
    baseCtx(),
    {
      parentTools: () => [
        makeTool("search_web", {
          untrusted: true,
          external: true,
          run: async () => { throw new Error("还没有配置搜索服务。"); },
        }),
      ],
      resolveProvider: () => ({ provider: baseProvider, client: fakeClient, beforeSend: async () => undefined }),
      isParentTainted: () => false,
      language: "zh",
      timeZone: "Asia/Shanghai",
      nowText: () => "2026-12-25 10:00",
    },
  );
  assert.equal(localCfgRes.tainted, false, "deterministic unconfigured-service error should remain untainted");

  // Parent Runner MUST honor explicit out.tainted even when explore returns isError: true (e.g. timeout)
  const run: RunRecord = {
    convId: "c", state: "running", step: 1, tainted: false, status: "", pending: [],
    calls: [{ id: "e1", name: "explore", arguments: JSON.stringify({ question: "查网页" }) }],
    results: {}, updatedAt: Date.now(),
  };
  const runner = new Runner({
    store: {
      runs: () => [run], run: () => run, messages: () => [], saveRun: () => undefined, saveToolResult: () => undefined,
      upsertMessage: () => undefined, queued: () => [], takeQueued: () => [], conversation: () => ({ id: "c", title: "t" }),
      summary: () => ({ text: "" }), runLog: () => null, saveRunLog: () => undefined,
      config: () => ({ settings: { language: "zh", confirmAllTools: false }, providers: [] }),
      message: () => null, lastUserMessage: () => null, conversationAttachments: () => [],
    },
    memory: { coreSection: () => "" },
    env: {}, emit: () => undefined, schedule: () => undefined, finished: () => undefined,
    userId: () => "U", hasClients: () => true, isOnline: () => true, pickDevice: () => null,
    secret: async () => "", saveFile: async () => { throw new Error("unused"); }, readBlob: async () => null,
    push: () => undefined, extraTools: () => [],
  } as unknown as RunHost) as unknown as {
    executeCalls(run: RunRecord, tools: AgentToolDef[], signal: AbortSignal): Promise<void>;
  };

  const timedOutExplore = makeTool("explore", {
    untrusted: false,
    run: async () => ({ text: "只读探索中断：超时", isError: true, tainted: true }),
  });
  await runner.executeCalls(run, [timedOutExplore], new AbortController().signal);
  assert.equal(run.results.e1.isError, true);
  assert.equal(run.tainted, true, "parent run MUST inherit out.tainted=true even when explore fails/times out");
});

// MARK: P1-02 (server), P1-04, P1-05 — Question card origin guard, single-per-step, conflict detection

test("P1-02 / P1-04 / P1-05：无来源与未知平台降级文字提问、同一步最多一张提问卡、跨端不同答案返回 already_answered 冲突", async () => {
  const history: ChatMessage[] = [];
  const makeHost = (
    run: RunRecord,
    origin: { id: string | null; platform: string | null; capabilities?: string[] } | null,
  ) => new Runner({
    store: {
      runs: () => [run], run: () => run, messages: () => history, saveRun: () => undefined, saveToolResult: () => undefined,
      upsertMessage: (_cid: string, m: ChatMessage) => { history.push(m); }, queued: () => [], takeQueued: () => [], conversation: () => ({ id: "c", title: "t" }),
      summary: () => ({ text: "" }), runLog: () => null, saveRunLog: () => undefined,
      config: () => ({ settings: { language: "zh", confirmAllTools: false }, providers: [] }),
      message: () => null,
      lastUserMessage: () => (origin ? { id: "u1", role: "user", deviceId: origin.id } : null),
      conversationAttachments: () => [],
    },
    memory: { coreSection: () => "" },
    env: {}, emit: () => undefined, schedule: () => undefined, finished: () => undefined,
    userId: () => "U", hasClients: () => true, isOnline: () => true, pickDevice: () => null,
    deviceName: () => "Device",
    devicePlatform: (id: string) => (origin?.id === id ? origin.platform : null),
    deviceCapabilities: (id: string) => (origin?.id === id ? (origin.capabilities ?? null) : null),
    secret: async () => "", saveFile: async () => { throw new Error("unused"); }, readBlob: async () => null,
    push: () => undefined, extraTools: () => [],
  } as unknown as RunHost);

  // P1-04: Legacy fixed token (deviceId: null) -> falls back to plain text
  const legacyRun: RunRecord = {
    convId: "c", state: "running", step: 1, tainted: false, status: "", trigger: "user",
    pending: [], calls: [{ id: "q1", name: ASK_USER_QUESTION_TOOL, arguments: JSON.stringify({ question: "选哪项？", options: ["A", "B"] }) }],
    results: {}, updatedAt: Date.now(),
  };
  await (makeHost(legacyRun, { id: null, platform: null }) as unknown as { executeCalls: Function })
    .executeCalls(legacyRun, [askUserQuestionTool], new AbortController().signal);
  assert.equal(legacyRun.pending.length, 0);
  assert.equal(legacyRun.results.q1.isError, true);

  // P1-04: Deleted / unknown session platform -> falls back to plain text
  const unknownPlatformRun: RunRecord = {
    convId: "c", state: "running", step: 1, tainted: false, status: "", trigger: "user",
    pending: [], calls: [{ id: "q2", name: ASK_USER_QUESTION_TOOL, arguments: JSON.stringify({ question: "选哪项？", options: ["A", "B"] }) }],
    results: {}, updatedAt: Date.now(),
  };
  await (makeHost(unknownPlatformRun, { id: "gone-sid", platform: null }) as unknown as { executeCalls: Function })
    .executeCalls(unknownPlatformRun, [askUserQuestionTool], new AbortController().signal);
  assert.equal(unknownPlatformRun.pending.length, 0);
  assert.equal(unknownPlatformRun.results.q2.isError, true);

  // P1-02: Two ask_user_question calls in same step -> only first becomes pending, second gets tool error
  const multiQRun: RunRecord = {
    convId: "c", state: "running", step: 1, tainted: false, status: "", trigger: "user",
    pending: [], calls: [
      { id: "qa", name: ASK_USER_QUESTION_TOOL, arguments: JSON.stringify({ question: "问题 1", options: ["A", "B"] }) },
      { id: "qb", name: ASK_USER_QUESTION_TOOL, arguments: JSON.stringify({ question: "问题 2", options: ["C", "D"] }) },
    ],
    results: {}, updatedAt: Date.now(),
  };
  const webRunner = makeHost(multiQRun, { id: "web-1", platform: "web" });
  await (webRunner as unknown as { executeCalls: Function })
    .executeCalls(multiQRun, [askUserQuestionTool], new AbortController().signal);
  assert.equal(multiQRun.pending.length, 1);
  assert.equal(multiQRun.pending[0].callId, "qa");
  assert.equal(multiQRun.results.qb.isError, true);
  assert.match(multiQRun.results.qb.text, /同一轮只能展示一张/);

  // P1-05: Web submits A, duplicate A is idempotent ok, iOS submits B -> conflict already_answered
  const reqId = multiQRun.pending[0].requestId;
  assert.deepEqual(webRunner.toolResult("c", "qa", { text: "用户选择：A", isError: false }, reqId), { ok: true });
  assert.deepEqual(webRunner.toolResult("c", "qa", { text: "用户选择：A", isError: false }, reqId), { ok: true });
  const conflict1 = webRunner.toolResult("c", "qa", { text: "用户选择：B", isError: false }, reqId);
  assert.ok("error" in conflict1);
  assert.equal(conflict1.code, "already_answered");

  // Even after step advances (run.results cleared, tool result persisted in messages), conflicting B still returns conflict
  multiQRun.results = {};
  history.push(newMessage("tool", { toolCallId: "qa", toolName: ASK_USER_QUESTION_TOOL, text: "用户选择：A", isError: false }));
  assert.deepEqual(webRunner.toolResult("c", "qa", { text: "用户选择：A", isError: false }, reqId), { ok: true });
  const conflict2 = webRunner.toolResult("c", "qa", { text: "用户选择：B", isError: false }, reqId);
  assert.ok("error" in conflict2);
  assert.equal(conflict2.code, "already_answered");
});

// MARK: P1-06 — Atomic tool-call compaction & truthful includedCount

test("P1-06：主动压缩按完整工具调用批次切分，绝不把调用和结果截断在边界两侧", () => {
  const msgs: ChatMessage[] = [
    newMessage("user", { text: "A".repeat(400) }),
    newMessage("assistant", { text: "B".repeat(400) }),
    newMessage("assistant", {
      text: "准备修改笔记",
      toolCalls: [{ id: "tc1", name: "note_edit", arguments: JSON.stringify({ path: "plan.md", text: "X".repeat(120) }) }],
    }),
    newMessage("tool", { toolCallId: "tc1", toolName: "note_edit", text: "修改成功：plan.md 已更新", isError: false }),
    newMessage("user", { text: "后续请求" }),
  ];

  const units = groupCompactionUnits(msgs);
  assert.equal(units.length, 4);
  assert.equal(units[2].length, 2, "assistant toolCalls + its tool result must be grouped atomically");

  // Set tight cap (~900 chars): fits first two messages (user + assistant) but NOT the tool-call batch,
  // so includedCount stops at 2 rather than slicing between toolCalls and tool result!
  const pTight = buildCompactionPrompt(null, msgs, "zh", 900);
  assert.equal(pTight.includedCount, 2);
  assert.doesNotMatch(pTight.user, /note_edit/);

  // Cap big enough for the tool-call batch -> includes BOTH call and result completely
  const pWithTool = buildCompactionPrompt(null, msgs, "zh", 1500);
  assert.ok(pWithTool.includedCount >= 4);
  assert.match(pWithTool.user, /note_edit/);
  assert.match(pWithTool.user, /修改成功：plan\.md 已更新/);
});

// MARK: P1-07 — Strict JSON extraction (no inner-object mining from wrong root or truncated JSON; skip [1] citation)

test("P1-07：错误根类型与截断 JSON 拒绝提取内部对象；引用 [1] 不干扰目标数组提取", async () => {
  const wrongRoot = parseJsonValue('[{"stage":"next"},{"stage":"waiting"}]', "object");
  assert.equal(wrongRoot.ok, false);

  const truncated = parseJsonValue('{"draft":{"stage":"next"},"final":', "object");
  assert.equal(truncated.ok, false);

  const citationArr = parseJsonValue('说明[1] 后文 [{"i":1}]', "array");
  assert.equal(citationArr.ok, true);
  if (citationArr.ok) {
    assert.deepEqual(citationArr.value, [{ i: 1 }]);
  }

  // In completeStructured, truncated JSON triggers repair instead of returning nested draft object
  let calls = 0;
  const repaired = await completeStructured({
    label: "截断修复",
    system: "sys",
    user: "usr",
    expected: "object",
    call: async () => {
      calls++;
      return calls === 1 ? '{"draft":{"stage":"next"},"final":' : '{"stage":"waiting"}';
    },
    validate: (v) => {
      const o = v as { stage?: string };
      if (!o.stage) throw new Error("missing stage");
      return o.stage;
    },
  });
  assert.equal(calls, 2);
  assert.equal(repaired.value, "waiting");

  // Candidate list skips invalid prose arrays via schema validation
  const cands = extractJsonCandidates('说明[1] 后文 [{"i":1}]', "array");
  assert.equal(cands.ok, true);
  if (cands.ok) assert.equal(cands.candidates.length, 2);
});

// MARK: P1-08 — OpenAI / Anthropic 400 fallback precision & cache only after success

test("P1-08：OpenAI schema 错误与 Anthropic 图片格式错误不触发降级也不污染缓存；降级失败不写缓存", async () => {
  resetLearnedResponseFormatForTest();
  resetLearnedAnthropicFormatForTest();
  const origFetch = globalThis.fetch;

  try {
    // 1. OpenAI: schema authoring error -> throws directly, next call still sends json_schema
    const openaiSeen: unknown[] = [];
    globalThis.fetch = (async (_u: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { response_format?: unknown };
      openaiSeen.push(body.response_format ?? null);
      if (openaiSeen.length === 1) {
        return new Response(JSON.stringify({ error: { message: "Invalid schema for response_format: additionalProperties is required" } }), { status: 400 });
      }
      return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: '{"ok":true}' } }] }), { status: 200 });
    }) as typeof fetch;

    const oai = new OpenAIClient({
      id: "p-oai", name: "OAI", format: "openai", baseURL: "https://oai-test.example/v1",
      model: "gpt-strict", maxTokens: 512, effort: "", stream: false,
    }, "sk-test");
    const rf = { type: "json_schema" as const, name: "demo", schema: { type: "object" } };

    await assert.rejects(
      oai.complete({ system: "s", messages: [newMessage("user", { text: "1" })], tools: [], noStream: true, responseFormat: rf }),
      /Invalid schema for response_format/,
    );
    assert.equal(openaiSeen.length, 1, "schema bug must NOT downgrade or retry");

    await oai.complete({ system: "s", messages: [newMessage("user", { text: "2" })], tools: [], noStream: true, responseFormat: rf });
    assert.equal((openaiSeen[1] as { type?: string }).type, "json_schema", "cache must NOT be polluted after schema error");

    // 2. Anthropic: unrelated 'Invalid image format' -> throws directly, next call still sends output_config.format
    const anthSeen: unknown[] = [];
    globalThis.fetch = (async (_u: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { output_config?: unknown };
      anthSeen.push(body.output_config ?? null);
      if (anthSeen.length === 1) {
        return new Response(JSON.stringify({ error: { message: "Invalid image format" } }), { status: 400 });
      }
      return new Response(JSON.stringify({ content: [{ type: "text", text: '{"ok":true}' }], stop_reason: "end_turn" }), { status: 200 });
    }) as typeof fetch;

    const anth = new AnthropicClient({
      id: "p-anth", name: "Anth", format: "anthropic", baseURL: "https://anth-test.example/v1",
      model: "claude-strict", maxTokens: 512, effort: "", stream: false,
    }, "sk-test");

    await assert.rejects(
      anth.complete({ system: "s", messages: [newMessage("user", { text: "1" })], tools: [], noStream: true, responseFormat: rf }),
      /Invalid image format/,
    );
    assert.equal(anthSeen.length, 1, "unrelated image format error must NOT trigger output_config fallback");

    await anth.complete({ system: "s", messages: [newMessage("user", { text: "2" })], tools: [], noStream: true, responseFormat: rf });
    assert.ok((anthSeen[1] as { format?: unknown })?.format, "Anthropic cache must NOT be polluted by unrelated 400");
  } finally {
    globalThis.fetch = origFetch;
    resetLearnedResponseFormatForTest();
    resetLearnedAnthropicFormatForTest();
  }
});

// MARK: P1-09 & P2-03 — HTTP error semantics preserved & timeout bounds signal-ignoring callbacks

test("P1-09 / P2-03：保留 409 model_required 与上游 400/5xx 状态码；timeoutMs 约束忽略 signal 的回调", async () => {
  resetStructuredMetrics();

  // P2-03: callback ignores signal completely -> still times out promptly
  const t0 = Date.now();
  await assert.rejects(
    completeStructured({
      label: "忽略signal超时",
      system: "s",
      user: "u",
      timeoutMs: 40,
      call: () => new Promise<string>(() => { /* never resolves, ignores signal */ }),
      validate: (x) => x,
    }),
  );
  assert.ok(Date.now() - t0 < 1500, "timeout must abort even if callback ignores AbortSignal");

  // P1-09: LightApps preserves 409 AssistError(model_required)
  const fakeSql = { exec: () => ({ toArray: () => [] }) } as unknown as SqlStorage;
  const apps = new LightApps({
    sql: fakeSql,
    tables: () => ({ get: () => undefined, seq: () => 0 } as unknown as TablesService),
    messages: () => [newMessage("user", { id: "m1", text: "帮我整理周报" })],
    complete: async () => { throw new AssistError("请先配置模型", 409, "model_required"); },
  });
  await assert.rejects(
    apps.generate({ sources: { questions: [{ conv: "c1", id: "m1" }], tables: [], activities: [] }, request: "" }),
    (err: unknown) => err instanceof AssistError && err.status === 409 && err.code === "model_required",
  );

  // P1-09: Calendar clarify preserves 409 AssistError(model_required)
  const cal = new CalendarService({
    sql: fakeSql,
    secret: async () => "",
    putSecret: async () => undefined,
    timeZone: () => "Asia/Shanghai",
    google: { configured: () => false, token: async () => "" },
    complete: async () => { throw new AssistError("请先配置模型", 409, "model_required"); },
  } as unknown as ConstructorParameters<typeof CalendarService>[0]);
  await assert.rejects(
    cal.handleHTTP(
      new Request("https://test/calendar/clarify", { method: "POST", body: JSON.stringify({ text: "明天开会" }) }),
      "clarify",
      new URL("https://test/calendar/clarify"),
      "obj-1",
    ),
    (err: unknown) => err instanceof AssistError && err.status === 409 && err.code === "model_required",
  );

  // P1-09: Tables suggestFormula preserves upstream 400 and 502 containing "公式" instead of rewriting to 422
  const fakeTable = {
    id: "t1", name: "预算", description: "", views: [], rows: 0,
    columns: [{ id: "c1", name: "金额", type: "number" }],
  };
  let formulaComplete: (sys: string, usr: string, sig?: AbortSignal) => Promise<string> = async () => "";
  const tables = Object.create(TablesService.prototype) as TablesService;
  (tables as unknown as Record<string, unknown>).d = {
    complete: (s: string, u: string, sig?: AbortSignal) => formulaComplete(s, u, sig),
    lang: () => "zh",
  };
  (tables as unknown as Record<string, unknown>).need = () => fakeTable;
  (tables as unknown as Record<string, unknown>).list = () => [fakeTable];
  (tables as unknown as Record<string, unknown>).query = () => ({ rows: [], total: 0 });
  (tables as unknown as Record<string, unknown>).describe = () => "表格";
  (tables as unknown as Record<string, unknown>).word = (s: string) => s;

  formulaComplete = async () => { throw Object.assign(new Error("bad request"), { status: 400 }); };
  await assert.rejects(
    tables.suggestFormula("t1", "算税后"),
    (err: unknown) => err instanceof TableError && err.status === 400,
  );
  formulaComplete = async () => { throw Object.assign(new Error("上游模型服务异常：公式网关 502"), { status: 502 }); };
  await assert.rejects(
    tables.suggestFormula("t1", "算税后"),
    (err: unknown) => err instanceof TableError && err.status === 502,
  );

  // Parse/validation failure throws StructuredValidationError -> mapped to 422
  await assert.rejects(
    completeStructured({
      label: "校验错",
      system: "s",
      user: "u",
      maxRepairs: 0,
      call: async () => "not json",
      validate: (x) => x,
    }),
    (err: unknown) => err instanceof StructuredValidationError && err.kind === "parse",
  );
});

// MARK: P2-01 & P2-02 — Sandbox digest verification, source read failure, cleanup failure & listing truncation

test("P2-01 / P2-02：沙盒同长度改写触发重写、源文件读取失败中止同步、清理失败与列表截断如实上报", async () => {
  const files = new Map<string, Uint8Array>();
  let cold = true;
  let cleanupExitCode = 0;
  let fakeExtraListing = 0;

  const box: SandboxHandle = {
    prepare: async () => { const c = cold; cold = false; return c; },
    writeFile: async (path, data) => { files.set(path, data.slice()); },
    listFiles: async (dir): Promise<SandboxEntry[]> => {
      const prefix = dir.endsWith("/") ? dir : dir + "/";
      const out: SandboxEntry[] = [];
      for (const [p, b] of files) {
        if (p.startsWith(prefix)) out.push({ path: p.slice(prefix.length), size: b.byteLength, mtime: 0 });
      }
      for (let i = 0; i < fakeExtraListing; i++) {
        out.push({ path: `extra_${i}.txt`, size: 1, mtime: 0 });
      }
      return out;
    },
    readFile: async (p) => {
      const b = files.get(p);
      if (!b) throw new Error("ENOENT");
      return b;
    },
    runPython: async (_id, code) => {
      if (code.includes("hashlib.sha256")) {
        // Let readSandboxDigests fall back to box.readFile() in unit test
        return { exitCode: 1, stdout: "", stderr: "fallback", stdoutBytes: 0, stderrBytes: 8, timedOut: false, durationMs: 1 };
      }
      if (cleanupExitCode !== 0) {
        return { exitCode: cleanupExitCode, stdout: "", stderr: "rm failed", stdoutBytes: 0, stderrBytes: 9, timedOut: false, durationMs: 1 };
      }
      const m = code.match(/rels = json\.loads\((.+)\)/);
      if (m) {
        const rels = JSON.parse(JSON.parse(m[1])) as string[];
        for (const r of rels) files.delete(`/workspace/skills/s1/${r}`);
      }
      return { exitCode: 0, stdout: "", stderr: "", stdoutBytes: 0, stderrBytes: 0, timedOut: false, durationMs: 1 };
    },
    abort: async () => undefined,
  };

  const sync = new SkillSandboxSync();
  const enc = (s: string) => new TextEncoder().encode(s);
  const sig = new AbortController().signal;

  // 1. Initial write (two managed skill files)
  const r1 = await sync.sync(box, "c1", "/workspace/skills/s1", [
    { rel: "a.txt", read: async () => enc("AAA") },
    { rel: "old.txt", read: async () => enc("OLD") },
  ], sig);
  assert.deepEqual(r1, { written: 2, skipped: 0, removed: 0 });

  // 2. P2-01: Another sandbox process mutates a.txt from "AAA" to "BBB" (identical length 3)
  // and a skill script creates its own local cache file `script_cache.json` (must NOT be deleted!)
  files.set("/workspace/skills/s1/a.txt", enc("BBB"));
  files.set("/workspace/skills/s1/script_cache.json", enc("{}"));
  const r2 = await sync.sync(box, "c1", "/workspace/skills/s1", [
    { rel: "a.txt", read: async () => enc("AAA") },
    { rel: "old.txt", read: async () => enc("OLD") },
  ], sig);
  assert.deepEqual(r2, { written: 1, skipped: 1, removed: 0 });
  assert.equal(new TextDecoder().decode(files.get("/workspace/skills/s1/a.txt")), "AAA");
  assert.equal(files.has("/workspace/skills/s1/script_cache.json"), true, "script-created file must be preserved");

  // 3. P2-02: Source read() returning null aborts sync and does NOT delete existing file
  await assert.rejects(
    sync.sync(box, "c1", "/workspace/skills/s1", [{ rel: "a.txt", read: async () => null }], sig),
    /技能源文件读取失败/,
  );
  assert.equal(files.has("/workspace/skills/s1/a.txt"), true);

  // 4. P2-02: Removing previously-synced `old.txt` when cleanup fails surfaces cleanupFailed=true
  cleanupExitCode = 1;
  const r4 = await sync.sync(box, "c1", "/workspace/skills/s1", [{ rel: "a.txt", read: async () => enc("AAA") }], sig);
  assert.equal(r4.removed, 0);
  assert.equal(r4.cleanupFailed, true);
  assert.equal(files.has("/workspace/skills/s1/script_cache.json"), true);

  // 5. P2-02: Listing hit 500-item truncation limit -> skips stale deletion and sets listingTruncated=true
  cleanupExitCode = 0;
  fakeExtraListing = SANDBOX_LIST_LIMIT;
  // Re-stage old.txt first then hit truncated list
  const r5 = await sync.sync(box, "c1", "/workspace/skills/s1", [{ rel: "a.txt", read: async () => enc("AAA") }], sig);
  assert.equal(r5.listingTruncated, true);
  assert.equal(r5.removed, 0);
  assert.equal(files.has("/workspace/skills/s1/old.txt"), true);
});

// MARK: Agent #2 Findings — toolChoice="none", compaction toolTokens, opt-in timeout, nested context isolation, CRLF note_edit

test("Agent#2 P1-3：Anthropic / OpenAI 禁用工具时保留 tools 并传 tool_choice=none，400 不支持时降级去掉 tool_choice", async () => {
  const origFetch = globalThis.fetch;
  try {
    // 1. Anthropic sends tools + tool_choice:{type:"none"}, falls back cleanly if gateway rejects tool_choice
    const anthBodies: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_u: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      anthBodies.push(body);
      if (anthBodies.length === 1) {
        return new Response(JSON.stringify({ error: { message: "tool_choice none is not supported" } }), { status: 400 });
      }
      return new Response(JSON.stringify({ content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }), { status: 200 });
    }) as typeof fetch;

    const anth = new AnthropicClient({
      id: "p-a2", name: "Anth", format: "anthropic", baseURL: "https://anth-tc.example/v1",
      model: "claude-test", maxTokens: 512, effort: "", stream: false,
    }, "sk-test");
    const toolSpec = [{ name: "note_search", description: "s", schema: { type: "object", properties: {} } }];
    const rA = await anth.complete({
      system: "s", messages: [newMessage("user", { text: "hi" })], tools: toolSpec, toolChoice: "none", noStream: true,
    });
    assert.equal(rA.text, "done");
    assert.equal(anthBodies.length, 2);
    assert.ok(Array.isArray(anthBodies[0].tools) && (anthBodies[0].tools as unknown[]).length === 1);
    assert.deepEqual(anthBodies[0].tool_choice, { type: "none" });
    assert.ok(Array.isArray(anthBodies[1].tools) && (anthBodies[1].tools as unknown[]).length === 1);
    assert.equal(anthBodies[1].tool_choice, undefined);

    // 2. OpenAI sends tools + tool_choice:"none"
    const oaiBodies: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_u: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      oaiBodies.push(body);
      return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "done" } }] }), { status: 200 });
    }) as typeof fetch;

    const oai = new OpenAIClient({
      id: "p-o2", name: "OAI", format: "openai", baseURL: "https://oai-tc.example/v1",
      model: "gpt-test", maxTokens: 512, effort: "", stream: false,
    }, "sk-test");
    const rO = await oai.complete({
      system: "s", messages: [newMessage("user", { text: "hi" })], tools: toolSpec, toolChoice: "none", noStream: true,
    });
    assert.equal(rO.text, "done");
    assert.equal(oaiBodies[0].tool_choice, "none");
    assert.ok(Array.isArray(oaiBodies[0].tools) && (oaiBodies[0].tools as unknown[]).length === 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Agent#2 P1-6 / P1-7 / P2-3：主动压缩扣除 toolTokens 防死循环、结构化默认不强限 45s、嵌套调用不泄漏 structuredStorage", async () => {
  // P1-6: Small budget (8000) with large MCP tool schema (5000) + tiny history (2000) must NOT loop compaction
  assert.equal(shouldProactivelyCompact({
    historyTokens: 2000,
    systemTokens: 1500,
    toolTokens: 5000,
    lastActualInputTokens: 9000,
    budget: 8000,
  }), false);

  // Genuine large history exceeding budget via provider usage still triggers compaction
  assert.equal(shouldProactivelyCompact({
    historyTokens: 5000,
    systemTokens: 1500,
    toolTokens: 2000,
    lastActualInputTokens: 11000,
    budget: 8000,
  }), true);

  // P1-7: Default timeout is opt-in (0)
  assert.equal(DEFAULT_STRUCTURED_TIMEOUT_MS, 0);

  // P2-3: Exiting structuredStorage inside llmClient prevents nested calls from inheriting outer responseFormat
  const origFetch = globalThis.fetch;
  let innerCtxInsideFetch: unknown = "unset";
  try {
    globalThis.fetch = (async () => {
      innerCtxInsideFetch = currentStructuredContext();
      return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: '{"ok":true}' } }] }), { status: 200 });
    }) as typeof fetch;

    const client = llmClient({
      id: "p-nest", name: "Nest", format: "openai", baseURL: "https://nest.example/v1",
      model: "gpt-test", maxTokens: 512, effort: "", stream: false,
    }, "sk-test", "测试");

    const res = await completeStructured({
      label: "嵌套隔离",
      system: "s",
      user: "u",
      responseFormat: { type: "json_object" },
      call: async (sys, usr, sig) => {
        const r = await client.complete({
          system: sys,
          messages: [newMessage("user", { text: usr })],
          tools: [],
          signal: sig,
        });
        return r.text;
      },
      validate: (v) => v as { ok: boolean },
    });
    assert.equal(res.value.ok, true);
    assert.equal(innerCtxInsideFetch, undefined, "structuredStorage must be exited before inner.complete runs");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Agent#2 P2-8：CRLF 笔记在 LF old_text 唯一匹配时自动等价替换并保持 CRLF 换行", async () => {
  const { noteTools } = await import("../src/notes/tools");
  let savedContent = "";
  const crlfDoc = "# 标题\r\n第一行\r\n第二行\r\n第三行\r\n";
  const fakeNotes = {
    find: () => ({ id: "n1", path: "demo.md", kind: "md", rev: 1, content: crlfDoc }),
    embedChatFiles: async (s: string) => s,
    notify: () => undefined,
    saveMd: async (arg: { content: string }) => {
      savedContent = arg.content;
      return { note: { path: "demo.md", rev: 2 } };
    },
  };
  const tools = noteTools(fakeNotes as unknown as Parameters<typeof noteTools>[0]);
  const edit = tools.find((t) => t.name === "note_edit")!;
  await edit.run!({ path: "demo.md", old_text: "第一行\n第二行", new_text: "第一行改\n第二行改" }, baseCtx());
  assert.equal(savedContent, "# 标题\r\n第一行改\r\n第二行改\r\n第三行\r\n");
});

