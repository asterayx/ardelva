import { fitRequest } from "./budget";
import type { Attachment, ChatMessage, Provider, ToolCall } from "../types";
import {
  type AttachmentCache, type CompleteOptions, type LLMClient, type LLMResult, LLMError,
  effortOf, emptyAttachmentCache, imageMimeOf, fetchWithRetry, isOfficialAnthropic, parseJSONObject, withContext, providerHeaders, readSSE, rootBase, shortId,
} from "./core";

/// 支持服务端 fallbacks: "default"（拒答时自动换模型）的模型
const FALLBACK_MODELS = new Set(["claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5"]);

type Block = Record<string, any>;

/// 报错里拒绝过 output_config.format（json_schema）的 Anthropic 兼容服务（地址 + 模型）
const learnedAnthropicFormatUnsupported = new Set<string>();
const ANTHROPIC_SCHEMA_BUG_RE = /invalid schema|additionalProperties.*required/i;
const ANTHROPIC_FORMAT_MENTION_RE = /output_config|output_format|json_schema|structured[_ ]output/i;
const ANTHROPIC_FORMAT_UNSUPPORTED_RE = /not supported|unsupported|unknown|unrecognized|extra inputs|unexpected|invalid|not permitted|does not support|doesn't support/i;

function isAnthropicFormatUnsupported(message: string): boolean {
  if (ANTHROPIC_SCHEMA_BUG_RE.test(message)) return false;
  return ANTHROPIC_FORMAT_MENTION_RE.test(message) && ANTHROPIC_FORMAT_UNSUPPORTED_RE.test(message);
}

export function resetLearnedAnthropicFormatForTest() {
  learnedAnthropicFormatUnsupported.clear();
}

/// Anthropic Messages API 客户端（官方 API 或兼容该格式的第三方服务）
export class AnthropicClient implements LLMClient {
  constructor(private p: Provider, private apiKey: string) {}

