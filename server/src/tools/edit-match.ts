/**
 * Strict Edits, Forgiving Feedback (inspired by Mistral Vibe's search_replace diagnostics).
 * Exact-match editing remains strict (never silently fuzzy-writes), but when a match
 * fails or is ambiguous, we locate the closest match or occurrence line numbers and
 * return a concise diff/context hint so the model self-corrects in one turn.
 */

const MAX_SCAN_LINES = 1500;
const MAX_DIFF_LINES = 24;
const MAX_SNIPPET_CHARS = 1200;
const MAX_AMBIGUOUS_HITS = 5;
const MIN_SIMILARITY = 0.45;

const PUNCT_MAP: Record<string, string> = {
  "，": ",",
  "。": ".",
  "：": ":",
  "；": ";",
  "！": "!",
  "？": "?",
  "（": "(",
  "）": ")",
  "【": "[",
  "】": "]",
  "“": "\"",
  "”": "\"",
  "‘": "'",
  "’": "'",
  "、": ",",
  "　": " ",
};

function normalizeLineEndings(s: string): string {
  return s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function normalizePunctAndSpace(s: string): string {
  return normalizeLineEndings(s)
    .replace(/[，。：；！？（）【】“”‘’、　]/g, (ch) => PUNCT_MAP[ch] ?? ch)
    .split("\n")
    .map((l) => l.replace(/[ \t]+$/g, "").replace(/[ \t]{2,}/g, " "))
    .join("\n");
}

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  const clean = s.replace(/\r\n/g, "\n");
  if (clean.length < 2) {
    if (clean.length === 1) m.set(clean, 1);
    return m;
  }
  for (let i = 0; i < clean.length - 1; i++) {
    const bg = clean.slice(i, i + 2);
    m.set(bg, (m.get(bg) ?? 0) + 1);
  }
  return m;
}

/** Sørensen–Dice bigram similarity in [0, 1]. Works equally well for CJK and Latin text. */
export function bigramSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (!a.length || !b.length) return 0;
  const ba = bigrams(a);
  const bb = bigrams(b);
  let totalA = 0;
  for (const n of ba.values()) totalA += n;
  let totalB = 0;
  for (const n of bb.values()) totalB += n;
  if (!totalA || !totalB) return 0;
  let overlap = 0;
  for (const [k, na] of ba) {
    const nb = bb.get(k);
    if (nb) overlap += Math.min(na, nb);
  }
  return (2 * overlap) / (totalA + totalB);
}

