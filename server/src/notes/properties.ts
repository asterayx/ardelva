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
const KEY = /^([^\s:#\-'"[{][^:]*?|"(?:\\.|[^"\\])*"|'(?:''|[^'])*'):(?:[ \t]+(.*?))?[ \t]*$/;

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

function hasUnquotedInlineComment(v: string, allowHashtags = false, allowLeadingHashtagOnly = false): boolean {
  let q: string | null = null;
  for (let i = 0; i < v.length; i++) {
    const ch = v[i];
    if (q) {
      if (ch === "\\" && q === '"') { i++; continue; }
      if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    if (ch === "#" && (i === 0 || v[i - 1] === " " || v[i - 1] === "\t")) {
      const hasTagBody = i + 1 < v.length && v[i + 1] !== " " && v[i + 1] !== "\t";
      if (allowHashtags && hasTagBody) continue;
      if (allowLeadingHashtagOnly && i === 0 && hasTagBody) continue;
      return true;
    }
  }
  return false;
}

function scalar(key: string, v: string): { type: PropType; value: PropValue } | null {
  const isTags = key.toLowerCase() === "tags";
  if (v === "" || v === "~" || v === "null") return { type: LIST_KEYS.has(key.toLowerCase()) ? "list" : "text", value: LIST_KEYS.has(key.toLowerCase()) ? [] : null };
  // 非括号形式的 tags 允许 Obsidian 风格 #标签，但「 # 注释」或行尾「 #」仍视为 YAML 注释保留为 raw
  if (hasUnquotedInlineComment(v, isTags && !v.startsWith("["))) return null;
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
    return { type: "list", value: quoted ? [u] : u.split(isTags ? /[,\s]+/ : /,/).map((x) => x.trim().replace(/^#/, "")).filter(Boolean) };
  }
  if (quoted) return { type: "text", value: u };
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
      const firstIndent = (/^([ \t]*)-/.exec(lines[i + 1])?.[1] ?? "");
      const isTags = key.toLowerCase() === "tags";
      let j = i + 1;
      while (j < lines.length && /^[ \t]*-([ \t]|$)/.test(lines[j])) {
        const ind = (/^([ \t]*)-/.exec(lines[j])?.[1] ?? "");
        if (ind !== firstIndent) return null; // 不同缩进的嵌套列表不扁平化
        const item = lines[j].replace(/^[ \t]*-[ \t]*/, "").trim();
        if (item.startsWith("[") || item.startsWith("{") || /^[^"'][^:]*:\s/.test(item) || hasUnquotedInlineComment(item, false, isTags)) return null;
        if (item) items.push(unquote(item).replace(isTags ? /^#/ : /^$/, ""));
        j++;
      }
      if (j < lines.length && /^[ \t]+\S/.test(lines[j])) return null;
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
const yamlKey = (k: string) =>
  (k !== "" && k === k.trim() && !/^[-?:,[\]{}#&*!|>'"%@`]/.test(k) && !/[\r\n\t:#'"[\]{},&*?|>!%@`]/.test(k) ? k : JSON.stringify(k));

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

function detectEol(md: string): string {
  const nl = md.indexOf("\n");
  return nl > 0 && md[nl - 1] === "\r" ? "\r\n" : "\n";
}

function withEol(text: string, eol: string): string {
  return eol === "\n" ? text.replace(/\r\n/g, "\n") : text.replace(/\r?\n/g, eol);
}

/// 用 props 替换笔记的 frontmatter；props 为空时去掉 frontmatter
export function setFrontmatter(md: string, props: Prop[]): string {
  const eol = detectEol(md);
  const cur = splitFrontmatterBlock(md);
  const body = cur ? md.slice(cur.end) : md;
  if (!props.length) return body.replace(/^\r?\n/, "");
  const fm = withEol(`---\n${serializeProperties(props)}\n---\n`, eol);
  return fm + (cur ? body : body ? eol + body : "");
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

/// 容错 Frontmatter 条目：标准字段进入可视化面板，注释 / 多行标量（| >） / 嵌套对象 / 重复键按原位置无损保留
export type FrontmatterEntry =
  | { kind: "prop"; prop: Prop }
  | { kind: "raw"; raw: string; key?: string; comment?: boolean };

export function parseFrontmatterEntries(fm: string): FrontmatterEntry[] {
  const lines = fm.split(/\r?\n/);
  const out: FrontmatterEntry[] = [];
  const keyCounts = new Map<string, number>();
  const bump = (k: string) => { if (k) keyCounts.set(k, (keyCounts.get(k) ?? 0) + 1); };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) {
      out.push({ kind: "raw", raw: line, comment: true });
      continue;
    }
    if (/^\s*#/.test(line)) {
      out.push({ kind: "raw", raw: line, comment: true });
      continue;
    }
    const m = KEY.exec(line);
    if (!m) {
      out.push({ kind: "raw", raw: line });
      continue;
    }
    const key = unquote(m[1]).trim();
    const v = (m[2] ?? "").trim();

    // 块状列表或嵌套/多行块：先确定该 key 的完整行范围
    const isMultilineHeader = v === "" || /^[|>][+-]?\d*$/.test(v);
    let end = i + 1;
    if (v === "" && end < lines.length && /^[ \t]*-([ \t]|$)/.test(lines[end])) {
      // 块状列表：仅当所有项同缩进、无嵌套映射/数组且无行尾注释时提升为可编辑字段
      const items: string[] = [];
      const firstIndent = (/^([ \t]*)-/.exec(lines[end])?.[1] ?? "");
      const isTags = key.toLowerCase() === "tags";
      let complex = false;
      while (end < lines.length && (/^[ \t]*-([ \t]|$)/.test(lines[end]) || /^[ \t]+\S/.test(lines[end]))) {
        if (!/^[ \t]*-([ \t]|$)/.test(lines[end])) { complex = true; end++; continue; }
        const ind = (/^([ \t]*)-/.exec(lines[end])?.[1] ?? "");
        if (ind !== firstIndent) { complex = true; end++; continue; }
        const item = lines[end].replace(/^[ \t]*-[ \t]*/, "").trim();
        if (item.startsWith("[") || item.startsWith("{") || /^[^"'][^:]*:\s/.test(item) || hasUnquotedInlineComment(item, false, isTags)) complex = true;
        else if (item) items.push(unquote(item).replace(isTags ? /^#/ : /^$/, ""));
        end++;
      }
      const raw = lines.slice(i, end).join("\n");
      bump(key);
      if (!complex && key) {
        out.push({ kind: "prop", prop: { key, type: "list", value: items, raw } });
      } else {
        out.push({ kind: "raw", key: key || undefined, raw });
      }
      i = end - 1;
      continue;
    }
    if (end < lines.length && /^[ \t]+\S/.test(lines[end])) {
      // 嵌套对象或多行标量（| / > / 折行字符串）
      while (end < lines.length && (/^[ \t]+\S/.test(lines[end]) || (isMultilineHeader && lines[end].trim() === "" && end + 1 < lines.length && /^[ \t]+\S/.test(lines[end + 1])))) {
        end++;
      }
      bump(key);
      out.push({ kind: "raw", key: key || undefined, raw: lines.slice(i, end).join("\n") });
      i = end - 1;
      continue;
    }
    bump(key);
    const s = key ? scalar(key, v) : null;
    if (!s) {
      out.push({ kind: "raw", key: key || undefined, raw: line });
      continue;
    }
    out.push({ kind: "prop", prop: { key, ...s, raw: line } });
  }

  // 重复键的全部出现均降级保留为 raw，避免只把后项留 raw 而误改前项
  return out.map((entry) => {
    if (entry.kind === "prop" && (keyCounts.get(entry.prop.key) ?? 0) > 1) {
      return { kind: "raw", key: entry.prop.key, raw: entry.prop.raw ?? serializeProp(entry.prop) };
    }
    return entry;
  });
}

export function serializeFrontmatterEntries(entries: FrontmatterEntry[]): string {
  return entries.map((e) => (e.kind === "prop" ? serializeProp(e.prop) : e.raw)).join("\n");
}

export function setFrontmatterEntries(md: string, entries: FrontmatterEntry[]): string {
  const eol = detectEol(md);
  const cur = splitFrontmatterBlock(md);
  const body = cur ? md.slice(cur.end) : md;
  const meaningful = entries.some((e) => e.kind === "prop" || e.raw.trim() !== "");
  if (!meaningful) return body.replace(/^\r?\n/, "");
  const fm = withEol(`---\n${serializeFrontmatterEntries(entries)}\n---\n`, eol);
  return fm + (cur ? body : body ? eol + body : "");
}
