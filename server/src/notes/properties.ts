// 属性（笔记开头的 YAML frontmatter）：解析成「键 + 类型 + 值」给属性面板编辑，改完再写回。
// 只支持一层的「键: 值」「键: [a, b]」「键:\n  - a」；有嵌套、多行文本、注释等就返回 null（界面上退回直接改 YAML 原文）。
// 没改过的属性按原来的写法写回，不会因为打开面板就改动文件。
// 网页和服务器共用，iOS 的 NoteProperties.swift 按同样的规则实现，用例见 test/fixtures/note-properties.json。

export type PropType = "text" | "list" | "number" | "checkbox" | "date" | "datetime";
export type PropValue = string | string[] | number | boolean | null;

export interface Prop {
  key: string;
  type: PropType;
  value: PropValue;
  /// 原文（没改过时按原样写回）
  raw?: string;
}

/// 开头的 frontmatter：fm 是两条 --- 之间的原文，end 是第二条 --- 那一行（含换行）之后的位置
export function splitFrontmatterBlock(md: string): { fm: string; end: number } | null {
  const m = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(md);
  if (!m) return null;
  return { fm: m[1] ?? "", end: m[0].length };
}

/// 默认当列表的键（单个值也算一项）
const LIST_KEYS = new Set(["tags", "aliases", "alias", "cssclasses"]);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?$/;
const NUMBER = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;
const KEY = /^([^\s:#\-'"[{][^:]*?|"[^"]*"|'[^']*'):(?:[ \t]+(.*?))?[ \t]*$/;

function unquote(s: string): string {
  const t = s.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try { return JSON.parse(t) as string; } catch { return t.slice(1, -1); }
  }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
  return t;
}

/// 「[a, "b, c", d]」→ 各项
function splitInlineList(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q: string | null = null;
  for (const ch of s) {
    if (q) { cur += ch; if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === ",") { out.push(cur); cur = ""; continue; }
    cur += ch;
  }
  out.push(cur);
  return out.map(unquote).map((x) => x.trim()).filter((x) => x !== "");
}

function scalar(key: string, v: string): { type: PropType; value: PropValue } | null {
  if (v === "" || v === "~" || v === "null") return { type: LIST_KEYS.has(key.toLowerCase()) ? "list" : "text", value: LIST_KEYS.has(key.toLowerCase()) ? [] : null };
  if (v.startsWith("[")) {
    if (!v.endsWith("]")) return null;
    return { type: "list", value: splitInlineList(v.slice(1, -1)) };
  }
  if (/^\{\{[^{}]+\}\}$/.test(v)) return { type: "text", value: v };
  if (v.startsWith("{") || v.startsWith("|") || v.startsWith(">") || v.startsWith("&") || v.startsWith("*") || v.startsWith("!")) return null;
  const quoted = v.startsWith('"') || v.startsWith("'");
  if (quoted && !(v.length >= 2 && v.endsWith(v[0]))) return null;
  const u = unquote(v);
  if (LIST_KEYS.has(key.toLowerCase())) {
    return { type: "list", value: quoted ? [u] : u.split(key.toLowerCase() === "tags" ? /[,\s]+/ : /,/).map((x) => x.trim().replace(/^#/, "")).filter(Boolean) };
  }
  if (quoted) return { type: "text", value: u };
  if (/^\s*#/.test(v) || / #/.test(v)) return null; // 行尾注释
  if (v === "true" || v === "false") return { type: "checkbox", value: v === "true" };
  if (NUMBER.test(v)) return { type: "number", value: Number(v) };
  if (DATE.test(v)) return { type: "date", value: v };
  if (DATETIME.test(v)) return { type: "datetime", value: v.replace(" ", "T") };
  return { type: "text", value: v };
}

/// 解析 frontmatter 原文（不含 --- 行）。不支持的写法返回 null
export function parseProperties(fm: string): Prop[] | null {
  const lines = fm.split(/\r?\n/);
  const out: Prop[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const m = KEY.exec(line);
    if (!m) return null;
    const key = unquote(m[1]).trim();
    const v = (m[2] ?? "").trim();
    if (!key || out.some((p) => p.key === key)) return null;
    // 下面跟着「  - 项」的块状列表
    if (v === "" && i + 1 < lines.length && /^[ \t]*-([ \t]|$)/.test(lines[i + 1])) {
      const items: string[] = [];
      let j = i + 1;
      while (j < lines.length && /^[ \t]*-([ \t]|$)/.test(lines[j])) {
        const item = lines[j].replace(/^[ \t]*-[ \t]*/, "").trim();
        if (item.startsWith("[") || item.startsWith("{") || /^[^"'][^:]*:\s/.test(item)) return null;
        if (item) items.push(unquote(item).replace(key.toLowerCase() === "tags" ? /^#/ : /^$/, ""));
        j++;
      }
      out.push({ key, type: "list", value: items, raw: lines.slice(i, j).join("\n") });
      i = j - 1;
      continue;
    }
    if (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1])) return null; // 嵌套或多行
    const s = scalar(key, v);
    if (!s) return null;
    out.push({ key, ...s, raw: line });
  }
  return out;
}

/// 值写成 YAML 时要不要加引号
function needsQuote(s: string): boolean {
  if (s === "") return true;
  if (s !== s.trim()) return true;
  if (/^[-?:,[\]{}#&*!|>'"%@`]/.test(s)) return true;
  if (/: |\s#/.test(s) || s.endsWith(":")) return true;
  if (/^(true|false|null|~|yes|no|on|off)$/i.test(s)) return true;
  if (NUMBER.test(s) || DATE.test(s) || DATETIME.test(s)) return true;
  return false;
}

const yamlString = (s: string) => (needsQuote(s) ? JSON.stringify(s) : s);
const yamlKey = (k: string) => (/^[^\s:#\-'"[{][^:]*$/.test(k) && k === k.trim() ? k : JSON.stringify(k));

/// 一个属性写成 YAML 行
export function serializeProp(p: Prop): string {
  if (p.raw !== undefined) return p.raw;
  const k = yamlKey(p.key);
  const v = p.value;
  switch (p.type) {
    case "list": {
      const items = Array.isArray(v) ? v.filter((x) => x.trim() !== "") : [];
      if (!items.length) return `${k}: []`;
      return `${k}:\n` + items.map((x) => `  - ${yamlString(x)}`).join("\n");
    }
    case "checkbox": return `${k}: ${v === true ? "true" : "false"}`;
    case "number": return typeof v === "number" && Number.isFinite(v) ? `${k}: ${v}` : `${k}:`;
    case "date":
    case "datetime": return typeof v === "string" && v ? `${k}: ${v}` : `${k}:`;
    default: return typeof v === "string" && v !== "" ? `${k}: ${yamlString(v)}` : `${k}:`;
  }
}

export function serializeProperties(props: Prop[]): string {
  return props.map(serializeProp).join("\n");
}

/// 用 props 替换笔记的 frontmatter；props 为空时去掉 frontmatter
export function setFrontmatter(md: string, props: Prop[]): string {
  const cur = splitFrontmatterBlock(md);
  const body = cur ? md.slice(cur.end) : md;
  if (!props.length) return body.replace(/^\n/, "");
  const fm = `---\n${serializeProperties(props)}\n---\n`;
  return fm + (cur ? body : body ? "\n" + body : "");
}

/// 把值换成另一种类型（界面上改类型时用），尽量保留内容
export function convertValue(v: PropValue, to: PropType): PropValue {
  const asText = Array.isArray(v) ? v.join(", ") : v === null ? "" : String(v);
  switch (to) {
    case "list": return Array.isArray(v) ? v : asText ? asText.split(/,\s*/).filter(Boolean) : [];
    case "checkbox": return v === true || asText === "true";
    case "number": { const n = Number(asText); return asText && Number.isFinite(n) ? n : null; }
    case "date": return DATE.test(asText) ? asText : DATETIME.test(asText) ? asText.slice(0, 10) : null;
    case "datetime": return DATETIME.test(asText) ? asText.replace(" ", "T") : DATE.test(asText) ? `${asText}T00:00` : null;
    default: return asText || null;
  }
}
