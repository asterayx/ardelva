import type { ChatMessage, Provider, RunRecord } from "../types";
import { LLMError } from "./core";

// Compatibility estimate for providers that don't declare a window. This is not
// a claim about a particular tokenizer or a change to the wire max_tokens.
const DEFAULT_WINDOW = 262144;
const SAFETY = 512;

export function inputBudget(p: Provider) {
  const window = p.contextWindow ?? DEFAULT_WINDOW;
  const reserve = p.maxTokens || (p.format === "anthropic" ? 16000 : Math.min(4096, Math.floor(window / 4)));
  if (!Number.isSafeInteger(window) || !Number.isSafeInteger(reserve) || reserve < 0 || window <= reserve + SAFETY)
    throw new LLMError("模型上下文窗口不足，请核对总窗口和最大输出设置。", 400);
  return window - reserve - SAFETY;
}

/** Count the actual adapter layout, including schemas, tool IDs, effort, and
 * signed Anthropic blocks. Binary media is billed via provider-specific rules,
 * not by the length of the base64 transfer encoding. */
export function estimateRequest(body: object, declared: boolean): number {
  // Only adapter-created media blocks get the binary estimate. A tool schema
  // or tool argument may itself contain fields named url, type or data.
  const binary = new WeakSet<object>();
  const messages = (body as {messages?: {role:string;content:unknown}[]}).messages;
  for (const message of messages ?? []) {
    if (message.role !== "user" || !Array.isArray(message.content)) continue;
    // 工具读到的图片在 tool_result 里面一层
    for (const part of message.content.flatMap(p => p?.type === "tool_result" && Array.isArray(p.content) ? p.content : [p])) {
      if (part?.type === "image_url" && typeof part.image_url?.url === "string") binary.add(part.image_url);
      if ((part?.type === "image" || part?.type === "document") && part.source?.type === "base64")
        binary.add(part.source);
    }
  }
  let media = 0;
  const json = JSON.stringify(body, function (key, value) {
    if (typeof value !== "string" || !binary.has(this)) return value;
    if (key === "url" && value.startsWith("data:image/") && value.includes(";base64,")) {
      media += 2048;
      return "";
    }
    if (key === "data" && this.type === "base64" && typeof this.media_type === "string") {
      media += this.media_type === "application/pdf" ? 16000 : 2048;
      return "";
    }
    return value;
  });
  // A byte count is deliberately conservative for a declared text window.
  // Legacy providers keep the CJK/ASCII estimate plus request framing.
  if (declared) return media + new TextEncoder().encode(json).length;
  let ascii = 0;
  for (let i = 0; i < json.length; i++) if (json.charCodeAt(i) < 128) ascii++;
  return media + json.length - ascii + Math.ceil(ascii / 3);
}

/** Only Runner can authorize discarding prior turns. A tool pair, user input,
 * pinned evidence and the current turn (including interruptions) stay intact.
 * The entire optional recall group is atomic, even when sources disagree. */
export function fitRequest<T extends object>(
  p: Provider, messages: ChatMessage[], turn: RunRecord["budgetTurn"],
  render: (messages: ChatMessage[]) => T,
  measure: (body: T, declared: boolean) => number = estimateRequest,
): T {
  const limit = inputBudget(p);
  const attempt = (candidate: ChatMessage[]) => {
    const body = render(candidate);
    return measure(body, p.contextWindow != null) <= limit ? body : undefined;
  };
  const full = attempt(messages);
  if (full) return full;
  const start = turn ? messages.findIndex(m => m.id === turn.id && m.role === "user") : -1;
  if (start >= 0) {
    const required = messages.slice();
    const user = required[start];
    const range = turn?.recall;
    if (range && user.contextBlock && range[0] >= 0 && range[0] < range[1] && range[1] <= user.contextBlock.length) {
      // The indexes were recorded when the server assembled this message.
      // Never interpret user/document text as delimiters or control flags.
      const block = user.contextBlock.slice(0, range[0]) +
        "\n自动召回资料超出窗口，未附加。依据不足或冲突时，请说明并要求核实。" +
        user.contextBlock.slice(range[1]);
      required[start] = {...user, contextBlock: block};
      const reduced = attempt(required);
      if (reduced) return reduced;
    }
    // Keep the largest suffix starting at a turn boundary. Each re-render
    // includes any role merging and caching annotations the adapter adds.
    const cuts: number[] = [];
    for (let i = 1; i <= start; i++) if (required[i].role === "user") cuts.push(i);
    let low = 0, high = cuts.length - 1, best: T | undefined;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = attempt(required.slice(cuts[mid]));
      if (candidate) { best = candidate; high = mid - 1; }
      else low = mid + 1;
    }
    if (best) return best;
  }
  throw new LLMError("本轮问题、所需资料与工具超出模型上下文窗口，请缩小范围或选择更大窗口的模型。", 400);
}
