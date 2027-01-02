import { readLoop, type ReadTool } from "./llm/readLoop";
import type { GatewayTiming } from "./probeGateway";
import { completeAnswer } from "./llm/ending";
// 不经过 Agent 循环的单次能力：翻译、快捷问答、语音识别、朗读。
// 客户端不再自己拿 API Key 调第三方服务，统一由服务器用保存在服务器上的密钥调用（统计、私有化也都在这里）。
// 逻辑与 iOS 本机模式一致：Translator / QuickAsk / Transcriber / TTSClient。
import type { Attachment, ChatMessage, Provider, ServiceConfig, UserConfig } from "./types";
import { llmClient } from "./llm";
import { LLMError, type AttachmentCache } from "./llm/core";
import { withApiLabel } from "./apilog";
import { activeService, applyHeaderLines, baseOf, doFetch, extractMessage, sendJSON } from "./tools/util";
import { bytesToBase64 } from "./secure";
import { RetrievalHTTP } from "./memory/retrieval";
import { MAX_NOTE_CHARS, aiEditPrompt, aiEditUserMessage, applyAIEdits, markedNote, parseAIEdits } from "./notes/aiedit";
import { autoEffort, classifyEffort, resolveEffort } from "./llm/effort";
import { cleanSpeechNoise } from "./speech-noise";

export class AssistError extends Error {
  constructor(message: string, readonly status = 400, readonly code?: string) { super(message); }
}

export interface AssistDeps {
  beforeSend?(): Promise<void>;
  config(): UserConfig;
  secret(key: string): Promise<string>;
  readBlob(key: string): Promise<Uint8Array | null>;
  speechHints(): string[];
  /// 确认过的语音识别纠错（识别结果里直接替换，和会议转写一样）
  speechFixes(): SpeechFixRef[];
  timeZone(): string;
  /// 账号的界面语言（识别服务没设语言时，识别提示用这个语言写）
  lang?(): "zh" | "en";
}

// MARK: 翻译

import { TRANSLATE_LANGUAGES } from "./protocol";
import { StreamDisabled, type StreamTarget } from "./speech-stream";
import { applySpeechFixes, type SpeechFixRef } from "./meetings/transcript";
export { TRANSLATE_LANGUAGES };

/// 给模型看的目标语言名。auto：中文译成英文，其他语言译成简体中文
export function resolvedTarget(code: string | undefined, text: string): string {
  const lang = TRANSLATE_LANGUAGES.find((l) => l.code === code);
  if (lang && lang.code !== "auto") return `${lang.name}（${lang.code}）`;
  let cjk = 0, letters = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (c >= 0x4e00 && c <= 0x9fff) cjk++;
    if (/\p{L}/u.test(ch)) letters++;
  }
  return letters > 0 && cjk / letters > 0.3 ? "English" : "简体中文";
}

export function translatePrompt(target: string): string {
  return `你是专业翻译。把用户发来的全部内容翻译成${target}。
要求：
- 只输出译文，不要解释、不要加引号或前后缀。
- 准确、通顺、符合目标语言习惯；专有名词、代码、网址、数字保持原样。
- 保留原有的 Markdown 格式（标题、列表、表格、粗体、链接）和段落结构。
- 如果内容已经是${target}，润色后原样输出。
- 形如 ⟦T1⟧ 的占位符原样保留在原来的位置，不要翻译、改动或删除。`;
}