export interface ClosestMatch {
  startLine: number; // 1-based
  endLine: number;   // 1-based inclusive
  actual: string;
  similarity: number;
  hint?: string;
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

/** Locate the best line-window match in `content` for `needle`. */
export function findClosestMatch(content: string, needle: string): ClosestMatch | null {
  if (!content || !needle) return null;

  // Fast check 1: exact match after normalizing CRLF -> LF
  const normContentLF = normalizeLineEndings(content);
  const normNeedleLF = normalizeLineEndings(needle);
  const lfIdx = normContentLF.indexOf(normNeedleLF);
  if (lfIdx >= 0) {
    const startLine = lineNumberAt(normContentLF, lfIdx);
    const endLine = startLine + normNeedleLF.split("\n").length - 1;
    const lines = normContentLF.split("\n");
    return {
      startLine,
      endLine,
      actual: lines.slice(startLine - 1, endLine).join("\n"),
      similarity: 0.99,
      hint: "换行符格式不一致（CRLF 与 LF 差异）",
    };
  }

  // Fast check 2: exact match after normalizing full-width/half-width punctuation & trailing whitespace
  const lines = normContentLF.split("\n");
  const needleLines = normNeedleLF.split("\n");
  const winLen = Math.max(1, needleLines.length);
  const scanCount = Math.min(lines.length, MAX_SCAN_LINES);
  const normNeedleLoose = normalizePunctAndSpace(normNeedleLF);

  for (let i = 0; i <= scanCount - winLen; i++) {
    const actual = lines.slice(i, i + winLen).join("\n");
    if (normalizePunctAndSpace(actual) === normNeedleLoose) {
      return {
        startLine: i + 1,
        endLine: i + winLen,
        actual,
        similarity: 0.96,
        hint: "标点全半角、引号或行尾空白存在细微差异",
      };
    }
  }

  // Sliding line-window fuzzy search (check winLen, and +/- 1 line when multi-line)
  const candidateLengths = winLen > 1 ? [winLen, winLen - 1, winLen + 1] : [1];
  let best: ClosestMatch | null = null;
  const maxNeedle = normNeedleLF.slice(0, MAX_SNIPPET_CHARS);

  for (const len of candidateLengths) {
    if (len < 1 || len > scanCount) continue;
    for (let i = 0; i <= scanCount - len; i++) {
      const actual = lines.slice(i, i + len).join("\n");
      // Quick length-ratio filter to skip hopeless windows cheaply
      const maxL = Math.max(actual.length, maxNeedle.length);
      const minL = Math.min(actual.length, maxNeedle.length);
      if (maxL > 0 && minL / maxL < 0.3) continue;
      const sim = bigramSimilarity(maxNeedle, actual.slice(0, MAX_SNIPPET_CHARS));
      if (sim >= MIN_SIMILARITY && (!best || sim > best.similarity)) {
        best = { startLine: i + 1, endLine: i + len, actual, similarity: sim };
      }
    }
  }

  // Single-line substring refinement when needle is a short inline phrase inside a long line
  if (!best && winLen === 1 && normNeedleLF.length >= 4 && normNeedleLF.length <= 200) {
    for (let i = 0; i < scanCount; i++) {
      const line = lines[i];
      if (line.length < normNeedleLF.length) continue;
      const sim = bigramSimilarity(normNeedleLF, line.slice(0, MAX_SNIPPET_CHARS));
      if (sim >= MIN_SIMILARITY && (!best || sim > best.similarity)) {
        best = { startLine: i + 1, endLine: i + 1, actual: line, similarity: sim };
      }
    }
  }

  return best;
}

function formatLineDiff(expected: string, actual: string): string {
  const expLines = normalizeLineEndings(expected).split("\n");
  const actLines = normalizeLineEndings(actual).split("\n");
  const maxLines = Math.max(expLines.length, actLines.length);
  const out: string[] = [];
  for (let i = 0; i < maxLines && out.length < MAX_DIFF_LINES; i++) {
    const e = expLines[i];
    const a = actLines[i];
    if (e === a) {
      out.push(`  ${a}`);
    } else {
      if (e !== undefined) out.push(`- ${e}`);
      if (a !== undefined && out.length < MAX_DIFF_LINES) out.push(`+ ${a}`);
    }
  }
  if (maxLines > MAX_DIFF_LINES) out.push("…（更多差异已省略）");
  const joined = out.join("\n");
  return joined.length > MAX_SNIPPET_CHARS ? joined.slice(0, MAX_SNIPPET_CHARS) + "\n…" : joined;
}

/** Locate up to MAX_AMBIGUOUS_HITS occurrences with 1-based line numbers and compact previews. */
export function describeMultipleMatches(content: string, needle: string): string {
  const hits: string[] = [];
  const lines = normalizeLineEndings(content).split("\n");
  let pos = 0;
  let total = 0;
  while (pos <= content.length) {
    const idx = content.indexOf(needle, pos);
    if (idx < 0) break;
    total++;
    if (hits.length < MAX_AMBIGUOUS_HITS) {
      const lineNo = lineNumberAt(content, idx);
      const preview = (lines[lineNo - 1] ?? "").trim().slice(0, 80);
      hits.push(`第 ${lineNo} 行：${preview}`);
    }
    pos = idx + Math.max(1, needle.length);
  }
  if (!hits.length) return "";
  const extra = total > hits.length ? `\n（其余 ${total - hits.length} 处已省略）` : "";
  return `匹配位置：\n${hits.map((h) => `- ${h}`).join("\n")}${extra}`;
}

export interface EditMismatchOptions {
  /** Base error headline for 0 matches. */
  notFoundBase: string;
  /** Base error headline for >1 matches (receives count). */
  multipleBase: (count: number) => string;
}

/**
 * Produce a strict, actionable mismatch diagnostic for exact-match edit tools.
 * Never mutates content; returns an error string suitable for ToolError.
 */
export function diagnoseEditMismatch(
  content: string,
  needle: string,
  count: number,
  opts: EditMismatchOptions,
): string {
  if (count > 1) {
    const details = describeMultipleMatches(content, needle);
    return details ? `${opts.multipleBase(count)}\n${details}` : opts.multipleBase(count);
  }
  const closest = findClosestMatch(content, needle);
  if (!closest) return opts.notFoundBase;
  const pct = Math.round(closest.similarity * 100);
  const loc = closest.startLine === closest.endLine
    ? `第 ${closest.startLine} 行`
    : `第 ${closest.startLine}–${closest.endLine} 行`;
  const hint = closest.hint ? `（${closest.hint}）` : "";
  const diff = formatLineDiff(needle, closest.actual);
  return `${opts.notFoundBase}\n最接近的原文位于${loc}（相似度 ${pct}%）${hint}，差异如下（- 你提供的原文 / + 文档实际内容）：\n${diff}`;
}
