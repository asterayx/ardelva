/**
 * Pure, zero-dependency, quote- and escape-aware balanced JSON extractor.
 * Safe for both Cloudflare Workers / Node server code and browser / WebEmbed bundles.
 */

function findBalancedJson(text: string, expected?: "object" | "array"): { raw: string; value: unknown } | null {
  const openChar = expected === "object" ? "{" : expected === "array" ? "[" : null;
  const n = text.length;
  for (let start = 0; start < n; start++) {
    const ch = text[start];
    if (openChar ? ch !== openChar : ch !== "{" && ch !== "[") continue;
    const closeChar = ch === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < n; i++) {
      const c = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') {
        inString = true;
      } else if (c === ch) {
        depth++;
      } else if (c === closeChar) {
        depth--;
        if (depth === 0) {
          const candidate = text.slice(start, i + 1);
          try {
            const parsed: unknown = JSON.parse(candidate);
            const matchesType =
              expected === "object"
                ? parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
                : expected === "array"
                  ? Array.isArray(parsed)
                  : parsed !== null && typeof parsed === "object";
            if (matchesType) return { raw: candidate, value: parsed };
          } catch {
            // Keep scanning: e.g. prose contained `{placeholder}` before the real JSON payload.
          }
          break;
        }
      }
    }
  }
  return null;
}

const FENCE_RE = /```(?:json)?\s*\n?([\s\S]*?)```/gi;

export function parseJsonValue<T = unknown>(
  text: string,
  expected?: "object" | "array",
): { ok: true; value: T; raw: string } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, error: "模型返回为空，缺少合法 JSON" };

  try {
    const direct: unknown = JSON.parse(trimmed);
    const matches =
      expected === "object"
        ? direct !== null && typeof direct === "object" && !Array.isArray(direct)
        : expected === "array"
          ? Array.isArray(direct)
          : direct !== null && typeof direct === "object";
    if (matches) return { ok: true, value: direct as T, raw: trimmed };
  } catch {
    // Fall through to fenced / balanced scan.
  }

  FENCE_RE.lastIndex = 0;
  for (const m of trimmed.matchAll(FENCE_RE)) {
    const inside = (m[1] ?? "").trim();
    if (!inside) continue;
    const hit = findBalancedJson(inside, expected);
    if (hit) return { ok: true, value: hit.value as T, raw: hit.raw };
  }

  const hit = findBalancedJson(trimmed, expected);
  if (hit) return { ok: true, value: hit.value as T, raw: hit.raw };

  return {
    ok: false,
    error: expected === "array" ? "未找到合法的 JSON 数组" : expected === "object" ? "未找到合法的 JSON 对象" : "不是合法的 JSON",
  };
}

export function extractJson(text: string, expected?: "object" | "array"): string | null {
  const res = parseJsonValue(text, expected);
  return res.ok ? res.raw : null;
}
