import { newMessage, type ChatMessage, type Provider, type RunLog, type RunRecord } from "./types";
import { inputBudget } from "./llm/budget";
import { parseJSONObject } from "./llm";

export type MiddlewareAction =
  | { kind: "continue" }
  | {
      kind: "inject";
      message: string;
      reason: string;
      /** When true, strip tools for this step so the model produces a clean final answer instead of looping. */
      disableTools?: boolean;
    }
  | {
      kind: "stop";
      status: RunLog["status"];
      note: string;
      noteKind?: ChatMessage["noteKind"];
      reason: string;
    };

export interface StepMiddlewareContext {
  convId: string;
  run: RunRecord;
  maxSteps: number;
  provider: Provider;
  /** Messages currently prepared for the model (post-compaction). */
  history: ChatMessage[];
  /** Persisted messages from the current turn trigger onward (SSOT). */
  turnMessages: ChatMessage[];
  /** Estimated tokens of system prompt + history (or actual last step input tokens if higher). */
  estimatedTokens: number;
  runLog: RunLog | null;
  language: "zh" | "en";
}

export interface RunnerMiddleware {
  readonly name: string;
  /** Runs before assembling context/calling model to enforce hard limits (e.g. maxSteps). */
  beforeStep?(ctx: Pick<StepMiddlewareContext, "convId" | "run" | "maxSteps" | "runLog" | "language">): MiddlewareAction | Promise<MiddlewareAction>;
  /** Runs after context assembly and before LLM invocation. */
  beforeModel?(ctx: StepMiddlewareContext): MiddlewareAction | Promise<MiddlewareAction>;
}

export interface PipelineBeforeModelResult {
  stop?: Extract<MiddlewareAction, { kind: "stop" }>;
  injections: string[];
  disableTools: boolean;
  reasons: string[];
}

export async function runBeforeStep(
  middlewares: readonly RunnerMiddleware[],
  ctx: Pick<StepMiddlewareContext, "convId" | "run" | "maxSteps" | "runLog" | "language">,
): Promise<Extract<MiddlewareAction, { kind: "stop" }> | null> {
  for (const mw of middlewares) {
    if (!mw.beforeStep) continue;
    const action = await mw.beforeStep(ctx);
    if (action.kind === "stop") return action;
  }
  return null;
}

export async function runBeforeModel(
  middlewares: readonly RunnerMiddleware[],
  ctx: StepMiddlewareContext,
): Promise<PipelineBeforeModelResult> {
  const injections: string[] = [];
  const reasons: string[] = [];
  let disableTools = false;
  for (const mw of middlewares) {
    if (!mw.beforeModel) continue;
    const action = await mw.beforeModel(ctx);
    if (action.kind === "stop") {
      return { stop: action, injections, disableTools, reasons: [...reasons, action.reason] };
    }
    if (action.kind === "inject") {
      injections.push(action.message);
      reasons.push(action.reason);
      if (action.disableTools) disableTools = true;
    }
  }
  return { injections, disableTools, reasons };
}

/**
 * Append ephemeral middleware guidance at the tail of the model history without
 * mutating stored messages or earlier turns (preserving prompt prefix caching).
 */
export function appendMiddlewareNotices(history: ChatMessage[], notices: readonly string[]): ChatMessage[] {
  if (!notices.length) return history;
  const text = notices.join("\n\n");
  return [...history, newMessage("user", { text })];
}

// MARK: Built-in Middlewares

export interface StepLimitOptions {
  /** Emit a soft wrap-up reminder when remaining steps <= warnRemaining and maxSteps >= minStepsForWarn. */
  warnRemaining?: number;
  minStepsForWarn?: number;
}

