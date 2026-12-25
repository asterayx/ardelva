import type { ChatMessage } from "./types";
import { withContext } from "./llm";

const TOOL_RESULT_KEEP = 2000;
const TOOL_RESULT_COMPACT_HEAD = 360;
const TOOL_RESULT_COMPACT_TAIL = 240;
const TOOL_RESULT_COMPACT_MIN = TOOL_RESULT_COMPACT_HEAD + TOOL_RESULT_COMPACT_TAIL + 80;
const SUMMARY_TOOL_HEAD = 950;
const SUMMARY_TOOL_TAIL = 450;
const SUMMARY_TOOL_MAX = SUMMARY_TOOL_HEAD + SUMMARY_TOOL_TAIL + 60;
const SUMMARY_TRANSCRIPT_MAX = 60_000;

/** Rough token estimate: CJK ≈ 1 token/char, other ≈ 4 chars/token. */
export function estimateTextTokens(s: string): number {
  let cjk = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0x2e80) cjk++;
  }
  return cjk + Math.ceil((s.length - cjk) / 4);
}

/** Rough token estimate across messages (matches Runner's historical convention). */
export function estimateTokens(msgs: readonly ChatMessage[]): number {
  let n = 0;
  for (const m of msgs) {
    n += 4 + estimateTextTokens(m.role === "user" ? withContext(m) : m.text);
    for (const c of m.toolCalls) n += estimateTextTokens(c.arguments) + 10;
    for (const a of m.attachments ?? []) n += (a.kind === "image" ? 1500 : 3000) + (a.imageKeys?.length ?? 0) * 1500;
  }
  return n;
}

export interface CompactTriggerInput {
  historyTokens: number;
  systemTokens?: number;
  /** Estimated tokens of tool schemas included in provider-reported lastActualInputTokens. */
  toolTokens?: number;
  /** Provider-reported total input tokens from the latest completed step of this run, if any. */
  lastActualInputTokens?: number | null;
  budget: number;
}

/**
 * Determine whether proactive compaction should run before the next model call.
 * Accounts for system prompt overhead and actual provider-reported usage when available
 * (Mistral Vibe auto-compact pattern) while subtracting static tool-schema overhead and
 * avoiding futile compaction loops when history is already smaller than the retain floor.
 */
export function shouldProactivelyCompact(input: CompactTriggerInput): boolean {
  const estimatedTotal = input.historyTokens + (input.systemTokens ?? 0);
  if (estimatedTotal > input.budget) return true;
  if (typeof input.lastActualInputTokens === "number") {
    const adjustedActual = Math.max(0, input.lastActualInputTokens - (input.toolTokens ?? 0));
    if (adjustedActual > input.budget && input.historyTokens > input.budget * 0.45) return true;
  }
  return false;
}

/** Safe UTF-16 slice avoiding split surrogate pairs. */
function safeSliceStart(s: string, len: number): string {
  if (s.length <= len) return s;
  const code = s.charCodeAt(len - 1);
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? len - 1 : len);
}

function safeSliceEnd(s: string, len: number): string {
  if (s.length <= len) return s;
  const start = s.length - len;
  const code = s.charCodeAt(start);
  return s.slice(code >= 0xdc00 && code <= 0xdfff ? start + 1 : start);
}

function headTailPreview(text: string, head: number, tail: number, label: string): string {
  const h = safeSliceStart(text, head);
  const t = safeSliceEnd(text, tail);
  return `${h}\n…[${label}，原长度 ${text.length} 字符]…\n${t}`;
}

const shortResult = (m: ChatMessage): ChatMessage => ({
  ...m,
  text: safeSliceStart(m.text, TOOL_RESULT_KEEP) + `\n…[较早的工具结果已截断，原长度 ${m.text.length} 字符]`,
});

