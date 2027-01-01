import { test } from "node:test";
import assert from "node:assert/strict";
import {
  appendMiddlewareNotices,
  createContextPressureMiddleware,
  createLoopBreakerMiddleware,
  createStepLimitMiddleware,
  defaultRunnerMiddlewares,
  extractToolSteps,
  runBeforeModel,
  runBeforeStep,
} from "../src/runner-middleware";
import {
  buildCompactionPrompt,
  estimateTokens,
  shouldProactivelyCompact,
  shrinkOldToolResults,
} from "../src/runner-compact";
import { bigramSimilarity, diagnoseEditMismatch, findClosestMatch } from "../src/tools/edit-match";
import { revisePages } from "../src/tools/pages-render";
import { newMessage, type ChatMessage, type Provider, type RunRecord } from "../src/types";

const baseRun = (step = 0): RunRecord => ({
  convId: "c1",
  state: "running",
  step,
  tainted: false,
  status: "思考中…",
  pending: [],
  calls: [],
  results: {},
  updatedAt: Date.now(),
});

const baseProvider = (contextWindow = 100_000, maxTokens = 8_000): Provider => ({
  id: "p1",
  name: "Test",
  format: "openai",
  baseURL: "https://example.com/v1",
  model: "test-model",
  stream: true,
  contextWindow,
  maxTokens,
});

function toolStep(id: string, name: string, args: string, text: string, isError: boolean): ChatMessage[] {
  return [
    newMessage("assistant", { toolCalls: [{ id, name, arguments: args }] }),
    newMessage("tool", { toolCallId: id, toolName: name, text, isError }),
  ];
}

// MARK: Middleware Pipeline & StepLimit

test("StepLimitMiddleware：达到步数上限时 stop；剩余 <= 2 步且 maxSteps >= 5 时注入收敛提醒", async () => {
  const mw = [createStepLimitMiddleware()];

  const stop = await runBeforeStep(mw, { convId: "c1", run: baseRun(20), maxSteps: 20, runLog: null, language: "zh" });
  assert.equal(stop?.kind, "stop");
  assert.equal(stop?.status, "max_steps");
  assert.equal(stop?.noteKind, "max_steps");

  const ok = await runBeforeStep(mw, { convId: "c1", run: baseRun(18), maxSteps: 20, runLog: null, language: "zh" });
  assert.equal(ok, null);

  // Soft warning at step 18/20 (remaining = 2)
  const warn = await runBeforeModel(mw, {
    convId: "c1", run: baseRun(18), maxSteps: 20, provider: baseProvider(),
    history: [], turnMessages: [], estimatedTokens: 1000, runLog: null, language: "zh",
  });
  assert.equal(warn.injections.length, 1);
  assert.match(warn.injections[0], /step_budget/);
  assert.match(warn.injections[0], /仅剩 2 次/);
  assert.equal(warn.disableTools, false);

  // No soft warning when maxSteps < 5 (small test budgets stay quiet)
  const small = await runBeforeModel(mw, {
    convId: "c1", run: baseRun(2), maxSteps: 3, provider: baseProvider(),
    history: [], turnMessages: [], estimatedTokens: 1000, runLog: null, language: "zh",
  });
  assert.equal(small.injections.length, 0);
});

// MARK: LoopBreakerMiddleware