// 标签（#灵感、#项目/甲）不能被译掉：译了就不再属于原来的标签。翻译前换成占位符，译完换回原文。
// 规则和 parseTags 的正文标签一致（行首或空白、括号、逗号、句号后的 #，排除标题和颜色值）
const TAG_IN_TEXT = /(^|[\s(（，,。])#(?!(?=[0-9A-Fa-f]{0,7}\d)(?:[0-9A-Fa-f]{8}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{3})(?![\p{L}\p{N}_\-/]))([\p{L}\p{N}_][\p{L}\p{N}_\-/]*)/gu;

export function maskTags(text: string): { text: string; tags: string[] } {
  const tags: string[] = [];
  const masked = text.replace(TAG_IN_TEXT, (_m, lead: string, tag: string) => {
    if (/^\d+$/.test(tag)) return `${lead}#${tag}`;
    tags.push(`#${tag}`);
    return `${lead}⟦T${tags.length}⟧`;
  });
  return { text: masked, tags };
}

/// 换回标签原文；模型漏掉的占位符对应的标签补在最后一行，标签不会丢
export function unmaskTags(text: string, tags: string[]): string {
  const seen = new Set<number>();
  const out = text.replace(/⟦T(\d+)⟧/g, (m, n: string) => {
    const i = Number(n) - 1;
    if (!tags[i]) return m;
    seen.add(i);
    return tags[i];
  });
  const lost = tags.filter((_, i) => !seen.has(i));
  return lost.length ? `${out.trimEnd()}\n\n${[...new Set(lost)].join(" ")}` : out;
}

/// 流式输出里换回占位符：一个占位符可能分在两段里，没收完的部分先留着
export function tagUnmasker(tags: string[]) {
  let pending = "";
  const swap = (s: string) => s.replace(/⟦T(\d+)⟧/g, (m, n: string) => tags[Number(n) - 1] ?? m);
  return {
    push(delta: string): string {
      const s = pending + delta;
      const open = s.lastIndexOf("⟦");
      if (open >= 0 && !s.includes("⟧", open) && s.length - open < 12) { pending = s.slice(open); return swap(s.slice(0, open)); }
      pending = "";
      return swap(s);
    },
    flush(): string { const s = swap(pending); pending = ""; return s; },
  };
}

const CHUNK_CHARS = 3000;

/// 长文档按段落切成约 3000 字的块；超长段落再按行切
export function splitForTranslation(text: string): string[] {
  const chunks: string[] = [];
  let cur = "";
  const len = (s: string) => [...s].length;
  for (const para of text.split("\n\n")) {
    if (len(cur) + len(para) > CHUNK_CHARS && cur) { chunks.push(cur); cur = ""; }
    if (len(para) > CHUNK_CHARS) {
      for (const line of para.split("\n")) {
        if (len(cur) + len(line) > CHUNK_CHARS && cur) { chunks.push(cur); cur = ""; }
        cur += (cur ? "\n" : "") + line;
      }
    } else {
      cur += (cur ? "\n\n" : "") + para;
    }
  }
  if (cur.trim()) chunks.push(cur);
  return chunks;
}

export type StreamEvent =
  | { meta: unknown }
  | { phase: "generating"; sources?: unknown[] }
  | { lookup: "tables"|"analytics"|"document"|"search"|"correct" }
  | { delta: string }
  | { progress: [number, number] }
  | { done: true; text: string }
  | { error: string };

function providerFor(cfg: UserConfig, id?: string | null): Provider {
  const p = (id ? cfg.providers.find((x) => x.id === id) : undefined)
    ?? cfg.providers.find((x) => x.id === cfg.selectedProviderID) ?? cfg.providers[0];
  if (!p || !p.model) throw new AssistError("还没有配置模型服务", 409, "model_required");
  return p;
}

const userMessage = (text: string, attachments?: Attachment[]): ChatMessage => ({
  id: crypto.randomUUID().toUpperCase(), role: "user", text, toolCalls: [], isError: false, isNote: false, createdAt: Date.now(),
  attachments: attachments?.length ? attachments : null,
});

export async function translate(
  deps: AssistDeps, body: { text?: string; target?: string; providerId?: string; document?: boolean },
  emit: (e: StreamEvent) => void, signal: AbortSignal,
): Promise<string> {
  const text = body.text ?? "";
  if (!text.trim()) throw new AssistError("没有要翻译的内容");
  const cfg = deps.config();
  const p = providerFor(cfg, body.providerId ?? cfg.settings.translateProviderID);
  const client = llmClient(p, await deps.secret(`provider.${p.id}`), "翻译");
  // 整篇统一判断目标语言，避免「自动」模式下各块方向不一致
  const target = resolvedTarget(body.target ?? cfg.settings.translateTarget ?? "auto", text);
  const masked = maskTags(text);
  const chunks = body.document ? splitForTranslation(masked.text) : [masked.text];
  const out: string[] = [];
  for (const [i, c] of chunks.entries()) {
    signal.throwIfAborted();
    if (body.document) emit({ progress: [i, chunks.length] });
    const live = tagUnmasker(masked.tags);
    const r = await client.complete({
      system: translatePrompt(target), messages: [userMessage(c)], tools: [], signal,
      // 翻译不需要推理：自动模式下用 low，译得更快
      effort: autoEffort(p) ? "low" : undefined,
      onDelta: (d) => { if (d.kind === "text") { const t = live.push(d.text); if (t) emit({ delta: t }); } },
    });
    const rest = live.flush();
    if (rest) emit({ delta: rest });
    if (r.notice) throw new AssistError(r.notice, 502);
    out.push(r.text.trim());
    if (body.document && i < chunks.length - 1) emit({ delta: "\n\n" });
  }
  if (body.document) emit({ progress: [chunks.length, chunks.length] });
  return unmaskTags(out.join("\n\n"), masked.tags);
}

// MARK: 快捷问答（不用工具）

export async function ask(
  deps: AssistDeps, body: { prompt?: string; attachments?: Attachment[]; providerId?: string },
  emit: (e: StreamEvent) => void, signal: AbortSignal,
): Promise<string> {
  const prompt = body.prompt ?? "";
  const atts = body.attachments ?? [];
  if (!Array.isArray(atts) || atts.length > 60 || atts.filter(a=>a.kind !== "image").length > 10)
    throw new AssistError("一次最多处理 60 个附件，其中非图片附件不超过 10 个，请分批提交。");
  if (!prompt.trim() && !atts.length) throw new AssistError("问题是空的");
  const cfg = deps.config();
  const p = providerFor(cfg, body.providerId);
  const client = llmClient(p, await deps.secret(`provider.${p.id}`), "问答");
  const now = new Intl.DateTimeFormat(cfg.settings.language === "en" ? "en-US" : "zh-CN", { dateStyle: "full", timeStyle: "short", timeZone: deps.timeZone() }).format(new Date());
  const system = cfg.settings.language === "en"
    ? `You are Ardelva, the user's assistant. Answer concisely in English (or in the language the user writes in). Markdown is fine. Current time: ${now}`
    : `你是 Ardelva，用户的助理。用简洁的中文回答，可以使用 Markdown。当前时间：${now}`;
  const r = await completeAnswer(client, {
    beforeSend: deps.beforeSend,
    system, messages: [userMessage(prompt, atts)], tools: [], signal,
    effort: resolveEffort(p, () => classifyEffort({ text: prompt, attachments: atts })),
    attachments: await attachmentCache(deps, atts),
    onPages: (n,total) => emit({progress:[n,total]}),
    onDelta: (d) => { if (d.kind === "text") emit({ delta: d.text }); },
  }, prompt);
  if (r.notice) throw new AssistError(r.notice, 502);
  if (!r.text.trim()) throw new AssistError("模型未返回正文，请重试", 502);
  return r.text;
}

// MARK: 笔记 AI 编辑

/// 按指令修改笔记：返回 JSON {content 新全文, summary 一句说明, failed 没套上的原文片段}
export async function noteEdit(
  deps: AssistDeps, body: { content?: string; instruction?: string; from?: number; to?: number; path?: string; providerId?: string },
  emit: (e: StreamEvent) => void, signal: AbortSignal,
): Promise<string> {
  const content = body.content ?? "";
  const instruction = (body.instruction ?? "").trim();
  if (!instruction) throw new AssistError("指令是空的");
  if (content.length > MAX_NOTE_CHARS) throw new AssistError("笔记太长了，选一段再改");
  const cfg = deps.config();
  const p = providerFor(cfg, body.providerId);
  const client = llmClient(p, await deps.secret(`provider.${p.id}`), "笔记编辑");
  const marked = markedNote(content, body.from, body.to);
  const title = body.path ? `（笔记：${body.path.replace(/\.md$/i, "")}）` : "";
  const r = await client.complete({
    system: aiEditPrompt(), messages: [userMessage(aiEditUserMessage(marked, instruction) + (title ? `\n\n${title}` : ""))], tools: [], signal,
    effort: resolveEffort(p, () => classifyEffort({ text: instruction, attachments: [] })),
    onDelta: (d) => { if (d.kind === "text") emit({ delta: d.text }); },
  });
  if (r.notice) throw new AssistError(r.notice, 502);
  const { edits, summary } = parseAIEdits(r.text);
  if (!edits.length) throw new AssistError(summary ? `没有改动：${summary}` : "AI 没有给出修改", 422);
  const res = applyAIEdits(marked, edits);
  if (!res.applied) throw new AssistError("AI 给出的修改对不上笔记原文，换个说法再试一次", 422);
  return JSON.stringify({ content: res.content, summary, failed: res.failed });
}

/// 默认单次生成。企业空间可注入经授权的只读查询工具。
export async function complete(
  deps: AssistDeps, req: { system: string; readTool?: ReadTool; localSourcesOnly?:boolean; instruction?: string; user: string; label: string; effort?: "none" | "low" | "medium" | "high"; beforeSend?: () => Promise<void>; directLookup?: () => Promise<void>; providerId?: string;
    noStream?: boolean; responseFormat?: import("./llm/core").ResponseFormat;
    /// 模型的思考过程（有的模型先想再写，期间没有正文）：只用来报进度
    onReasoning?: (text: string) => void },
  emit: (e: StreamEvent) => void, signal: AbortSignal,
): Promise<string> {
  const p = providerFor(deps.config(), req.providerId);
  const client = llmClient(req.localSourcesOnly ? {...p,serverWebSearch:false} : p, await deps.secret(`provider.${p.id}`), req.label);
  const fastNoReasoning = req.effort === "none";
  // The existing short-budget retrieval path also runs without a browser session.
  // Keep its low fallback independent of whether the chat picker has been opened.
  const shortBudget = !req.noStream && !req.responseFormat && req.directLookup &&
    p.format==="openai" && /^inkling-2-small$/i.test(p.model);
  const configured = resolveEffort(p, () => (req.effort === "none" ? "low" : req.effort) ?? "medium")
    ?? (shortBudget && req.effort === "low" ? "low" : null);
  const direct = shortBudget && configured==="low" && (!p.effort || autoEffort(p));
  const tryQuick = fastNoReasoning || !!direct;
  let started=false;
  const first=new AbortController();
  const timer=direct && p.stream ? setTimeout(()=>first.abort(),8000) : null;
  const generate=(quick:boolean)=>{
    const options:import("./llm/core").CompleteOptions = {
      beforeSend: req.beforeSend ?? req.directLookup,
      system: req.system, messages: [userMessage(req.user)], tools: [],
      noStream: req.noStream,
      responseFormat: req.responseFormat,
      signal:quick && direct?AbortSignal.any([signal,first.signal]):signal,
      effort:quick?"none":configured, thinkingTokenBudget:quick && direct?32:undefined,
      onDelta: d => {
        if(d.kind==="reasoning" && d.text) req.onReasoning?.(d.text);
        if(d.kind==="text" && d.text && !(quick && first.signal.aborted)){
          started=true;
          clearTimeout(timer);
          emit({delta:d.text});
        }
      },
    };
    if (!req.readTool) return completeAnswer(client,options,req.instruction);
    const tool=req.readTool;
    return readLoop(client,p,options,{...tool,read:args=>{
      // A tool step completed the first inference. Do not retry the whole
      // conversation when a later model request times out.
      started=true;
      clearTimeout(timer);
      return tool.read(args);
    }},req.instruction,()=>clearTimeout(timer));
  };
  const r=await generate(tryQuick).finally(()=>clearTimeout(timer)).catch(async error=>{
    // Only the first, uncommitted fast attempt may be repeated. Revalidate
    // document revisions and authorization before sending any material again.
    const unsupported=error instanceof LLMError && [400,422].includes(error.status) &&
      /reasoning|effort|thinking_token_budget/i.test(error.message);
    if(!tryQuick || started || signal.aborted || !((direct && first.signal.aborted) || unsupported))throw error;
    signal.throwIfAborted();
    return generate(false);
  });
  if (r.notice) throw new AssistError(r.notice, 502);
  if (!r.text.trim()) throw new AssistError("模型未返回正文，请重试", 502);
  return r.text;
}

/// 单次听写整理请求最长（字）
const MAX_DICTATION_CHARS = 30_000;

export function tidyDictationPrompt(hints: string[]): string {
  return [
    "请对语音听写稿做最少量的校对，逐句保留原话、语序和语言，补标点、断句和分段。",
    "- 这可能是连续录音中的一段。首尾的短句、半句和话题切换都要原样保留，不续写、不概括、不用近义词润色；",
    "- 保留原文的数字、日期、单位、否定词、限定条件、人名和术语。不根据常识推断或更改事实；",
    "- 只删明确的语气填充和无意义的结巴重复。明确改口（如周二，不对，周四）只留更正后的说法，保留有意的强调；",
    "- 仅在上下文或常用词能明确确认时修正识别错字，拿不准就照录。不要加标题或解释；",
    "- 只输出整理后的正文。",
    ...(hints.length ? [`用户常用的词（识别错时按这些写）：${hints.slice(0, 100).join("、")}`] : []),
  ].join("\n");
}

/// 听写：识别的文字交给模型整理（去口头语、改识别错误、标点、分段）。
/// 强制走非推理低延迟路径并设 12 秒上限，避免高思考强度主模型长时间思考导致客户端整理预算超时。
export async function tidyDictation(deps: AssistDeps, body: { text?: string; providerId?: string }, signal: AbortSignal): Promise<string> {
  const text = (body.text ?? "").trim();
  if (!text) return "";
  if (text.length > MAX_DICTATION_CHARS) throw new AssistError("听写太长了，没有整理", 413);
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  const out = await complete(deps, {
    system: tidyDictationPrompt(deps.speechHints()),
    user: text,
    label: "听写整理",
    beforeSend: deps.beforeSend,
    effort: "none",
    providerId: body.providerId,
  }, () => undefined, bounded);
  return out.trim() || text;
}

async function attachmentCache(deps: AssistDeps, atts: Attachment[]): Promise<AttachmentCache> {
  const text = new Map<string, string>();
  const b64 = new Map<string, string>();
  await Promise.all(atts.flatMap((a) => [
    a.fileKey && (async () => { const d = await deps.readBlob(a.fileKey!); if (d) b64.set(a.fileKey!, bytesToBase64(d)); })(),
    a.textKey && (async () => { const d = await deps.readBlob(a.textKey!); if (d) text.set(a.textKey!, new TextDecoder().decode(d)); })(),
    ...(a.imageKeys ?? []).map(async (k) => { const d = await deps.readBlob(k); if (d) b64.set(k, bytesToBase64(d)); }),
  ].filter(Boolean) as Promise<void>[]));
  return { base64: (k) => b64.get(k), text: (k) => text.get(k) };
}

// MARK: 语音识别

/// 识别用的服务：指定的，或当前选中的「语音识别」服务（只认云端服务；Apple 语音识别在设备上做）
const ELEVEN = "https://api.elevenlabs.io/v1";
const isEleven = (cfg: ServiceConfig) => baseOf(cfg,"") === ELEVEN;

function speechService(cfg: UserConfig, id?: string | null): ServiceConfig {
  const s = id ? cfg.services.find((x) => x.id === id) : activeService(cfg, "speech");
  if (!s) throw new AssistError("还没有配置语音识别服务", 409);
  if (s.kind !== "openaiTranscription" && s.kind !== "deepgram") throw new AssistError(`「${s.name}」在设备上识别，不经过服务器`, 409);
  return s;
}

/// 记住明确拒绝 `prompt` 字段的 OpenAI 兼容语音服务（如自建 vLLM 部署的 Cohere Transcribe 2），
/// 仅在去掉 prompt 重试成功后才写入缓存，避免无关 400 污染。
const promptUnsupported = new Map<string, number>();
const PROMPT_UNSUPPORTED_TTL = 6 * 3600_000;
const PROMPT_UNSUPPORTED_MAX = 200;

export function resetSpeechPromptCache() { promptUnsupported.clear(); }

function shortKeyHash(secret: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < secret.length; i++) {
    h ^= secret.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function isPromptUnsupportedError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e ?? "");
  const statusProp = (e as { status?: number } | null)?.status;
  const httpMatch = /^HTTP\s+(\d{3})\b/.exec(msg);
  const status = typeof statusProp === "number" ? statusProp : (httpMatch ? Number(httpMatch[1]) : undefined);
  if (status !== 400 && status !== 422) return false;
  return /\bprompt\b|extra_forbidden|extra inputs are not permitted|unexpected.*field|unknown.*field/i.test(msg);
}