const compactResult = (m: ChatMessage): ChatMessage => ({
  ...m,
  text: headTailPreview(m.text, TOOL_RESULT_COMPACT_HEAD, TOOL_RESULT_COMPACT_TAIL, "较早工具结果已压缩；如需全文可重新调用工具"),
});

/**
 * Progressive tool-result shrinking that preserves prompt prefix caching on normal turns:
 * - Stage 1: Shrink tool outputs from prior turns (> 2000 chars); keep current turn full.
 *   If current turn alone exceeds budget, keep the latest 2 assistant steps full and shrink older steps in the current turn to 2000 chars.
 * - Stage 2 (overflow shield): If still over budget, compact prior turns and older current-turn steps (>= 2 steps back)
 *   to a head+tail preview (~600 chars) so errors/summaries at the tail stay visible without blowing the window.
 * - Stage 3 (hard emergency): If still over budget * 1.15, trim the 2nd-to-last step to 2000 chars while keeping the latest step intact.
 */
export function shrinkOldToolResults(history: ChatMessage[], budget = Infinity): ChatMessage[] {
  let turn = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === "user" && !history[i].isNote) {
      turn = i;
      break;
    }
  }
  const out = history.map((m, i) => (i < turn && m.role === "tool" && m.text.length > TOOL_RESULT_KEEP ? shortResult(m) : m));
  if (estimateTokens(out) <= budget) return out;

  // Stage 1b: current turn itself exceeds budget -> shrink current-turn tool results older than the last 2 steps.
  let assistantSeen = 0;
  for (let i = out.length - 1; i >= turn; i--) {
    const m = out[i];
    if (m.role === "assistant") assistantSeen++;
    if (m.role === "tool" && assistantSeen >= 2 && m.text.length > TOOL_RESULT_KEEP) out[i] = shortResult(m);
  }
  if (estimateTokens(out) <= budget) return out;

  // Stage 2: compact older tool results (prior turns + >= 2 steps back in current turn) with head+tail preservation.
  // Always read from original `history[i]` so true tail & true original length are preserved (never double-truncate).
  for (let i = 0; i < turn; i++) {
    const orig = history[i];
    if (orig.role === "tool" && orig.text.length > TOOL_RESULT_COMPACT_MIN) out[i] = compactResult(orig);
  }
  assistantSeen = 0;
  for (let i = out.length - 1; i >= turn; i--) {
    const orig = history[i];
    if (orig.role === "assistant") assistantSeen++;
    if (orig.role === "tool" && assistantSeen >= 2 && orig.text.length > TOOL_RESULT_COMPACT_MIN) out[i] = compactResult(orig);
  }
  if (estimateTokens(out) <= budget * 1.15) return out;

  // Stage 3: extreme single-step bloat -> shrink 2nd-to-last step to 2000 chars, always leaving the latest step intact.
  assistantSeen = 0;
  for (let i = out.length - 1; i >= turn; i--) {
    const orig = history[i];
    if (orig.role === "assistant") assistantSeen++;
    if (orig.role === "tool" && assistantSeen === 1 && orig.text.length > TOOL_RESULT_KEEP) out[i] = shortResult(orig);
  }
  return out;
}

/**
 * Group messages into atomic compaction units so an assistant message with toolCalls
 * and all of its corresponding tool result messages are never split across the transcript cap.
 */
export function groupCompactionUnits(msgs: readonly ChatMessage[]): ChatMessage[][] {
  const units: ChatMessage[][] = [];
  let i = 0;
  while (i < msgs.length) {
    const m = msgs[i];
    if (m.role === "assistant" && m.toolCalls.length > 0) {
      const unit: ChatMessage[] = [m];
      i++;
      while (i < msgs.length && msgs[i].role === "tool") {
        unit.push(msgs[i]);
        i++;
      }
      units.push(unit);
    } else {
      units.push([m]);
      i++;
    }
  }
  return units;
}