test("LoopBreakerMiddleware：连续失败 3 步提醒换路，5 步或同参失败 4 步触发熔断并禁用工具", async () => {
  const mw = [createLoopBreakerMiddleware()];
  const turn: ChatMessage[] = [newMessage("user", { text: "帮我改笔记" })];

  // 2 failing steps -> no warning yet
  turn.push(...toolStep("c1", "note_edit", '{"path":"a.md","old_text":"x"}', "没有找到", true));
  turn.push(...toolStep("c2", "note_edit", '{"old_text":"x","path":"a.md"}', "没有找到", true));
  let res = await runBeforeModel(mw, {
    convId: "c1", run: baseRun(2), maxSteps: 20, provider: baseProvider(),
    history: turn, turnMessages: turn, estimatedTokens: 1000, runLog: null, language: "zh",
  });
  assert.equal(res.injections.length, 0);

  // 3rd failing step -> soft loop warning
  turn.push(...toolStep("c3", "note_edit", '{"path":"a.md","old_text":"x"}', "没有找到", true));
  res = await runBeforeModel(mw, {
    convId: "c1", run: baseRun(3), maxSteps: 20, provider: baseProvider(),
    history: turn, turnMessages: turn, estimatedTokens: 1000, runLog: null, language: "zh",
  });
  assert.equal(res.reasons[0], "loop_error_warning");
  assert.equal(res.disableTools, false);

  // 4th identical failing step (canonical JSON keys match!) -> hard break + disableTools
  turn.push(...toolStep("c4", "note_edit", '{"old_text":"x","path":"a.md"}', "没有找到", true));
  res = await runBeforeModel(mw, {
    convId: "c1", run: baseRun(4), maxSteps: 20, provider: baseProvider(),
    history: turn, turnMessages: turn, estimatedTokens: 1000, runLog: null, language: "zh",
  });
  assert.equal(res.reasons[0], "loop_error_break");
  assert.equal(res.disableTools, true);

  // A successful step clears the error streak
  turn.push(...toolStep("c5", "note_read", '{"path":"a.md"}', "# 正文", false));
  res = await runBeforeModel(mw, {
    convId: "c1", run: baseRun(5), maxSteps: 20, provider: baseProvider(),
    history: turn, turnMessages: turn, estimatedTokens: 1000, runLog: null, language: "zh",
  });
  assert.equal(res.injections.length, 0);
  assert.equal(res.disableTools, false);
});

test("LoopBreakerMiddleware：无报错但连续 3 次同参重复调用时提醒推进；用户多次拒绝后阻止重复请求", async () => {
  const mw = [createLoopBreakerMiddleware()];

  const repeatTurn: ChatMessage[] = [
    newMessage("user", { text: "查一下" }),
    ...toolStep("r1", "note_read", '{"path":"a.md"}', "内容", false),
    ...toolStep("r2", "note_read", '{"path":"a.md"}', "内容", false),
    ...toolStep("r3", "note_read", '{"path":"a.md"}', "内容", false),
  ];
  const rep = await runBeforeModel(mw, {
    convId: "c1", run: baseRun(3), maxSteps: 20, provider: baseProvider(),
    history: repeatTurn, turnMessages: repeatTurn, estimatedTokens: 1000, runLog: null, language: "zh",
  });
  assert.equal(rep.reasons[0], "repeat_call_warning");
  assert.match(rep.injections[0], /repeat_guard/);

  const rejectTurn: ChatMessage[] = [
    newMessage("user", { text: "删掉文件" }),
    ...toolStep("j1", "note_delete", '{"path":"a.md"}', "用户拒绝了这次操作。", true),
    ...toolStep("j2", "note_delete", '{"path":"a.md"}', "用户拒绝了这次操作。", true),
  ];
  const rej = await runBeforeModel(mw, {
    convId: "c1", run: baseRun(2), maxSteps: 20, provider: baseProvider(),
    history: rejectTurn, turnMessages: rejectTurn, estimatedTokens: 1000, runLog: null, language: "zh",
  });
  assert.equal(rej.reasons[0], "repeated_rejection");
  assert.match(rej.injections[0], /rejection_guard/);
});

