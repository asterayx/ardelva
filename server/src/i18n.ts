// 服务器产生的用户可见文字（错误、对话里的提示、运行状态、推送等）的语言：中文（源语言）/ English。
// - 写法：照常写中文，包一层 tr(lang, "中文")；英文在 i18n/en.ts 里按中文原文查（没有翻译时用中文）。
// - 变量：和网页 t() 一样，tr(lang, "已导入 {n} 个技能", { n: 3 })；英文里 {n:skill:skills} 按数量选单复数。
// - 服务内部抛出的错误照常写中文，在出口（HTTP 返回的 { error }、NDJSON 流里的 error）用 trError 统一翻译：
//   带 {变量} 的词条编译成正则，「找不到「foo」」能匹配「找不到「{name}」」，变量部分再递归翻译一次。
// - 只翻译给用户看的文字；工具说明、工具结果、给模型的提示保持中文（英文系统提示会让模型用英文回答）。
// - 笔记里的数据（文件夹名、页面类型、属性名）不在这里。
import { en } from "./i18n/en";

export type Lang = "zh" | "en";

/// 账号设置里的语言：没有设置时是中文（原来的行为）
export function langOf(settings?: { language?: string | null } | null): Lang {
  return settings?.language === "en" ? "en" : "zh";
}

export type Vars = Record<string, string | number>;

function fill(s: string, vars?: Vars): string {
  if (!vars) return s;
  return s.replace(/\{(\w+)(?::([^:{}]*):([^{}]*))?\}/g, (m, k: string, one?: string, many?: string) => {
    if (!(k in vars)) return m;
    const v = vars[k];
    if (one !== undefined) return Number(v) === 1 ? one : (many ?? one);
    return String(v);
  });
}

/// 按语言取文字：zh 原样（填变量），en 查词典（没有就用中文）
export function tr(lang: Lang, zh: string, vars?: Vars): string {
  if (lang === "zh") return fill(zh.replace(/\{(\w+):[^:{}]*:[^{}]*\}/g, "{$1}"), vars);
  return fill(en[zh] ?? zh, vars);
}

// MARK: 出口翻译

type Pattern = { re: RegExp; names: string[]; key: string; weight: number };
let patterns: Pattern[] | null = null;

/// 带变量的词条编译成正则（字面部分长的优先，越具体越先匹配）
function compiled(): Pattern[] {
  if (patterns) return patterns;
  const out: Pattern[] = [];
  for (const key of Object.keys(en)) {
    if (!/\{\w+\}/.test(key)) continue;
    const names: string[] = [];
    let src = "", last = 0;
    for (const m of key.matchAll(/\{(\w+)\}/g)) {
      src += escape(key.slice(last, m.index)) + (NUMERIC.has(m[1]) ? "(\\d[\\d.,]*)" : "([\\s\\S]+?)");
      names.push(m[1]);
      last = m.index! + m[0].length;
    }
    src += escape(key.slice(last));
    const weight = key.replace(/\{\w+\}/g, "").length;
    if (weight < 2) continue; // 只有变量、没有字面文字的词条不参与匹配
    out.push({ re: new RegExp(`^${src}$`), names, key, weight });
  }
  out.sort((a, b) => b.weight - a.weight);
  return (patterns = out);
}

/// 这些名字的变量只匹配数字（避免「{n} 页」这种短模板认错）
const NUMERIC = new Set(["n", "k", "done", "total", "max", "mb", "code", "a", "b"]);

const SEPARATORS: [string, string][] = [["\n", "\n"], ["；", "; "], [" · ", " · "], ["。", ". "]];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/// 翻译一条服务内部产生的中文消息（错误、提示）。en 以外原样返回；认不出的部分保持原文
export function trError(lang: Lang, msg: string, depth = 0): string {
  if (lang === "zh" || !msg || !/\p{Script=Han}/u.test(msg)) return msg;
  const exact = en[msg];
  if (exact !== undefined) return exact;
  const trimmed = msg.trim();
  if (trimmed !== msg) return msg.replace(trimmed, trError(lang, trimmed, depth));
  if (depth < 3) {
    for (const p of compiled()) {
      const m = p.re.exec(msg);
      if (!m) continue;
      const vars: Vars = {};
      p.names.forEach((n, i) => { vars[n] = trError(lang, m[i + 1], depth + 1); });
      return fill(en[p.key], vars);
    }
    // 几句用换行、分号、句号、「 · 」连在一起的：逐句翻译
    for (const [sep, join] of SEPARATORS) {
      if (!msg.includes(sep)) continue;
      const parts = msg.split(sep);
      if (sep === "。" && parts[parts.length - 1] === "") parts.pop();
      const out = parts.map((s) => trError(lang, s, depth + 1)).join(join);
      return sep === "。" ? out.trimEnd() + (msg.endsWith("。") && !/[.!?]$/.test(out.trimEnd()) ? "." : "") : out;
    }
  }
  return msg;
}

/// 出口翻译的字段：出错消息和服务写下的说明（不含笔记、对话等用户数据）
const MESSAGE_KEYS = new Set(["error", "notice", "lastError", "degraded", "reason", "pausedReason", "pause_reason", "reply_intent", "detail"]);
const MESSAGE_ARRAY_KEYS = new Set(["errors", "warnings", "blockedReasons"]);
const LOCALIZABLE_KEY_RE = new RegExp(`"(${[...MESSAGE_KEYS, ...MESSAGE_ARRAY_KEYS].join("|")})":`);

export function hasLocalizableMessageKey(jsonText: string): boolean {
  return LOCALIZABLE_KEY_RE.test(jsonText);
}

/// HTTP 返回的 JSON 里，出错消息字段（含日历、邮箱、会议、运行记录里保存的出错原因）翻译成用户的语言；其他字段不动
export function localizeJSON(lang: Lang, data: unknown, depth = 0): unknown {
  if (lang === "zh" || depth > 6 || !data || typeof data !== "object") return data;
  if (Array.isArray(data)) return data.map((x) => localizeJSON(lang, x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(data as Record<string, unknown>)) {
    out[k] = MESSAGE_KEYS.has(k) && typeof x === "string" ? trError(lang, x)
      : MESSAGE_ARRAY_KEYS.has(k) && Array.isArray(x) ? x.map((e) => typeof e === "string" ? trError(lang, e) : e)
      : localizeJSON(lang, x, depth + 1);
  }
  return out;
}