  async complete(o: CompleteOptions): Promise<LLMResult> {
    const p = this.p;
    const official = isOfficialAnthropic(p);
    // 提示缓存：官方地址总是开；中转、网关由用户在模型设置里打开（多步任务每一步都能少付前缀的钱）
    const cache = official || p.promptCache === true;
    const stream = p.stream && !o.noStream;
    const settings: Record<string, any> = { model: p.model, max_tokens: p.maxTokens || 16000 };
    // 官方 API 开启提示词缓存：系统提示词、工具定义和对话前缀都能命中缓存，长对话延迟和费用明显下降
    if (o.system) {
      settings.system = cache ? [{ type: "text", text: o.system, cache_control: { type: "ephemeral" } }] : o.system;
    }
    const tools: Block[] = o.tools.map((t) => {
      const d: Block = { name: t.name, description: t.description, input_schema: t.schema };
      if (stream && official) d.eager_input_streaming = true;
      return d;
    });
    if (p.serverWebSearch) tools.push({ type: "web_search_20260209", name: "web_search" });
    if (cache && tools.length) tools[tools.length - 1].cache_control = { type: "ephemeral" };
    if (tools.length) {
      settings.tools = tools;
      if (o.toolChoice === "none") settings.tool_choice = { type: "none" };
    }

    const effort = o.effort === "none" ? null : effortOf(p, o);
    if (p.thinkingSummary && o.effort !== "none") settings.thinking = { type: "adaptive", display: "summarized" };
    const formatKey = rootBase(p) + " " + p.model;
    const useSchemaFormat = !tools.length && o.responseFormat?.type === "json_schema" && !learnedAnthropicFormatUnsupported.has(formatKey);
    if (effort || useSchemaFormat) {
      const outputConfig: Record<string, unknown> = {};
      if (effort) outputConfig.effort = effort;
      if (useSchemaFormat && o.responseFormat?.type === "json_schema") {
        outputConfig.format = { type: "json_schema", schema: o.responseFormat.schema };
      }
      settings.output_config = outputConfig;
    }
    const betas: string[] = [];
    if (p.refusalFallback && official && FALLBACK_MODELS.has(p.model)) {
      settings.fallbacks = "default";
      betas.push("server-side-fallback-2026-07-01");
    }
    if (stream) settings.stream = true;

    const body: Record<string, unknown> = fitRequest(p, o.messages, o.budgetTurn, history => {
      const messages = convert(history, o.attachments ?? emptyAttachmentCache);
      if (cache) markLastForCache(messages);
      return { ...settings, messages };
    });
    const headers = providerHeaders(p, this.apiKey);
    if (betas.length) headers.set("anthropic-beta", betas.join(","));
    const request = () => fetchWithRetry(rootBase(p) + "/messages", { method: "POST", headers, body: JSON.stringify(body) }, o.signal, 4, o.beforeSend);
    let resp: Response;
    try {
      resp = await request();
    } catch (error) {
      if (useSchemaFormat && error instanceof LLMError && (error.status === 400 || error.status === 422) && isAnthropicFormatUnsupported(error.message)) {
        const cfg = body.output_config as Record<string, unknown> | undefined;
        if (cfg) {
          delete cfg.format;
          if (!Object.keys(cfg).length) delete body.output_config;
        }
        resp = await request();
        learnedAnthropicFormatUnsupported.add(formatKey);
      } else if (body.tool_choice !== undefined && error instanceof LLMError && (error.status === 400 || error.status === 422) && /tool_choice/i.test(error.message)) {
        delete body.tool_choice;
        resp = await request();
      } else {
        throw error;
      }
    }

    if (!stream) {
      const obj: any = await resp.json();
      const r = resultFrom(obj.content ?? [], {});
      r.stopReason = obj.stop_reason;
      r.notice = notice(obj.stop_reason, obj.stop_details);
      if (obj.usage) r.usage = usageFrom(obj.usage);
      return r;
    }

    const blocks = new Map<number, Block>();
    const partial = new Map<number, string>();
    let stopReason: string | undefined;
    let stopDetails: unknown;
    let usage: any = {};
    await readSSE(resp, (payload) => {
      let ev: any;
      try { ev = JSON.parse(payload); } catch { return "ignore"; }
      if (ev.type === "ping") return "ignore";
      const idx: number = ev.index ?? 0;
      switch (ev.type) {
        case "message_start":
          usage = mergeUsage(usage, ev.message?.usage);
          break;
        case "content_block_start": {
          const b = { ...(ev.content_block ?? {}) };
          blocks.set(idx, b);
          if (typeof b.type === "string" && b.type.endsWith("tool_use")) partial.set(idx, "");
          break;
        }
        case "content_block_delta": {
          const d = ev.delta ?? {};
          const b = blocks.get(idx);
          if (!b) return;
          switch (d.type) {
            case "text_delta":
              b.text = (b.text ?? "") + (d.text ?? "");
              o.onDelta?.({ kind: "text", text: d.text ?? "" });
              break;
            case "thinking_delta":
              b.thinking = (b.thinking ?? "") + (d.thinking ?? "");
              o.onDelta?.({ kind: "reasoning", text: d.thinking ?? "" });
              break;
            case "signature_delta":
              b.signature = d.signature;
              break;
            case "input_json_delta":
              partial.set(idx, (partial.get(idx) ?? "") + (d.partial_json ?? ""));
              if (typeof b.name === "string") o.onToolProgress?.(b.name, partial.get(idx)!.length);
              break;
            case "citations_delta":
              if (d.citation) (b.citations ??= []).push(d.citation);
              break;
          }
          break;
        }
        case "message_delta":
          if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
          if (ev.delta?.stop_details) stopDetails = ev.delta.stop_details;
          if (ev.usage) usage = mergeUsage(usage, ev.usage);
          break;
        case "message_stop":
          return "done";
        case "error":
          throw new LLMError(`API 错误：${ev.error?.message ?? payload}`, 0, ev.error?.type === "overloaded_error");
      }
    });

    // 组装最终 content，解析工具参数
    const invalid: Record<string, string> = {};
    const content: Block[] = [];
    for (const i of [...blocks.keys()].sort((a, b) => a - b)) {
      const b = blocks.get(i)!;
      const pj = partial.get(i);
      if (pj !== undefined) {
        const obj = parseJSONObject(pj);
        if (obj) b.input = obj;
        else {
          // 参数 JSON 不完整（例如被 max_tokens 截断）：回放时用 {}，执行时报错给模型
          b.input = {};
          if (b.id) invalid[b.id] = pj;
        }
      }
      content.push(b);
    }
    const r = resultFrom(content, invalid);
    r.stopReason = stopReason;
    r.notice = notice(stopReason, stopDetails);
    r.usage = usageFrom(usage);
    return r;
  }
}

/// 流式用量：message_start 带输入和缓存数，message_delta 带输出数；有的代理在 message_delta 里把缓存数写成 null 或 0，不能覆盖掉前面的
function mergeUsage(a: any, b: any) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b ?? {})) {
    if (typeof v !== "number") continue;
    if (v === 0 && typeof out[k] === "number" && out[k] > 0) continue;
    out[k] = v;
  }
  return out;
}

function usageFrom(u: any) {
  return {
    // input 统一为总输入（含缓存读写），和 OpenAI 的 prompt_tokens 口径一致
    input: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
    output: u.output_tokens ?? 0,
    cacheRead: u.cache_read_input_tokens, cacheWrite: u.cache_creation_input_tokens,
  };
}

function resultFrom(content: Block[], invalidArgs: Record<string, string>): LLMResult {
  const r: LLMResult = { text: "", reasoning: "", toolCalls: [] };
  for (const b of content) {
    switch (b.type) {
      case "text": r.text += b.text ?? ""; break;
      case "thinking": r.reasoning += b.thinking ?? ""; break;
      case "tool_use": {
        const id = b.id ?? `toolu_${shortId()}`;
        r.toolCalls.push({ id, name: b.name ?? "", arguments: invalidArgs[id] ?? JSON.stringify(b.input ?? {}) });
        break;
      }
      case "server_tool_use":
        r.reasoning += `\n[服务端工具 ${b.name ?? ""}] ${JSON.stringify(b.input ?? {})}\n`;
        break;
    }
  }
  r.rawAnthropicContent = content;
  return r;
}