test("ContextPressureMiddleware 与 appendMiddlewareNotices：高水位提醒且不修改原历史数组（保护前缀缓存）", async () => {
  const mw = [createContextPressureMiddleware({ warnRatio: 0.85 })];
  const p = baseProvider(100_000, 8_000); // inputBudget = 91_488
  const low = await runBeforeModel(mw, {
    convId: "c1", run: baseRun(2), maxSteps: 20, provider: p,
    history: [], turnMessages: [], estimatedTokens: 50_000, runLog: null, language: "zh",
  });
  assert.equal(low.injections.length, 0);

  const high = await runBeforeModel(mw, {
    convId: "c1", run: baseRun(2), maxSteps: 20, provider: p,
    history: [], turnMessages: [], estimatedTokens: 82_000, runLog: null, language: "zh",
  });
  assert.equal(high.reasons[0], "context_pressure");
  assert.match(high.injections[0], /context_budget/);

  const original = [newMessage("user", { text: "hi" })];
  assert.equal(appendMiddlewareNotices(original, []), original);
  const appended = appendMiddlewareNotices(original, high.injections);
  assert.equal(original.length, 1);
  assert.equal(appended.length, 2);
  assert.equal(appended[0], original[0]);
  assert.equal(appended[1].role, "user");
  assert.ok(defaultRunnerMiddlewares().length >= 3);
  assert.equal(extractToolSteps(original).length, 0);
});

// MARK: Proactive Context Compaction

test("shouldProactivelyCompact：计入 system 开销与上一步真实 inputTokens", () => {
  assert.equal(shouldProactivelyCompact({ historyTokens: 50_000, systemTokens: 2_000, budget: 60_000 }), false);
  // System prompt pushes total over budget
  assert.equal(shouldProactivelyCompact({ historyTokens: 55_000, systemTokens: 8_000, budget: 60_000 }), true);
  // Provider-reported actual input tokens exceed budget even when heuristic underestimates
  assert.equal(shouldProactivelyCompact({
    historyTokens: 40_000, systemTokens: 2_000, lastActualInputTokens: 65_000, budget: 60_000,
  }), true);
});

test("buildCompactionPrompt：结构化分节并同时保留长工具输出的头尾信息", () => {
  const longErr = "HEAD_MARKER_" + "中".repeat(2000) + "_TAIL_ERROR_42";
  const msgs: ChatMessage[] = [
    newMessage("user", { text: "分析财务表" }),
    ...toolStep("t1", "run_python", '{"code":"print(1)"}', longErr, true),
  ];
  const prompt = buildCompactionPrompt("旧摘要内容", msgs, "zh");
  assert.match(prompt.system, /用户目标/);
  assert.match(prompt.system, /精确引用/);
  assert.match(prompt.user, /旧摘要内容/);
  assert.match(prompt.user, /HEAD_MARKER_/);
  assert.match(prompt.user, /_TAIL_ERROR_42/);
});

test("shrinkOldToolResults：单轮长链溢出时启动二阶段头尾压缩，保留最近步骤同时压回预算内", () => {
  const history: ChatMessage[] = [newMessage("user", { text: "批量调研" })];
  for (let i = 0; i < 8; i++) {
    const body = `START_${i}_` + "文".repeat(3000) + `_END_${i}`;
    history.push(...toolStep(`id_${i}`, "fetch_webpage", `{"i":${i}}`, body, false));
  }
  const budget = 11_000;
  const out = shrinkOldToolResults(history, budget);
  const tools = out.filter((m) => m.role === "tool");
  // Earlier steps compacted with head + tail preserved
  assert.match(tools[0].text, /^START_0_/);
  assert.match(tools[0].text, /_END_0$/);
  assert.match(tools[0].text, /较早工具结果已压缩/);
  // Latest 2 steps preserved intact
  assert.equal(tools[6].text.length, 3000 + "START_6_".length + "_END_6".length);
  assert.equal(tools[7].text.length, 3000 + "START_7_".length + "_END_7".length);
  assert.ok(estimateTokens(out) <= budget, `expected ${estimateTokens(out)} <= ${budget}`);
});

// MARK: Strict Edits, Forgiving Feedback

