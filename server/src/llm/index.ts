import type { Provider } from "../types";
import { flushDeferred, withApiLabel, type ApiLabel } from "../apilog";
import { AnthropicClient } from "./anthropic";
import type { LLMClient } from "./core";
import { OpenAIClient } from "./openai";

export * from "./core";

/// note：用途，记在 API 调用统计里（「对话」「辅助」）
export function llmClient(p: Provider, apiKey: string, note = "对话"): LLMClient {
  const inner: LLMClient = p.format === "anthropic" ? new AnthropicClient(p, apiKey) : new OpenAIClient(p, apiKey);
  return {
    // 统计：重试产生的每次请求都记一条，成功的那条补上 tokens
    async complete(opts) {
      const label: ApiLabel = { kind: "llm", service: p.name, model: p.model, note, defer: [] };
      let usage: Parameters<typeof flushDeferred>[1];
      try {
        const r = await withApiLabel(label, () => inner.complete(opts));
        usage = r.usage;
        return r;
      } finally {
        flushDeferred(label, usage);
      }
    },
  };
}

/// 无工具的一次性补全（记忆整理、摘要、标题），返回纯文本
export async function completeText(p: Provider, apiKey: string, system: string, user: string, signal?: AbortSignal): Promise<string> {
  const r = await llmClient(p, apiKey, "辅助").complete({
    system,
    messages: [{ id: crypto.randomUUID(), role: "user", text: user, toolCalls: [], isError: false, isNote: false, createdAt: Date.now() }],
    tools: [],
    noStream: true,
    signal,
  });
  return r.text;
}