function rememberPromptUnsupported(key: string) {
  if (promptUnsupported.size >= PROMPT_UNSUPPORTED_MAX) {
    const oldest = promptUnsupported.keys().next().value;
    if (oldest !== undefined) promptUnsupported.delete(oldest);
  }
  promptUnsupported.set(key, Date.now() + PROMPT_UNSUPPORTED_TTL);
}

/// OpenAI 兼容接口的提示词：「以下对话中可能出现这些词：……」，最多约 300 字；
/// 传入上一分段末尾（context）时附在后面，用于跨段续接人名、语种和标点风格。
export function hintPrompt(hints: string[], language?: string | null, context?: string | null): string | null {
  const words: string[] = [];
  let length = 0;
  for (const h of hints) {
    if (!h.trim() || /[\x00-\x1f\x7f]/.test(h) || length + [...h].length + 1 > 300) continue;
    words.push(h);
    length += [...h].length + 1;
  }
  const cleanCtx = (context ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(-120).trim();
  const isNonZh = !!language && !/^zh\b/i.test(language);
  const parts: string[] = [];
  if (words.length) {
    parts.push(isNonZh
      ? "The following terms may come up in this conversation: " + words.join(", ") + "."
      : "以下对话中可能出现这些词：" + words.join("、") + "。");
  }
  if (cleanCtx) {
    parts.push(isNonZh ? `Previous transcript: ${cleanCtx}` : `上文：${cleanCtx}`);
  }
  return parts.length ? parts.join(" ") : null;
}

/// 识别：过滤静音幻觉/异常复读，并按确认过的纠错替换
export async function transcribe(deps: AssistDeps, audio: Uint8Array, contentType: string, serviceId: string | null, signal: AbortSignal, context?: string | null): Promise<string> {
  const raw = await transcribeRaw(deps, audio, contentType, serviceId, signal, context);
  const clean = cleanSpeechNoise(raw);
  if (!clean) return "";
  const fixes = deps.speechFixes();
  return fixes.length ? applySpeechFixes(clean, fixes) : clean;
}

async function transcribeRaw(deps: AssistDeps, audio: Uint8Array, contentType: string, serviceId: string | null, signal: AbortSignal, context?: string | null): Promise<string> {
  if (!audio.byteLength) throw new AssistError("录音是空的");
  if (audio.byteLength > 25 * 1024 * 1024) throw new AssistError("录音超过 25 MB", 413);
  const config = deps.config();
  const cfg = speechService(config, serviceId);
  // 服务自己没填 Key 时，只借用同源且管理方一致的模型服务商的 Key
  const key = await RetrievalHTTP.key(cfg, config, deps.secret);
  await deps.beforeSend?.();
  const hints = deps.speechHints();
  const headers = new Headers();
  applyHeaderLines(headers, cfg.extraHeaders);
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);

  return withApiLabel({ kind: "speech", service: cfg.name, model: cfg.model || undefined, note: "语音识别" }, async () => {
    if (cfg.kind === "deepgram") {
      const model = cfg.model || "nova-3";
      const url = new URL("https://api.deepgram.com/v1/listen");
      url.searchParams.set("model", model);
      url.searchParams.set("smart_format", "true");
      if (cfg.language) url.searchParams.set("language", cfg.language);
      else url.searchParams.set("detect_language", "true");
      for (const h of hints.slice(0, 50)) url.searchParams.append(model.startsWith("nova-3") ? "keyterm" : "keywords", h);
      headers.set("authorization", `Token ${key}`);
      headers.set("content-type", contentType || "audio/mp4");
      const obj = await sendJSON(url, { method: "POST", headers, body: audio, signal: timeout });
      return String(obj.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? "");
    }
    if (isEleven(cfg)) {
      const form = new FormData();
      form.set("model_id", cfg.model || "scribe_v3");
      if (cfg.language) form.set("language_code", cfg.language);
      form.set("file", new Blob([audio], { type: contentType || "audio/mp4" }), "audio." + extFor(contentType));
      headers.delete("authorization");
      headers.set("xi-api-key", key);
      const result = await sendJSON(ELEVEN + "/speech-to-text", {
        method: "POST", redirect: "manual", headers, body: form, signal: timeout,
      });
      return String(result.text ?? "");
    }
    const base = baseOf(cfg, "https://api.openai.com/v1").replace(/\/audio\/transcriptions$/, "");
    const model = cfg.model || "whisper-1";
    const promptKey = `${cfg.id}|${base}|${model}`;
    const skipPrompt = (promptUnsupported.get(promptKey) ?? 0) > Date.now();
    const prompt = skipPrompt ? null : hintPrompt(hints, cfg.language || deps.lang?.(), context);
    if (key) headers.set("authorization", `Bearer ${key}`);
    const buildForm = (withPrompt: boolean) => {
      const form = new FormData();
      form.set("model", model);
      form.set("response_format", "json");
      if (cfg.language) form.set("language", cfg.language);
      if (withPrompt && prompt) form.set("prompt", prompt);
      form.set("file", new Blob([audio], { type: contentType || "audio/m4a" }), `audio.${extFor(contentType)}`);
      return form;
    };
    try {
      const obj = await sendJSON(`${base}/audio/transcriptions`, { method: "POST", redirect: "manual", headers, body: buildForm(!!prompt), signal: timeout });
      return String(obj.text ?? "");
    } catch (e) {
      if (!prompt || !isPromptUnsupportedError(e)) throw e;
      const obj = await sendJSON(`${base}/audio/transcriptions`, { method: "POST", redirect: "manual", headers, body: buildForm(false), signal: timeout });
      rememberPromptUnsupported(promptKey);
      return String(obj.text ?? "");
    }
  });
}

