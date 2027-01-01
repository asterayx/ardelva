/**
 * Pure, zero-dependency, quote- and escape-aware balanced JSON extractor.
 * Safe for both Cloudflare Workers / Node server code and browser / WebEmbed bundles.
 */

export interface JsonCandidate {
  raw: string;
  value: unknown;
}

function matchesExpected(value: unknown, expected?: "object" | "array"): boolean {
  if (expected === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  if (expected === "array") return Array.isArray(value);
  return value !== null && typeof value === "object";
}

function rootTypeError(expected?: "object" | "array"): string {
  if (expected === "object") return "JSON 根类型错误，期望对象";
  if (expected === "array") return "JSON 根类型错误，期望数组";
  return "JSON 根类型错误，期望对象或数组";
}

/** True if `text` starting at `pos` looks like the start of a JSON container payload (not prose like `[1]` or `{name}`). */
function looksLikeJsonContainerStart(text: string, pos: number): boolean {
  const open = text[pos];
  let j = pos + 1;
  while (j < text.length && /\s/.test(text[j])) j++;
  const next = text[j];
  if (open === "{") return next === '"' || next === "}";
  if (open === "[") return next === "{" || next === "[" || next === '"' || next === "]";
  return false;
}

/**
 * Scan top-level balanced JSON containers using a unified `{`/`[` stack.
 * Never descends into a failed or unclosed outer container to mine inner objects.
 */
function scanTopLevelCandidates(text: string, expected?: "object" | "array"): JsonCandidate[] {
  const out: JsonCandidate[] = [];
  const n = text.length;
  for (let start = 0; start < n; start++) {
    const ch = text[start];
    if (ch !== "{" && ch !== "[") continue;
    const stack: string[] = [ch === "{" ? "}" : "]"];
    let inString = false;
    let escaped = false;
    let closedAt = -1;
    let mismatched = false;

    for (let i = start + 1; i < n; i++) {
      const c = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') {
        inString = true;
      } else if (c === "{") {
        stack.push("}");
      } else if (c === "[") {
        stack.push("]");
      } else if (c === "}" || c === "]") {
        if (stack[stack.length - 1] === c) {
          stack.pop();
          if (stack.length === 0) {
            closedAt = i;
            break;
          }
        } else {
          mismatched = true;
          break;
        }
      }
    }

    if (closedAt >= 0) {
      const candidate = text.slice(start, closedAt + 1);
      try {
        const parsed: unknown = JSON.parse(candidate);
        if (matchesExpected(parsed, expected)) {
          out.push({ raw: candidate, value: parsed });
        }
        // Valid outer JSON container (even if wrong root type): skip past it, never mine inner values.
        start = closedAt;
      } catch {
        // Invalid container: if it was a real JSON-like payload, skip past it; if prose like `{foo}`, skip past it too.
        start = closedAt;
      }
      continue;
    }

    // Unclosed or mismatched container: if this looks like truncated JSON (or starts at index 0),
    // abort scanning so nested sub-objects inside truncated JSON are never extracted.
    if (start === 0 || (!mismatched && looksLikeJsonContainerStart(text, start))) {
      break;
    }
  }
  return out;
}

function isCitationLikeArray(value: unknown): boolean {
  return Array.isArray(value) && value.length === 1 && typeof value[0] === "number" && Number.isInteger(value[0]);
}

function pickBestCandidate(candidates: readonly JsonCandidate[], expected?: "object" | "array"): JsonCandidate | null {
  if (!candidates.length) return null;
  if (candidates.length === 1) return candidates[0];
  if (expected === "array") {
    const nonCitation = candidates.filter((c) => !isCitationLikeArray(c.value));
    if (nonCitation.length === 1) return nonCitation[0];
    if (nonCitation.length > 1) return nonCitation[nonCitation.length - 1];
  }
  return candidates[0];
}

const FENCE_RE = /```(?:json)?\s*\n?([\s\S]*?)```/gi;

/**
 * Extract all top-level valid JSON candidates matching `expected` root type.
 * Returns `{ ok: false, error }` immediately if the entire input is valid JSON with the wrong root type
 * or clearly truncated JSON starting with `{` / `[`.
 */
export function extractJsonCandidates(
  text: string,
  expected?: "object" | "array",
): { ok: true; candidates: JsonCandidate[] } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, error: "模型返回为空，缺少合法 JSON" };

  try {
    const direct: unknown = JSON.parse(trimmed);
    if (matchesExpected(direct, expected)) {
      return { ok: true, candidates: [{ raw: trimmed, value: direct }] };
    }
    return { ok: false, error: rootTypeError(expected) };
  } catch {
    // Fall through to fenced / top-level balanced scan.
  }

  FENCE_RE.lastIndex = 0;
  const fencedCandidates: JsonCandidate[] = [];
  for (const m of trimmed.matchAll(FENCE_RE)) {
    const inside = (m[1] ?? "").trim();
    if (!inside) continue;
    try {
      const direct: unknown = JSON.parse(inside);
      if (matchesExpected(direct, expected)) {
        fencedCandidates.push({ raw: inside, value: direct });
      }
      continue;
    } catch {
      // Scan top-level inside fence (respects truncated-JSON guard).
    }
    fencedCandidates.push(...scanTopLevelCandidates(inside, expected));
  }
  if (fencedCandidates.length) return { ok: true, candidates: fencedCandidates };

  const scanned = scanTopLevelCandidates(trimmed, expected);
  if (scanned.length) return { ok: true, candidates: scanned };

  return {
    ok: false,
    error: expected === "array" ? "未找到合法的 JSON 数组" : expected === "object" ? "未找到合法的 JSON 对象" : "不是合法的 JSON",
  };
}

export function parseJsonValue<T = unknown>(
  text: string,
  expected?: "object" | "array",
): { ok: true; value: T; raw: string } | { ok: false; error: string } {
  const res = extractJsonCandidates(text, expected);
  if (!res.ok) return res;
  const hit = pickBestCandidate(res.candidates, expected);
  if (!hit) {
    return {
      ok: false,
      error: expected === "array" ? "未找到合法的 JSON 数组" : expected === "object" ? "未找到合法的 JSON 对象" : "不是合法的 JSON",
    };
  }
  return { ok: true, value: hit.value as T, raw: hit.raw };
}

export function extractJson(text: string, expected?: "object" | "array"): string | null {
  const res = parseJsonValue(text, expected);
  return res.ok ? res.raw : null;
}