test("edit-match：全半角标点、换行符、拼写差异返回精确行号与 diff，但严格不模糊写入", () => {
  const doc = [
    "# 项目计划",
    "",
    "## 第一阶段：准备",
    "- 完成需求评审，确认接口边界",
    "- 同步设计文档",
  ].join("\n");

  // Punctuation mismatch (half-width colon & comma vs full-width)
  const msg1 = diagnoseEditMismatch(doc, "## 第一阶段:准备\n- 完成需求评审,确认接口边界", 0, {
    notFoundBase: "未找到原文",
    multipleBase: (n) => `出现 ${n} 次`,
  });
  assert.match(msg1, /第 3–4 行/);
  assert.match(msg1, /标点全半角/);
  assert.match(msg1, /- ## 第一阶段:准备/);
  assert.match(msg1, /\+ ## 第一阶段：准备/);

  // CRLF mismatch
  const crlfDoc = "第一行\r\n第二行\r\n第三行";
  const closestLF = findClosestMatch(crlfDoc, "第一行\n第二行");
  assert.ok(closestLF);
  assert.match(closestLF.hint ?? "", /CRLF/);

  // Multi-line minor typo
  const msg2 = diagnoseEditMismatch(doc, "- 完成需求评审，确认接口约束", 0, {
    notFoundBase: "未找到原文",
    multipleBase: (n) => `出现 ${n} 次`,
  });
  assert.match(msg2, /第 4 行/);
  assert.match(msg2, /确认接口边界/);

  // Unrelated text -> no bogus diff
  const msg3 = diagnoseEditMismatch(doc, "completely unrelated quantum physics paragraph", 0, {
    notFoundBase: "未找到原文",
    multipleBase: (n) => `出现 ${n} 次`,
  });
  assert.equal(msg3, "未找到原文");
  assert.ok(bigramSimilarity("中文测试", "中文测试") === 1);
});

test("edit-match 与 revisePages：重复匹配列出各行号与预览；匹配失败时保持原子性未修改", () => {
  const repeated = [
    "标题",
    "- 待定",
    "章节二",
    "- 待定",
    "章节三",
    "- 待定",
  ].join("\n");
  const msg = diagnoseEditMismatch(repeated, "- 待定", 3, {
    notFoundBase: "未找到",
    multipleBase: (n) => `出现 ${n} 次`,
  });
  assert.match(msg, /出现 3 次/);
  assert.match(msg, /第 2 行/);
  assert.match(msg, /第 4 行/);
  assert.match(msg, /第 6 行/);

  const prev = { pages: ["第一页\n预算：100 万元\n结论：推进"], hashes: {} };
  assert.throws(
    () => revisePages({ edits: [{ page: 1, find: "预算:100 万元", replace: "预算：120 万元" }] }, prev),
    (err: unknown) => {
      const text = (err as Error).message;
      assert.match(text, /第 1 页原文不存在/);
      assert.match(text, /第 2 行/);
      assert.match(text, /\+ 预算：100 万元/);
      return true;
    },
  );
  // Original draft remains untouched
  assert.equal(prev.pages[0], "第一页\n预算：100 万元\n结论：推进");
});

test("note_edit 集成：严格拒绝不精确匹配，并返回最近似行号与 diff 提示", async () => {
  const { NotesService } = await import("../src/notes/index");
  const { fakeSql } = await import("./memory-helpers");
  const notes = new NotesService({
    sql: fakeSql(),
    bucket: {} as unknown as R2Bucket,
    blobPrefix: () => "u/U/notes/",
    changed: () => undefined,
    index: async () => undefined,
    unindex: () => undefined,
    timeZone: () => "Asia/Shanghai",
    conversation: () => null,
  });
  notes.init();
  await notes.saveMd({ path: "项目/周报.md", baseRev: 0, content: "# 周报\n\n## 进度\n- 完成了接口重构，测试全部通过\n" }, "web");
  const edit = notes.tools().find((t) => t.name === "note_edit")!;

  await assert.rejects(
    () => edit.run!({ path: "项目/周报.md", old_text: "- 完成了接口重构,测试全部通过", new_text: "- 已上线" }, {} as never),
    (err: unknown) => {
      const msg = (err as Error).message;
      assert.match(msg, /笔记里没有找到 old_text/);
      assert.match(msg, /第 4 行/);
      assert.match(msg, /标点全半角/);
      assert.match(msg, /\+ - 完成了接口重构，测试全部通过/);
      return true;
    },
  );
  // Note content strictly untouched after failed edit
  assert.match(notes.read({ path: "项目/周报.md" }).content ?? "", /完成了接口重构，测试全部通过/);
});