/// 实时识别（见 speech-stream.ts）的连接参数：OpenAI 兼容转写服务的 {Base URL}/realtime（vLLM 的实时接口）
export async function speechStreamTarget(deps: AssistDeps, serviceId: string | null): Promise<StreamTarget> {
  const config = deps.config();
  const cfg = speechService(config, serviceId);
  if (cfg.kind !== "openaiTranscription") throw new AssistError("这个识别服务没有实时接口", 409);
  if (cfg.realtime === false) throw new StreamDisabled("这个识别服务关掉了实时识别");
  const key = await RetrievalHTTP.key(cfg, config, deps.secret);
  const keyTag = key ? shortKeyHash(key) : "";
  const headers = new Headers();
  applyHeaderLines(headers, cfg.extraHeaders);
  if (isEleven(cfg)) {
    const model = cfg.model && /(live|realtime)/i.test(cfg.model) ? cfg.model : "scribe_v3_live";
    const url = new URL(ELEVEN + "/speech-to-text/realtime");
    url.searchParams.set("model_id", model);
    url.searchParams.set("audio_format", "pcm_16000");
    url.searchParams.set("commit_strategy", "manual");
    if (cfg.language) url.searchParams.set("language_code", cfg.language);
    headers.delete("authorization");
    headers.set("xi-api-key", key);
    return {
      protocol: "eleven", key: `eleven|${cfg.id}|${model}|${keyTag}`, url: url.href, headers,
      model, language: cfg.language || null, prompt: null, fixes: deps.speechFixes(),
    };
  }
  if (key) headers.set("authorization", `Bearer ${key}`);
  const base = baseOf(cfg, "https://api.openai.com/v1").replace(/\/audio\/transcriptions$/, "").replace(/\/+$/, "");
  return {
    key: `${cfg.id}|${base}|${cfg.model}|${keyTag}`,
    url: `${base}/realtime`,
    headers,
    model: cfg.model || "whisper-1",
    language: cfg.language || null,
    prompt: hintPrompt(deps.speechHints(), cfg.language || deps.lang?.()),
    fixes: deps.speechFixes(),
    ...(cfg.realtimeChunkSec ? { chunkMs: Math.min(5, Math.max(2, Math.round(cfg.realtimeChunkSec))) * 1000 } : {}),
  };
}

