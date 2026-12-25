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

/// 无工具的一次性补全（记忆整理、摘要、标题），返回纯文本
/// effort：自动模式下用的思考强度。后台的记忆整理、文档摘要不赶时间但要准，默认 medium；
/// 长对话的工作摘要会卡住当前这一轮，用 low
export async function completeText(p: Provider, apiKey: string, system: string, user: string, signal?: AbortSignal, effort: "low" | "medium" = "medium"): Promise<string> {
  const r = await llmClient(p, apiKey, "辅助").complete({
    system,
    messages: [{ id: crypto.randomUUID(), role: "user", text: user, toolCalls: [], isError: false, isNote: false, createdAt: Date.now() }],
    tools: [],
    noStream: true,
    signal,
    effort: autoEffort(p) ? effort : undefined,
  });
  if (r.notice) throw new Error(r.notice);
  return r.text;
}
