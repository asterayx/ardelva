import { AsyncLocalStorage } from "node:async_hooks";
import { autoEffort } from "./effort";
import type { Provider } from "../types";
import { currentSink, flushDeferred, withApiLabel, type ApiLabel } from "../apilog";
import { AnthropicClient } from "./anthropic";
import type { LLMClient } from "./core";
import { OpenAIClient } from "./openai";
import { currentStructuredContext, installStructuredContextRunner, type StructuredContext } from "./structured";

const structuredStorage = new AsyncLocalStorage<StructuredContext | undefined>();
installStructuredContextRunner({
  get: () => structuredStorage.getStore(),
  run: (ctx, fn) => structuredStorage.run(ctx, fn),
});

export * from "./core";
export * from "./structured";

/// note：用途，记在 API 调用统计里（「对话」「辅助」）
export function llmClient(p: Provider, apiKey: string, note?: string): LLMClient {
  const inner: LLMClient = p.format === "anthropic" ? new AnthropicClient(p, apiKey) : new OpenAIClient(p, apiKey);
  return {
    // 统计：重试产生的每次请求都记一条，成功的那条补上 tokens
    async complete(opts) {
      const sctx = !opts.tools.length ? currentStructuredContext() : undefined;
      const baseNote = note ?? "对话";
      const effectiveNote = sctx
        ? `${baseNote} · ${sctx.attempt > 0 ? "结构化修复" : "结构化"}`
        : baseNote;
      const effectiveOpts = sctx
        ? {
            ...opts,
            noStream: opts.noStream ?? sctx.noStream,
            responseFormat: opts.responseFormat ?? sctx.responseFormat,
          }
        : opts;
      const label: ApiLabel = { kind: "llm", service: p.name, model: p.model, note: effectiveNote, defer: [] };
      let usage: Parameters<typeof flushDeferred>[1];
      try {
        // Clear structuredStorage before calling inner.complete so nested LLM calls (e.g. readPages OCR)
        // or background waitUntil tasks started inside inner.complete never inherit outer responseFormat/noStream.
        const r = await withApiLabel(label, () => structuredStorage.run(undefined, () => inner.complete(effectiveOpts)));
        usage = r.usage;
        // Main chat usage is already accounted for by the completed run log.
        // Team completions have a separate sink. Attribute auxiliary requests by provider ownership.
        if (note !== undefined && p.managedBy?.id && usage)
          currentSink()?.auxiliaryUsage?.(p.managedBy.id, usage.input ?? 0, usage.output ?? 0);
        return r;
      } finally {
        flushDeferred(label, usage);
      }
    },
  };
}

const AUXILIARY_MAX_CHARS = 48_000;
const AUXILIARY_OMITTED = "\n\n…（中间内容过长已省略）…\n\n";

function safeSliceHead(s: string, n: number): string {
  if (n <= 0) return "";
  if (n >= s.length) return s;
  const code = s.charCodeAt(n - 1);
  return code >= 0xd800 && code <= 0xdbff ? s.slice(0, n - 1) : s.slice(0, n);
}

function safeSliceTail(s: string, n: number): string {
  if (n <= 0) return "";
  if (n >= s.length) return s;
  const start = s.length - n;
  const code = s.charCodeAt(start);
  return code >= 0xdc00 && code <= 0xdfff ? s.slice(start + 1) : s.slice(start);
}

/// 辅助补全（记忆整理、摘要、标题等）的输入长度护栏：避免超长对话触发上游 HTTP 400
export function clampAuxiliaryText(p: Provider, system: string, user: string): string {
  let maxChars = AUXILIARY_MAX_CHARS;
  if (typeof p.contextWindow === "number" && Number.isFinite(p.contextWindow) && p.contextWindow > 0) {
    const reserve = p.maxTokens || (p.format === "anthropic" ? 16000 : Math.min(4096, Math.floor(p.contextWindow / 4)));
    const budget = Math.max(2000, p.contextWindow - reserve - 1024);
    const sysCost = Math.ceil(new TextEncoder().encode(system).length / 3);
    // CJK 按 UTF-8 最坏约 3 字节/字保守折算，确保不超过 declared 窗口预算
    maxChars = Math.min(maxChars, Math.max(1000, Math.floor(budget / 3) - sysCost));
  }
  if (user.length <= maxChars) return user;
  const keep = Math.max(200, maxChars - AUXILIARY_OMITTED.length);
  const head = Math.floor(keep * 0.7);
  const tail = keep - head;
  return `${safeSliceHead(user, head)}${AUXILIARY_OMITTED}${safeSliceTail(user, tail)}`;
}

/// 无工具的一次性补全（记忆整理、摘要、标题），返回纯文本
/// effort：自动模式下用的思考强度。后台的记忆整理、文档摘要不赶时间但要准，默认 medium；
/// 长对话的工作摘要会卡住当前这一轮，用 low
export async function completeText(p: Provider, apiKey: string, system: string, user: string, signal?: AbortSignal, effort: "low" | "medium" = "medium"): Promise<string> {
  const clampedUser = clampAuxiliaryText(p, system, user);
  const r = await llmClient(p, apiKey, "辅助").complete({
    system,
    messages: [{ id: crypto.randomUUID(), role: "user", text: clampedUser, toolCalls: [], isError: false, isNote: false, createdAt: Date.now() }],
    tools: [],
    noStream: true,
    signal,
    effort: autoEffort(p) ? effort : undefined,
  });
  if (r.notice) throw new Error(r.notice);
  return r.text;
}