function extFor(type: string): string {
  const t = type.toLowerCase();
  if (t.includes("wav")) return "wav";
  if (t.includes("webm")) return "webm";
  if (t.includes("ogg")) return "ogg";
  if (t.includes("mpeg") || t.includes("mp3")) return "mp3";
  return "m4a";
}

// MARK: 朗读

export async function speak(deps: AssistDeps, body: { text?: string; serviceId?: string }, signal: AbortSignal): Promise<Response> {
  const text = (body.text ?? "").trim();
  if (!text) throw new AssistError("没有要朗读的文字");
  if (text.length > 4000) throw new AssistError("一次最多朗读 4000 字");
  const c = deps.config();
  const cfg = body.serviceId ? c.services.find((x) => x.id === body.serviceId) : activeService(c, "tts");
  if (!cfg) throw new AssistError("还没有配置朗读服务", 409);
  if (cfg.kind !== "openaiTTS") throw new AssistError(`「${cfg.name}」在设备上朗读，不经过服务器`, 409);
  const key = await RetrievalHTTP.key(cfg, c, deps.secret);
  const base = baseOf(cfg, "https://api.openai.com/v1").replace(/\/audio\/speech$/, "");
  const headers = new Headers({ "content-type": "application/json" });
  if (key) headers.set("authorization", `Bearer ${key}`);
  applyHeaderLines(headers, cfg.extraHeaders);
  const voice = (cfg.voice ?? "").trim() || "alloy";
  return withApiLabel({ kind: "speech", service: cfg.name, model: cfg.model || undefined, note: "朗读" }, async () => {
    const eleven = isEleven(cfg);
    if (eleven) {
      if (!cfg.voice?.trim()) throw new AssistError("请填写 ElevenLabs Voice ID");
      headers.delete("authorization");
      headers.set("xi-api-key", key);
    }
    const resp = await doFetch(eleven ? ELEVEN+"/text-to-speech/"+encodeURIComponent(voice) : `${base}/audio/speech`, {
      method: "POST", redirect: "manual", headers, signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
      body: JSON.stringify(eleven ? {text,model_id:cfg.model || "eleven_v4_turbo"} : { model: cfg.model || "gpt-4o-mini-tts", input: text, voice, response_format: "mp3" }),
    });
    if (!resp.ok) throw new AssistError(`「${cfg.name}」朗读失败：HTTP ${resp.status}：${extractMessage(await resp.text())}`, 502);
    const audio = await resp.arrayBuffer();
    if (!audio.byteLength) throw new AssistError("服务返回了空的音频", 502);
    return new Response(audio, { headers: { "content-type": resp.headers.get("content-type") ?? "audio/mpeg" } });
  });
}

