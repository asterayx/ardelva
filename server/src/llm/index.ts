import type { Provider } from "../types";
import { AnthropicClient } from "./anthropic";
import type { LLMClient } from "./core";
import { OpenAIClient } from "./openai";

export * from "./core";

export function llmClient(p: Provider, apiKey: string): LLMClient {
  return p.format === "anthropic" ? new AnthropicClient(p, apiKey) : new OpenAIClient(p, apiKey);
}

/// 无工具的一次性补全（记忆整理、摘要、标题），返回纯文本
export async function completeText(p: Provider, apiKey: string, system: string, user: string, signal?: AbortSignal): Promise<string> {
  const r = await llmClient(p, apiKey).complete({
    system,
    messages: [{ id: crypto.randomUUID(), role: "user", text: user, toolCalls: [], isError: false, isNote: false, createdAt: Date.now() }],
    tools: [],
    noStream: true,
    signal,
  });
  return r.text;
}
