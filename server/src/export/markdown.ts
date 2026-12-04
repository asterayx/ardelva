/// 一个够用的 Markdown 解析器：把模型输出的 Markdown 拆成块，供 Word / PPT / HTML 导出使用。
/// 与 iOS 端 Markdown.swift 逐行对应。

export interface MDRun {
  text: string;
  bold: boolean;
  italic: boolean;
  code: boolean;
  link?: string;
}

export type MDBlock =
  | { kind: "heading"; level: number; runs: MDRun[] }
  | { kind: "paragraph"; runs: MDRun[] }
  /// listID 区分不同的列表，编号列表各自从 1 开始
  | { kind: "listItem"; ordered: boolean; level: number; runs: MDRun[]; listID: number }
  | { kind: "quote"; runs: MDRun[] }
  | { kind: "code"; text: string }
  | { kind: "table"; rows: string[][] }
  | { kind: "rule" };

const run = (text: string, bold = false, italic = false, code = false, link?: string): MDRun =>
  link === undefined ? { text, bold, italic, code } : { text, bold, italic, code, link };

/// 等同 Swift 的 trimmingCharacters(in: .whitespaces)：只去空格、制表符等水平空白，不去换行
const WS = "[\\t \\u00A0\\u1680\\u2000-\\u200A\\u202F\\u205F\\u3000]";
const trimRe = new RegExp(`^${WS}+|${WS}+$`, "g");
export const trimWS = (s: string): string => s.replace(trimRe, "");

export function parse(text: string): MDBlock[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: MDBlock[] = [];
  let para: string[] = [];
  let listID = 0;
  let lastWasList = false;
  let i = 0;

  const flush = () => {
    if (para.length > 0) {
      blocks.push({ kind: "paragraph", runs: runs(para.join("\n")) });
      para = [];
    }
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = trimWS(line);

    // 代码块
    if (trimmed.startsWith("```")) {
      flush();
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !trimWS(lines[i]).startsWith("```")) {
        code.push(lines[i]);
        i += 1;
      }
      i += 1;
      blocks.push({ kind: "code", text: code.join("\n") });
      lastWasList = false;
      continue;
    }
    if (trimmed === "") {
      flush();
      i += 1;
      continue;
    }
    // 标题
    const hm = /^#{1,6}\s+/.exec(trimmed);
    if (hm) {
      flush();
      const level = hm[0].split("").filter((c) => c === "#").length;
      const t = trimmed.slice(hm[0].length).replace(/\s+#+$/, "");
      blocks.push({ kind: "heading", level, runs: runs(t) });
      lastWasList = false;
      i += 1;
      continue;
    }
    // 分隔线
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flush();
      blocks.push({ kind: "rule" });
      lastWasList = false;
      i += 1;
      continue;
    }
    // 表格：本行有 |，下一行是 |---|---|
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      flush();
      const rows = [cells(trimmed)];
      i += 2;
      while (i < lines.length) {
        const t = trimWS(lines[i]);
        if (!(t.includes("|") && t !== "")) break;
        rows.push(cells(t));
        i += 1;
      }
      blocks.push({ kind: "table", rows });
      lastWasList = false;
      continue;
    }
    // 列表
    const lm = /^(\s*)([-*+]|\d{1,3}[.)])\s+/.exec(line);
    if (lm) {
      flush();
      const prefix = lm[0];
      let indent = 0;
      for (const ch of prefix) {
        if (ch === " ") indent += 1;
        else if (ch === "\t") indent += 4;
        else break;
      }
      const marker = trimWS(prefix);
      const ordered = /^\d/.test(marker);
      if (!lastWasList) listID += 1;
      blocks.push({
        kind: "listItem",
        ordered,
        level: Math.min(Math.floor(indent / 2), 3),
        runs: runs(line.slice(prefix.length)),
        listID,
      });
      lastWasList = true;
      i += 1;
      continue;
    }
    // 引用
    if (trimmed.startsWith(">")) {
      flush();
      const q: string[] = [];
      while (i < lines.length) {
        const t = trimWS(lines[i]);
        if (!t.startsWith(">")) break;
        q.push(trimWS(t.slice(1)));
        i += 1;
      }
      blocks.push({ kind: "quote", runs: runs(q.join("\n")) });
      lastWasList = false;
      continue;
    }
    para.push(trimmed);
    lastWasList = false;
    i += 1;
  }
  flush();
  return blocks;
}

export function isTableSeparator(line: string): boolean {
  const t = trimWS(line);
  return t.includes("-") && /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/.test(t);
}

export function cells(line: string): string[] {
  let t = trimWS(line);
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1);
  // 支持单元格里的 \| 转义
  const placeholder = "";
  return t
    .split("\\|").join(placeholder)
    .split("|")
    .map((c) => trimWS(c.split(placeholder).join("|")));
}

/// 行内格式：**粗体**、*斜体*、`代码`、[链接](url)
export function runs(s: string): MDRun[] {
  const out: MDRun[] = [];
  let buf = "";
  let bold = false;
  let italic = false;
  const chars = Array.from(s);
  let i = 0;

  const flush = () => {
    if (buf !== "") out.push(run(buf, bold, italic));
    buf = "";
  };
  const indexOf = (c: string, from: number) => {
    for (let k = from; k < chars.length; k++) if (chars[k] === c) return k;
    return -1;
  };

  while (i < chars.length) {
    const c = chars[i];
    if (c === "\\" && i + 1 < chars.length && "*_`[]()#|\\".includes(chars[i + 1])) {
      buf += chars[i + 1];
      i += 2;
      continue;
    }
    if (c === "`") {
      const end = indexOf("`", i + 1);
      if (end >= 0) {
        flush();
        out.push(run(chars.slice(i + 1, end).join(""), bold, italic, true));
        i = end + 1;
        continue;
      }
    }
    if (c === "*" && i + 1 < chars.length && chars[i + 1] === "*") {
      flush();
      bold = !bold;
      i += 2;
      continue;
    }
    if (c === "*") {
      flush();
      italic = !italic;
      i += 1;
      continue;
    }
    if (c === "[") {
      const close = indexOf("]", i + 1);
      if (close >= 0 && close + 1 < chars.length && chars[close + 1] === "(") {
        const paren = indexOf(")", close + 2);
        if (paren >= 0) {
          flush();
          out.push(run(chars.slice(i + 1, close).join(""), bold, italic, false, chars.slice(close + 2, paren).join("")));
          i = paren + 1;
          continue;
        }
      }
    }
    buf += c;
    i += 1;
  }
  flush();
  return out;
}

export const plain = (rs: MDRun[]): string => rs.map((r) => r.text).join("");

export function xmlEscape(s: string): string {
  let out = "";
  for (const ch of s) {
    switch (ch) {
      case "&": out += "&amp;"; break;
      case "<": out += "&lt;"; break;
      case ">": out += "&gt;"; break;
      case "\"": out += "&quot;"; break;
      case "\t": case "\n": case "\r": out += ch; break;
      default: {
        const u = ch.codePointAt(0)!;
        // XML 1.0 不允许的控制字符直接去掉（JS 字符串里可能有落单的代理项，也去掉）
        if (u < 0x20 || u === 0xfffe || u === 0xffff || (u >= 0xd800 && u <= 0xdfff)) continue;
        out += ch;
      }
    }
  }
  return out;
}