function notice(stopReason?: string, details?: any): string | undefined {
  if (stopReason === "refusal") {
    const exp = details?.explanation;
    return "模型拒绝了这个请求" + (exp ? `：${exp}` : "。");
  }
  if (stopReason === "max_tokens") return "输出达到 max_tokens 上限被截断，可在服务商设置中调大。";
  return undefined;
}

/// 对话最后一条消息的最后一个块加缓存标记（每轮都会往后移，前面的部分命中缓存）
function markLastForCache(messages: Block[]) {
  const last = messages[messages.length - 1];
  const blocks = last?.content;
  if (!Array.isArray(blocks) || !blocks.length) return;
  const b = blocks[blocks.length - 1];
  if (b && typeof b === "object" && b.type !== "thinking" && b.type !== "redacted_thinking") {
    blocks[blocks.length - 1] = { ...b, cache_control: { type: "ephemeral" } };
  }
}

/// Anthropic 的 tool_use id 只允许字母数字、下划线和连字符
const safeID = (id: string) => (id || "").replace(/[^A-Za-z0-9_-]/g, "_") || "toolu_unknown";

function attachmentBlocks(a: Attachment, c: AttachmentCache): Block[] {
  const missing = { type: "text", text: `[附件 ${a.filename} 已丢失或为空]` };
  switch (a.kind) {
    case "image": {
      const d = a.fileKey ? c.base64(a.fileKey) : undefined;
      return d ? [{ type: "image", source: { type: "base64", media_type: a.mimeType, data: d } }] : [missing];
    }
    case "pdf": {
      const d = a.fileKey ? c.base64(a.fileKey) : undefined;
      if (d) return [{ type: "document", title: a.filename, source: { type: "base64", media_type: "application/pdf", data: d } }];
      const t = a.textKey ? c.text(a.textKey) : undefined;
      if (!t) return [missing];
      const blocks: Block[] = [{ type: "document", title: a.filename, source: { type: "text", media_type: "text/plain", data: t } }];
      for (const k of a.imageKeys ?? []) {
        const img = c.base64(k);
        if (img) blocks.push({ type: "image", source: { type: "base64", media_type: imageMimeOf(k), data: img } });
      }
      return blocks;
    }
    default: {
      const t = a.textKey ? c.text(a.textKey) : undefined;
      if (!t) return [missing];
      const blocks: Block[] = [{ type: "document", title: a.filename, source: { type: "text", media_type: "text/plain", data: t } }];
      for (const k of a.imageKeys ?? []) {
        const d = c.base64(k);
        if (d) blocks.push({ type: "image", source: { type: "base64", media_type: imageMimeOf(k), data: d } });
      }
      return blocks;
    }
  }
}

export function convert(msgs: ChatMessage[], c: AttachmentCache): Block[] {
  const out: Block[] = [];
  const append = (role: string, blocks: Block[]) => {
    if (!blocks.length) return;
    // 合并相邻同角色消息（多个 tool_result 必须放在同一条 user 消息里）
    const last = out[out.length - 1];
    if (last && last.role === role) last.content = [...last.content, ...blocks];
    else out.push({ role, content: blocks });
  };
  for (const m of msgs) {
    if (m.role === "user") {
      const blocks: Block[] = (m.attachments ?? []).flatMap((a) => attachmentBlocks(a, c));
      const text = withContext(m);
      if (text.trim()) blocks.push({ type: "text", text });
      append("user", blocks);
    } else if (m.role === "assistant") {
      // 由 Anthropic 格式生成的回复原样回传（保留 thinking 签名、服务端工具结果）
      if (m.sourceFormat === "anthropic" && Array.isArray(m.anthropicContent) && m.anthropicContent.length) {
        append("assistant", (m.anthropicContent as Block[]).map((b) => ({ ...b })));
        continue;
      }
      const blocks: Block[] = [];
      if (m.text) blocks.push({ type: "text", text: m.text });
      for (const call of m.toolCalls as ToolCall[]) {
        blocks.push({ type: "tool_use", id: safeID(call.id), name: call.name, input: parseJSONObject(call.arguments) ?? {} });
      }
      append("assistant", blocks);
    } else {
      // 工具读到的图片放在这条结果里
      const images = (m.attachments ?? []).flatMap((a) => attachmentBlocks(a, c));
      const block: Block = { type: "tool_result", tool_use_id: safeID(m.toolCallId ?? ""),
        content: images.length ? [{ type: "text", text: m.text || "(empty)" }, ...images] : m.text || "(empty)" };
      if (m.isError) block.is_error = true;
      append("user", [block]);
    }
  }
  return out;
}
