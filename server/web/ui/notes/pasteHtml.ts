// 粘贴网页内容（例如在对话里选中回答复制，或从别的网页复制）时把 HTML 转成 Markdown：
// 列表、标题、粗体、斜体、链接、行内代码、代码块、引用、表格保留下来，不再只剩纯文字（手机上选中复制最常见）。
// 只在 HTML 里真有这些结构时才转，否则照常按纯文字粘贴。

const BLOCK = new Set(["P", "DIV", "SECTION", "ARTICLE", "HEADER", "FOOTER", "MAIN", "ASIDE", "FIGURE", "FIGCAPTION", "DETAILS", "SUMMARY"]);
const STRUCTURE = "ul,ol,li,h1,h2,h3,h4,h5,h6,strong,b,em,i,mark,del,s,code,pre,blockquote,table,a[href],hr,img[src]";
const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;

/// 剪贴板里的 HTML 转成 Markdown；没有值得保留的结构时返回 null（按纯文字粘贴）
export function htmlToMarkdown(html: string): string | null {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const body = doc.body;
  if (!body || !body.querySelector(STRUCTURE)) return null;
  // 去掉脚本/样式及常见平台（GitHub / 飞书 / 微信 / Highlight.js）的代码行号列和无用控件
  body.querySelectorAll(
    "script,style,meta,link,button,svg,noscript,template,.hljs-ln-numbers,td.blob-num,td.gutter,.line-numbers-rows,[data-line-number-gutter]",
  ).forEach((n) => n.remove());
  // 去掉飞书/Notion 等通过 user-select: none 混入的纯行号节点
  body.querySelectorAll("pre [style], code [style]").forEach((el) => {
    const style = el.getAttribute("style") ?? "";
    if (/user-select\s*:\s*none/i.test(style) && /^\s*\d+\s*$/.test(el.textContent ?? "")) el.remove();
  });
  const md = blocks(body, "").replace(ZERO_WIDTH, "").replace(/\n{3,}/g, "\n\n").trim();
  return md || null;
}

/// 块级内容：块之间空一行
function blocks(el: Element, indent: string): string {
  const out: string[] = [];
  let inline = "";
  const flush = () => {
    const t = inline.replace(/[ \t]+\n/g, "\n").trim();
    if (t) out.push(t.split("\n").map((l) => indent + l.trim()).join("\n"));
    inline = "";
  };
  for (const n of Array.from(el.childNodes)) {
    if (n.nodeType === Node.TEXT_NODE) { inline += squash(n.textContent ?? ""); continue; }
    if (!(n instanceof Element)) continue;
    const tag = n.tagName;
    if (/^H[1-6]$/.test(tag)) { flush(); out.push(indent + "#".repeat(Number(tag[1])) + " " + inlines(n).trim()); }
    else if (tag === "UL" || tag === "OL") { flush(); out.push(list(n, indent)); }
    else if (tag === "PRE") { flush(); out.push(code(n, indent)); }
    else if (tag === "BLOCKQUOTE") { flush(); out.push(blocks(n, "").split("\n").map((l) => indent + (l ? "> " + l : ">")).join("\n")); }
    else if (tag === "TABLE") { flush(); out.push(table(n, indent)); }
    else if (tag === "HR") { flush(); out.push(indent + "---"); }
    else if (tag === "BR") inline += "\n";
    else if (BLOCK.has(tag)) { flush(); const b = blocks(n, indent); if (b) out.push(b); }
    else inline += inlineNode(n);
  }
  flush();
  return out.join("\n\n");
}

/// 列表：每项一行，嵌套列表缩进两个空格；支持多段 <li> 保留续行缩进
function list(el: Element, indent: string): string {
  const ordered = el.tagName === "OL";
  let k = Number(el.getAttribute("start")) || 1;
  const lines: string[] = [];
  for (const li of Array.from(el.children)) {
    if (li.tagName !== "LI") continue;
    const box = li.querySelector(":scope > input[type=checkbox]") as HTMLInputElement | null;
    const marker = (ordered ? `${k++}.` : "-") + (box ? (box.checked ? " [x]" : " [ ]") : "");
    const nested: Element[] = [];
    const head = document.createElement("div");
    for (const c of Array.from(li.childNodes)) {
      if (c instanceof Element && (c.tagName === "UL" || c.tagName === "OL")) nested.push(c);
      else if (!(c instanceof HTMLInputElement && c.type === "checkbox")) head.appendChild(c.cloneNode(true));
    }
    const body = blocks(head, "").trim();
    const paras = body ? body.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean) : [""];
    const contIndent = indent + " ".repeat(marker.length + 1);
    const firstLines = (paras[0] ?? "").split("\n");
    lines.push(`${indent}${marker} ${firstLines[0] ?? ""}`.trimEnd());
    for (const fl of firstLines.slice(1)) lines.push(`${contIndent}${fl}`);
    for (const para of paras.slice(1)) {
      lines.push("");
      for (const pl of para.split("\n")) lines.push(`${contIndent}${pl}`);
    }
    for (const sub of nested) lines.push(list(sub, indent + "  "));
  }
  return lines.join("\n");
}