export function createStepLimitMiddleware(opts: StepLimitOptions = {}): RunnerMiddleware {
  const warnRemaining = opts.warnRemaining ?? 2;
  const minStepsForWarn = opts.minStepsForWarn ?? 5;
  return {
    name: "step-limit",
    beforeStep({ run, maxSteps }) {
      if (run.step >= maxSteps) {
        return {
          kind: "stop",
          status: "max_steps",
          note: `已达到最大步数（${maxSteps}），任务暂停。可以回复“继续”。`,
          noteKind: "max_steps",
          reason: "max_steps",
        };
      }
      return { kind: "continue" };
    },
    beforeModel({ run, maxSteps, language }) {
      const remaining = maxSteps - run.step;
      if (run.step <= 0 || maxSteps < minStepsForWarn || remaining > warnRemaining) {
        return { kind: "continue" };
      }
      const message = language === "en"
        ? `<runner_notice type="step_budget">Only ${remaining} tool step(s) remain in this turn (limit: ${maxSteps}). Avoid starting new exploratory searches; finish essential work and present a clear, complete answer now.</runner_notice>`
        : `<runner_notice type="step_budget">本轮仅剩 ${remaining} 次工具调用机会（上限 ${maxSteps} 步）。请勿再展开新的探索性检索，优先收敛并基于已有信息给出完整清晰的答复。</runner_notice>`;
      return { kind: "inject", message, reason: "step_budget_warning" };
    },
  };
}

// MARK: Loop Breaker (Break Loops)

interface ToolStepSummary {
  calls: { name: string; signature: string; isError: boolean; rejected: boolean; errorPreview: string }[];
  allError: boolean;
  stepSignature: string;
}

function canonicalizeValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonicalizeValue);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      out[k] = canonicalizeValue((v as Record<string, unknown>)[k]);
    }
    return out;
  }
  return v;
}

function callSignature(name: string, rawArgs: string): string {
  const parsed = parseJSONObject(rawArgs);
  const norm = parsed ? JSON.stringify(canonicalizeValue(parsed)) : rawArgs.trim();
  return `${name}:${norm}`;
}

const REJECTED_MARKER = "用户拒绝了这次操作";

/** Extract completed tool steps from persisted current-turn messages (restart-safe). */
export function extractToolSteps(turnMessages: readonly ChatMessage[]): ToolStepSummary[] {
  const steps: ToolStepSummary[] = [];
  for (let i = 0; i < turnMessages.length; i++) {
    const m = turnMessages[i];
    if (m.role !== "assistant" || !m.toolCalls.length) continue;
    const resultById = new Map<string, ChatMessage>();
    let j = i + 1;
    while (j < turnMessages.length && turnMessages[j].role === "tool") {
      const tm = turnMessages[j++];
      if (tm.toolCallId) resultById.set(tm.toolCallId, tm);
    }
    // Only analyze settled steps that have tool results recorded.
    if (!resultById.size) continue;
    const calls = m.toolCalls.map((c) => {
      const r = resultById.get(c.id);
      const text = r?.text ?? "";
      return {
        name: c.name,
        signature: callSignature(c.name, c.arguments),
        isError: !!r?.isError,
        rejected: !!r?.isError && text.includes(REJECTED_MARKER),
        errorPreview: r?.isError ? text.replace(/\s+/g, " ").trim().slice(0, 140) : "",
      };
    });
    const allError = calls.length > 0 && calls.every((c) => c.isError);
    const stepSignature = calls.map((c) => c.signature).sort().join("|");
    steps.push({ calls, allError, stepSignature });
    i = j - 1;
  }
  return steps;
}

export interface LoopBreakerOptions {
  /** Consecutive all-error steps before injecting a recovery directive. Default: 3. */
  errorWarnThreshold?: number;
  /** Consecutive all-error steps before forcing a tool-less final wrap-up. Default: 5. */
  errorBreakThreshold?: number;
  /** Consecutive identical step signatures (even if non-error) before nudging. Default: 3. */
  repeatWarnThreshold?: number;
  /** Consecutive identical failing step signatures before forcing a wrap-up. Default: 4. */
  identicalErrorBreakThreshold?: number;
  /** Repeated user rejections for the same tool before warning. Default: 2. */
  rejectionWarnThreshold?: number;
}