// MARK: 流式响应

/// NDJSON：每行一个事件（delta / progress），最后一行是 done 或 error。客户端断开时取消
/// tr：把出错消息翻译成用户的语言（见 i18n.ts 的 trError）
export function ndjsonStream(
  signal: AbortSignal,
  work: (emit: (e: StreamEvent) => void, signal: AbortSignal) => Promise<string>,
  tr: (s: string) => string = (s) => s,
  doneGateway?: () => GatewayTiming[] | undefined,
): Response {
  const ts = new TransformStream<Uint8Array, Uint8Array>();
  const w = ts.writable.getWriter();
  const enc = new TextEncoder();
  const ac = new AbortController();
  signal.addEventListener("abort", () => ac.abort(signal.reason), { once: true });
  let closed = false;
  const write = (e: StreamEvent) => {
    if (closed) return;
    w.write(enc.encode(JSON.stringify(e) + "\n")).catch(() => { closed = true; ac.abort(new Error("client gone")); });
  };
  (async () => {
    try {
      const text = await work(write, ac.signal);
      const gateway = doneGateway?.();
      write({ done: true, text, ...(gateway ? { gateway } : {}) });
    } catch (e) {
      write({ error: tr(e instanceof Error ? e.message : String(e)) });
    } finally {
      closed = true;
      await w.close().catch(() => undefined);
    }
  })();
  return new Response(ts.readable, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" } });
}