function code(pre: Element, indent: string): string {
  const c = pre.querySelector("code");
  const lang = /(?:language|lang)-([\w+#-]+)/i.exec(c?.className || pre.className || "")?.[1] ?? "";
  // 兼容 GitHub/飞书表格型代码块（每行一个 td.blob-code 或 .hljs-ln-code）
  const codeCells = pre.querySelectorAll("td.blob-code, td.hljs-ln-code, .code-line");
  let raw = "";
  if (codeCells.length > 0) {
    raw = Array.from(codeCells).map((cell) => cell.textContent?.replace(/\r?\n$/, "") ?? "").join("\n");
  } else {
    raw = (c ?? pre).textContent ?? "";
  }
  const text = raw.replace(ZERO_WIDTH, "").replace(/\r\n/g, "\n").replace(/\n$/, "");
  const fence = text.includes("```") ? "~~~" : "```";
  return [indent + fence + lang, ...text.split("\n").map((l) => indent + l), indent + fence].join("\n");
}

function table(t: Element, indent: string): string {
  const rows = Array.from(t.querySelectorAll("tr")).map((tr) =>
    Array.from(tr.children).map((c) => inlines(c).replace(/\|/g, "\\|").replace(/\n+/g, "<br>").replace(/[ \t]+/g, " ").trim()));
  if (!rows.length) return "";
  const w = Math.max(...rows.map((r) => r.length));
  const line = (r: string[]) => indent + "| " + Array.from({ length: w }, (_, i) => r[i] ?? "").join(" | ") + " |";
  return [line(rows[0]), indent + "|" + " --- |".repeat(w), ...rows.slice(1).map(line)].join("\n");
}

/// 一个元素的全部子节点按行内内容拼起来
function inlines(el: Node): string {
  return Array.from(el.childNodes).map(inlineNode).join("");
}

/// 行内内容：粗体、斜体、高亮、行内代码、链接、删除线、远程图片
function inlineNode(n: Node): string {
  if (n.nodeType === Node.TEXT_NODE) return squash(n.textContent ?? "");
  if (!(n instanceof Element)) return "";
  switch (n.tagName) {
    case "STRONG": case "B": return wrap(inlines(n), "**");
    case "EM": case "I": return wrap(inlines(n), "*");
    case "DEL": case "S": return wrap(inlines(n), "~~");
    case "MARK": return wrap(inlines(n), "==");
    case "CODE": { const t = (n.textContent ?? "").replace(ZERO_WIDTH, ""); return t.includes("`") ? "`` " + t + " ``" : "`" + t + "`"; }
    case "A": {
      const href = n.getAttribute("href") ?? "";
      const text = inlines(n).trim();
      return /^(https?:|mailto:)/i.test(href) && text ? (text === href ? href : `[${text}](${href})`) : text;
    }
    case "BR": return "\n";
    case "IMG": {
      const alt = (n.getAttribute("alt") ?? "").replace(/[\[\]]/g, "").trim();
      const src = (n.getAttribute("src") ?? "").trim();
      if (/^https?:\/\//i.test(src)) return `![${alt}](${src})`;
      return alt;
    }
    default: return BLOCK.has(n.tagName) || /^(UL|OL|PRE|TABLE|BLOCKQUOTE|H[1-6])$/.test(n.tagName) ? "\n" + blocks(n, "") + "\n" : inlines(n);
  }
}

/// 标记包在文字外面，首尾空白放到标记外（「** 文字**」不算粗体）
function wrap(t: string, mark: string): string {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(t)!;
  return m[2] ? `${m[1]}${mark}${m[2]}${mark}${m[3]}` : t;
}

/// HTML 里的连续空白算一个空格
function squash(t: string): string {
  return t.replace(ZERO_WIDTH, "").replace(/[ \t\r\n]+/g, " ");
}