export function createLoopBreakerMiddleware(opts: LoopBreakerOptions = {}): RunnerMiddleware {
  const errorWarn = opts.errorWarnThreshold ?? 3;
  const errorBreak = opts.errorBreakThreshold ?? 5;
  const repeatWarn = opts.repeatWarnThreshold ?? 3;
  const identicalErrorBreak = opts.identicalErrorBreakThreshold ?? 4;
  const rejectionWarn = opts.rejectionWarnThreshold ?? 2;

  return {
    name: "loop-breaker",
    beforeModel({ turnMessages, language }) {
      const steps = extractToolSteps(turnMessages);
      if (!steps.length) return { kind: "continue" };

      // 1. Count trailing consecutive all-error steps
      let errorStreak = 0;
      for (let i = steps.length - 1; i >= 0 && steps[i].allError; i--) errorStreak++;

      // 2. Count trailing consecutive identical step signatures
      const lastSig = steps[steps.length - 1].stepSignature;
      let repeatStreak = 0;
      for (let i = steps.length - 1; i >= 0 && steps[i].stepSignature === lastSig; i--) repeatStreak++;

      // 3. Check repeated user rejections for the last rejected tool
      const lastStep = steps[steps.length - 1];
      const rejectedTools = lastStep.calls.filter((c) => c.rejected).map((c) => c.name);
      if (rejectedTools.length) {
        const rejectedSet = new Set(rejectedTools);
        const counts = new Map<string, number>();
        for (const s of steps) {
          for (const c of s.calls) {
            if (c.rejected && rejectedSet.has(c.name)) counts.set(c.name, (counts.get(c.name) ?? 0) + 1);
          }
        }
        const repeated = [...counts.entries()].filter(([, n]) => n >= rejectionWarn).map(([name]) => name);
        if (repeated.length) {
          const list = repeated.join(", ");
          const message = language === "en"
            ? `<runner_notice type="rejection_guard">The user has rejected ${list} multiple times in this turn. Do not request this operation again; respect the user's decision, offer an alternative if helpful, or summarize what has been completed.</runner_notice>`
            : `<runner_notice type="rejection_guard">用户在本轮已多次拒绝 ${list}。请勿再重复发起该操作；尊重用户的决定，改用其他方式或直接说明当前进展与替代方案。</runner_notice>`;
          return { kind: "inject", message, reason: "repeated_rejection" };
        }
      }

      const failingNames = [...new Set(lastStep.calls.filter((c) => c.isError).map((c) => c.name))].join(", ");

      // Hard break: repeated failing loop -> force final answer without tools
      if (errorStreak >= errorBreak || (lastStep.allError && repeatStreak >= identicalErrorBreak)) {
        const message = language === "en"
          ? `<runner_notice type="loop_breaker" action="final_answer">Tools (${failingNames}) have failed ${errorStreak} consecutive times in a row. Further tool calls are disabled for this step to break the loop. Clearly summarize what succeeded, explain the exact blocker/error, and tell the user what input or adjustment is needed.</runner_notice>`
          : `<runner_notice type="loop_breaker" action="final_answer">工具（${failingNames}）已连续失败 ${errorStreak} 步，已触发循环熔断并暂停本步工具调用。请直接向用户说明已完成的部分、具体卡点与报错原因，以及需要用户补充或调整的内容。</runner_notice>`;
        return { kind: "inject", message, reason: "loop_error_break", disableTools: true };
      }

      // Soft warning on consecutive tool failures
      if (errorStreak >= errorWarn) {
        const message = language === "en"
          ? `<runner_notice type="loop_breaker">Tools (${failingNames}) have failed ${errorStreak} consecutive steps. Stop repeating the same failing call. Carefully read the error details, try a different approach or parameters, or explain the blocker directly to the user.</runner_notice>`
          : `<runner_notice type="loop_breaker">工具（${failingNames}）已连续失败 ${errorStreak} 步。请停止重复相同的失败调用：仔细核对报错细节，更换思路或参数；若确实无法解决，请直接向用户说明卡点。</runner_notice>`;
        return { kind: "inject", message, reason: "loop_error_warning" };
      }

      // Identical non-error call repetition guard
      if (repeatStreak >= repeatWarn) {
        const names = [...new Set(lastStep.calls.map((c) => c.name))].join(", ");
        const message = language === "en"
          ? `<runner_notice type="repeat_guard">You have invoked ${names} with identical arguments ${repeatStreak} consecutive times. You already have the latest result above—do not call it again unchanged. Proceed to the next step or answer the user now.</runner_notice>`
          : `<runner_notice type="repeat_guard">你已连续 ${repeatStreak} 次以完全相同的参数调用 ${names}。最新结果已在上方上下文中，请勿原样重复调用，直接推进下一步或向用户作答。</runner_notice>`;
        return { kind: "inject", message, reason: "repeat_call_warning" };
      }

      return { kind: "continue" };
    },
  };
}