function formatCompactionMessage(m: ChatMessage, toolMax = SUMMARY_TOOL_MAX, toolHead = SUMMARY_TOOL_HEAD, toolTail = SUMMARY_TOOL_TAIL): string {
  if (m.role === "tool") {
    const body = m.text.length > toolMax
      ? headTailPreview(m.text, toolHead, toolTail, "工具输出节选")
      : m.text;
    return `[工具 ${m.toolName ?? ""}${m.isError ? " 失败" : ""} 结果] ${body}`;
  }
  const calls = m.toolCalls.length
    ? `\n[调用工具] ${m.toolCalls.map((c) => `${c.name}(${c.arguments.slice(0, 260)})`).join("; ")}`
    : "";
  const atts = m.attachments?.length ? `\n[附件] ${m.attachments.map((a) => a.filename).join("、")}` : "";
  return `${m.role === "user" ? "用户" : "助理"}：${m.text}${atts}${calls}`;
}

/** Build structured compaction prompt preserving goals, exact paths/IDs, tool outcomes, and open items. */
export function buildCompactionPrompt(
  previous: string | null,
  msgs: readonly ChatMessage[],
  language: "zh" | "en" = "zh",
  maxTranscriptChars = SUMMARY_TRANSCRIPT_MAX,
): {
  system: string;
  user: string;
  includedCount: number;
} {
  const units = groupCompactionUnits(msgs);
  const chunks: string[] = [];
  let totalChars = 0;
  let includedCount = 0;

  for (const unit of units) {
    let block = unit.map((m) => formatCompactionMessage(m)).join("\n\n");
    const sep = chunks.length > 0 ? 2 : 0;
    if (chunks.length > 0 && totalChars + sep + block.length > maxTranscriptChars) {
      break;
    }
    if (chunks.length === 0 && block.length > maxTranscriptChars) {
      // Single atomic unit exceeds budget: keep every message in the unit (call + all results) within per-message budget.
      const perMsg = Math.max(240, Math.floor((maxTranscriptChars - unit.length * 40) / unit.length));
      const head = Math.max(120, Math.floor(perMsg * 0.6));
      const tail = Math.max(80, Math.floor(perMsg * 0.3));
      block = unit.map((m) => {
        const formatted = formatCompactionMessage(m, perMsg, head, tail);
        return formatted.length > perMsg + 120
          ? headTailPreview(formatted, head, tail, "单条超长内容节选")
          : formatted;
      }).join("\n\n");
    }
    chunks.push(block);
    totalChars += sep + block.length;
    includedCount += unit.length;
  }

  const transcript = chunks.join("\n\n");

  const system = language === "en"
    ? [
        "You are writing a structured working summary of a long conversation for the assistant to continue seamlessly.",
        "Organize concisely under short bullet sections (under 1000 words total), preserving:",
        "1. User goals, constraints, and latest preference corrections",
        "2. Verified facts, exact numbers, and exact identifiers/references (note names [[...]], table IDs, URLs, filenames)",
        "3. Completed actions, decisions made, and key tool outcomes",
        "4. Errors/blockers encountered and remaining open items",
        "Do not invent details. Output only the summary.",
      ].join("\n")
    : [
        "你在为一段长对话编写结构化工作摘要，供助理无缝接续后续任务。",
        "按以下简短分节用条目式提炼（总字数不超过 1000 字），务必保留精确信息：",
        "1. 用户目标、约束与最新偏好更正",
        "2. 已确认的事实、数字与精确引用（笔记名 [[...]]、表格 ID、URL、生成的文件名）",
        "3. 已完成的操作、关键决定与重要工具结果",
        "4. 遇到的错误/阻塞及尚未完成的事项",
        "不得编造未出现的事实。只输出摘要正文。",
      ].join("\n");

  const user = (previous ? `## 之前的摘要\n${previous}\n\n` : "")
    + `## 需要并入摘要的对话\n${transcript}`;

  return { system, user, includedCount };
}