// MARK: Context Pressure Guard

export interface ContextPressureOptions {
  /** Fraction of provider inputBudget at which to warn the model to converge. Default: 0.85. */
  warnRatio?: number;
}

export function createContextPressureMiddleware(opts: ContextPressureOptions = {}): RunnerMiddleware {
  const warnRatio = opts.warnRatio ?? 0.85;
  return {
    name: "context-pressure",
    beforeModel({ provider, estimatedTokens, run, language }) {
      if (run.step <= 0) return { kind: "continue" };
      let limit: number;
      try {
        limit = inputBudget(provider);
      } catch {
        return { kind: "continue" };
      }
      if (limit <= 0 || estimatedTokens < limit * warnRatio) return { kind: "continue" };
      const pct = Math.min(99, Math.round((estimatedTokens / limit) * 100));
      const message = language === "en"
        ? `<runner_notice type="context_budget">Current context usage is high (~${pct}% of model input capacity). Avoid fetching additional large documents or raw pages; synthesize your findings and respond concisely.</runner_notice>`
        : `<runner_notice type="context_budget">当前上下文占用已较高（约达模型输入上限的 ${pct}%）。请避免再拉取大段原始文档或网页，优先整合已有结果并简洁作答。</runner_notice>`;
      return { kind: "inject", message, reason: "context_pressure" };
    },
  };
}

// MARK: Execution Mode Guard (Plan / Confirm / Default)

export function createExecutionModeMiddleware(): RunnerMiddleware {
  return {
    name: "execution-mode",
    beforeModel({ run, language }) {
      if (run.executionMode !== "plan") return { kind: "continue" };
      const message = language === "en"
        ? `<runner_notice type="execution_mode" mode="plan">Read-only Plan mode is active: all write and side-effect tools are disabled. Use read-only tools (or explore for broad research) to investigate thoroughly and present a clear, actionable plan. Do not claim any note, table, or external state was modified.</runner_notice>`
        : `<runner_notice type="execution_mode" mode="plan">当前处于「只读规划（Plan）」模式：所有写入与有副作用的工具均已禁用。请使用只读工具（复杂多源调研可用 explore）充分核查现状，输出清晰可执行的分析与方案；不要声称已修改任何笔记、表格或外部状态。</runner_notice>`;
      return { kind: "inject", message, reason: "plan_mode" };
    },
  };
}

export function defaultRunnerMiddlewares(): RunnerMiddleware[] {
  return [
    createStepLimitMiddleware(),
    createExecutionModeMiddleware(),
    createLoopBreakerMiddleware(),
    createContextPressureMiddleware(),
  ];
}
