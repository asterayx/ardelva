// 网页 HTML → Markdown（fetch_webpage 的本机提取、「网页翻译」读网页用）。
// 以前本机提取只去标签（htmlToText），标题层级、代码块、列表、表格、图片都没了，助理翻译、总结出来的东西也就没有排版和插图。
// 这里不用 DOM（Workers、Node 测试都没有），按标签顺序扫一遍：标题、段落、列表、引用、代码块、表格、链接、图片、公式（<math alttext>）
// 转成 Markdown，其余标签只留文字。图片和链接的地址按页面地址补成完整网址。不追求还原版式，只保留结构。

const ENTITIES: Record<string, string> = {
  nbsp: " ", lt: "<", gt: ">", quot: "\"", apos: "'", amp: "&", mdash: "—", ndash: "–", hellip: "…", copy: "©", reg: "®", trade: "™",
  laquo: "«", raquo: "»", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", times: "×", middot: "·", bull: "•", deg: "°", minus: "−",
  le: "≤", ge: "≥", ne: "≠", rarr: "→", larr: "←", emsp: " ", ensp: " ", thinsp: " ", zwj: "", zwnj: "", shy: "",
};

export function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z][a-z0-9]{1,10});/gi, (all, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all; } catch { return all; }
    }
    return ENTITIES[e] ?? ENTITIES[e.toLowerCase()] ?? all;
  });
}

/// 整段跳过的标签（不是正文）
const SKIP = new Set(["script", "style", "noscript", "template", "svg", "nav", "form", "button", "select", "iframe", "head", "object", "canvas", "dialog"]);
const BLOCK = new Set(["p", "div", "section", "article", "main", "header", "footer", "aside", "figure", "figcaption", "ul", "ol", "dl", "dt", "dd",
  "details", "summary", "address", "caption", "thead", "tbody", "tfoot", "center", "fieldset"]);
/// 没有结束标签的空元素：不能当容器整段跳过，否则后面整页都被跳过
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const WRAP: Record<string, string> = { strong: "**", b: "**", em: "*", i: "*", del: "~~", s: "~~" };

const TAG = /<(\/?)([a-zA-Z][\w:-]*)/y;

function attr(attrs: string, name: string): string | undefined {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(attrs);
  return m ? decodeEntities(m[1] ?? m[2] ?? m[3] ?? "") : undefined;
}

function absolute(href: string | undefined, base?: URL): string | null {
  const h = (href ?? "").trim();
  if (!h || h.startsWith("#") || /^(javascript|data|vbscript|blob|about):/i.test(h)) return null;
  try {
    const u = base ? new URL(h, base) : new URL(h);
    if (!/^(https?|mailto):$/.test(u.protocol)) return null;
    // Markdown 链接地址里的空格和括号会把链接截断
    return u.href.replace(/[\s()<>]/g, (c) => encodeURIComponent(c).replace(/\(/g, "%28").replace(/\)/g, "%29"));
  } catch { return null; }
}

interface Cell { text: string; raw: string; head: boolean; span: number; blocky: boolean }
interface Table { rows: Cell[][]; row: Cell[] | null; cellAt: number; cellHead: boolean; cellSpan: number; layout: boolean }

/// 页面里 <base href> 指定的基准地址（arXiv 的论文页用它定位插图），没有就是页面自己的地址
export function baseURL(html: string, page: URL): URL {
  const m = /<base\s[^>]*>/i.exec(html.slice(0, 20000));
  const href = m && attr(m[0].slice(5, -1), "href");
  try { return href ? new URL(href, page) : page; } catch { return page; }
}

/**
 * HTML → Markdown。base：页面地址（相对的图片、链接地址按它补全）。
 */
export function htmlToMarkdown(html: string, base?: URL): string {
  // 占位符用的控制字符：页面里自带的去掉，免得被当成代码块、图片换掉
  html = html.replace(/[\u0000\u0001]/g, "");
  const out: string[] = [];
  const codes: string[] = [];
  /// 图片先放占位符，最后再换回来：图片外面包着链接时，转义链接文字里的「]」不会把图片语法弄坏
  const images: string[] = [];
  /// 行内标签（加粗、链接、行内代码）开始的位置
  const inline: { tag: string; at: number; href?: string | null }[] = [];
  const lists: { ordered: boolean; n: number }[] = [];
  const quotes: number[] = [];
  const tables: Table[] = [];
  let pre: { at: number; lang: string; divs?: boolean[]; lines: number } | null = null;
  /// 嵌套太深的引用、表格、行内标签不再一层层处理（特意构造的页面会把时间和输出拖成平方级），只留文字
  const DEEP = 8;
  let deepQuotes = 0, deepTables = 0;
  /// 刚写完列表项的记号：紧跟着的 <p> 不另起一段
  let fresh = -1;

  const tail = (n: number) => {
    let s = "";
    for (let i = out.length - 1; i >= 0 && s.length < n; i--) s = out[i] + s;
    return s.slice(-n);
  };
  const trimEnd = () => {
    while (out.length) {
      const t = out[out.length - 1].replace(/[ \t]+$/, "");
      if (t) { out[out.length - 1] = t; return; }
      out.pop();
    }
  };
  const line = () => {
    if (out.length === fresh) return;
    trimEnd();
    if (out.length && !tail(1).endsWith("\n")) out.push("\n");
  };
  const block = () => {
    if (out.length === fresh) return;
    trimEnd();
    if (!out.length) return;
    const t = tail(2);
    out.push(t === "\n\n" ? "" : t.endsWith("\n") ? "\n" : "\n\n");
    if (!out[out.length - 1]) out.pop();
  };
  const text = (raw: string) => {
    let s = decodeEntities(raw).replace(/\s+/g, " ");
    if (!out.length || /[\n ]$/.test(tail(1))) s = s.replace(/^ /, "");
    if (s) out.push(s);
  };
  const take = (at: number) => out.splice(Math.min(at, out.length)).join("");
  const classHas = (attrs: string, name: string) => new RegExp(`(?:^|\\s)${name}(?:\\s|$)`).test(attr(attrs, "class") ?? "");
  const langOf = (attrs: string) => /(?:^|\s)(?:language|lang|highlight-source|brush:)[-\s]?([\w+#.-]+)/i.exec(attr(attrs, "class") ?? "")?.[1]?.toLowerCase() ?? attr(attrs, "data-lang")?.toLowerCase() ?? "";

  const closeInline = (tag: string) => {
    let i = inline.length - 1;
    while (i >= 0 && inline[i].tag !== tag) i--;
    if (i < 0) return;
    const { at, href } = inline[i];
    inline.length = i;
    const inner = take(at);
    const lead = /^\s/.test(inner) && out.length && !/\s$/.test(tail(1)) ? " " : "", trail = /\s$/.test(inner) ? " " : "";
    const body = inner.trim();
    if (!body) { if (lead || trail) out.push(" "); return; }
    if (tag === "a") {
      const flat = body.replace(/\s*\n\s*/g, " ");
      // 链接里的字就是地址本身：直接写地址（自动链接）
      out.push(lead + (!href ? body : flat === href || flat + "/" === href ? `<${href}>` : `[${flat.replace(/\\?\]/g, "\\]")}](${href})`) + trail);
    } else if (tag === "code") {
      const fence = body.includes("`") ? "``" : "`";
      out.push(lead + fence + (body.includes("`") ? " " + body + " " : body) + fence + trail);
    } else {
      const mark = WRAP[tag];
      out.push(lead + (body.includes("\n\n") || body.startsWith(mark) ? body : mark + body + mark) + trail);
    }
  };

  const closeCell = (t: Table) => {
    if (t.cellAt < 0 || !t.row) return;
    const raw = take(t.cellAt).trim();
    t.row.push({ raw, text: raw.replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|"), head: t.cellHead, span: t.cellSpan, blocky: /\n\n|\u0000/.test(raw) || raw.length > 600 });
    t.cellAt = -1;
  };
  const closeRow = (t: Table) => {
    closeCell(t);
    if (t.row?.length) t.rows.push(t.row);
    t.row = null;
  };
  const closeTable = () => {
    const t = tables.pop();
    if (!t) return;
    closeRow(t);
    const rows = t.rows.map((r) => r.flatMap((c) => [c, ...Array.from({ length: Math.min(c.span, 20) - 1 }, () => ({ ...c, text: "", raw: "" }))]));
    const cols = Math.max(0, ...rows.map((r) => r.length));
    block();
    if (!rows.length) return;
    // 用表格排版的页面、公式编号表：不画成表格，各格依次写成段落
    if (t.layout || cols < 2 || rows.some((r) => r.some((c) => c.blocky))) {
      out.push(rows.flatMap((r) => r.map((c) => c.raw).filter(Boolean)).join("\n\n"));
      block();
      return;
    }
    const row = (r: { text: string }[]) => `| ${Array.from({ length: cols }, (_, i) => r[i]?.text ?? "").join(" | ")} |`;
    const lines = [row(rows[0]), `| ${Array.from({ length: cols }, () => "---").join(" | ")} |`, ...rows.slice(1).map(row)];
    out.push(lines.join("\n"));
    block();
  };
  const closePre = () => {
    if (!pre) return;
    const body = take(pre.at).replace(/^\n+/, "").replace(/\s+$/, "");
    const lang = pre.lang;
    pre = null;
    block();
    if (!body) return;
    let fence = "```";
    while (body.includes(fence)) fence += "`";
    codes.push(`${fence}${lang}\n${body}\n${fence}`);
    out.push(`\u0000${codes.length - 1}\u0000`);
    block();
  };

  let skip: { tag: string; depth: number } | null = null;
  const plain = (tok: string) => {
    if (skip) return;
    // 代码清单（一行一个 div）里，行与行之间的空白不算代码
    if (pre) { if (!pre.divs || pre.lines > 0) out.push(decodeEntities(tok)); }
    else text(tok);
  };
  // 逐个标签往后扫（每个字符只看一遍：页面内容不可信，不能让特意构造的 HTML 把时间拖成平方级）
  const n = html.length;
  for (let i = 0; i < n; ) {
    const lt = html.indexOf("<", i);
    if (lt < 0) { plain(html.slice(i)); break; }
    if (lt > i) plain(html.slice(i, lt));
    if (html.startsWith("<!--", lt)) { const e = html.indexOf("-->", lt + 4); i = e < 0 ? n : e + 3; continue; }
    if (html[lt + 1] === "!" || html[lt + 1] === "?") { const e = html.indexOf(">", lt); i = e < 0 ? n : e + 1; continue; }
    TAG.lastIndex = lt;
    const m = TAG.exec(html);
    if (!m) { plain("<"); i = lt + 1; continue; }
    let j = TAG.lastIndex, quote = "";
    for (; j < n; j++) {
      const c = html[j];
      if (quote) { if (c === quote) quote = ""; }
      else if (c === "\"" || c === "'") quote = c;
      else if (c === ">") break;
    }
    // 没有闭合的标签：后面的都不算正文（浏览器也是这样）
    if (j >= n) break;
    const tag = m[2].toLowerCase(), closing = m[1] === "/", attrs = html.slice(TAG.lastIndex, j);
    i = j + 1;
    if (skip) {
      if (tag === skip.tag) { skip.depth += closing ? -1 : attrs.trimEnd().endsWith("/") ? 0 : 1; if (!skip.depth) skip = null; }
      continue;
    }
    if (!closing && (tag === "script" || tag === "style")) {
      // 里面的内容不是标签：直接跳到结束标签
      const end = new RegExp(`</${tag}\\s*>`, "ig");
      end.lastIndex = i;
      const e = end.exec(html);
      i = e ? end.lastIndex : n;
      continue;
    }
    if (!closing && (SKIP.has(tag) || attr(attrs, "aria-hidden") === "true" && tag !== "img" || classHas(attrs, "ltx_listing_data"))) {
      if (!VOID.has(tag) && !attrs.trimEnd().endsWith("/")) skip = { tag, depth: 1 };
      continue;
    }
    // 公式：用 alttext 里的 LaTeX（arXiv、MathJax 生成的页面都有），里面的 MathML 不要
    if (tag === "math" && !closing) {
      const tex = attr(attrs, "alttext")?.trim();
      if (tex) {
        if (!pre) out.push(attr(attrs, "display") === "block" ? `$$${tex}$$` : `$${tex}$`); else out.push(tex);
        skip = { tag, depth: 1 };
      }
      continue;
    }
    if (pre) {
      if (tag === "br") out.push("\n");
      else if (!closing && tag === "code" && !pre.lang) pre.lang = langOf(attrs);
      else if (closing && tag === "pre" && !pre.divs) closePre();
      else if (pre.divs && tag === "div") {
        // LaTeXML（arXiv）的代码清单不是 <pre>：一行一个 <div class="ltx_listingline">
        if (!closing) { const l = classHas(attrs, "ltx_listingline"); pre.divs.push(l); if (l) pre.lines++; }
        else if (!pre.divs.length) closePre();
        else if (pre.divs.pop()) { pre.lines--; out.push("\n"); }
      }
      continue;
    }
    if (/^h[1-6]$/.test(tag)) {
      block();
      if (!closing) { out.push("#".repeat(Number(tag[1])) + " "); fresh = out.length; }
      continue;
    }
    if (tag in WRAP || tag === "code" || tag === "a") {
      if (closing) closeInline(tag);
      else if (inline.length < DEEP * 4) inline.push({ tag, at: out.length, href: tag === "a" ? absolute(attr(attrs, "href"), base) : undefined });
      continue;
    }
    switch (tag) {
      case "br": trimEnd(); out.push("\n"); break;
      case "hr": block(); out.push("---"); block(); break;
      case "img": {
        const src = [attr(attrs, "src"), attr(attrs, "data-src"), attr(attrs, "data-original"), attr(attrs, "data-lazy-src")].map((x) => absolute(x, base)).find((x) => x && /^https?:/.test(x));
        // 1 像素的统计图不要
        if (src && attr(attrs, "width") !== "1" && attr(attrs, "height") !== "1") { images.push(`![${(attr(attrs, "alt") ?? "").replace(/[\[\]\s]+/g, " ").trim()}](${src})`); out.push(`\u0001${images.length - 1}\u0001`); }
        break;
      }
      case "pre":
        if (!closing) { block(); pre = { at: out.length, lang: langOf(attrs), lines: 0 }; }
        break;
      case "ul": case "ol":
        if (!closing) { if (lists.length) line(); else block(); lists.push({ ordered: tag === "ol", n: Number(attr(attrs, "start")) || 1 }); }
        else { lists.pop(); if (lists.length) line(); else block(); }
        break;
      case "li":
        if (!closing) {
          line();
          const l = lists[lists.length - 1];
          out.push("  ".repeat(Math.min(DEEP, Math.max(0, lists.length - 1))) + (l?.ordered ? `${l.n++}. ` : "- "));
          fresh = out.length;
        } else line();
        break;
      case "blockquote":
        block();
        if (!closing) { if (quotes.length < DEEP) quotes.push(out.length); else deepQuotes++; }
        else if (deepQuotes) deepQuotes--;
        else if (quotes.length) {
          const inner = take(quotes.pop()!).trim();
          if (inner) { out.push(inner.split("\n").map((l) => (l ? "> " + l : ">")).join("\n")); block(); }
        }
        break;
      case "table":
        if (!closing && tables.length >= DEEP) deepTables++;
        else if (closing && deepTables) deepTables--;
        else if (!closing) { block(); tables.push({ rows: [], row: null, cellAt: -1, cellHead: false, cellSpan: 1, layout: attr(attrs, "role") === "presentation" || classHas(attrs, "ltx_eqn_table") }); }
        else closeTable();
        break;
      case "tr": {
        const t = tables[tables.length - 1];
        if (t && !deepTables) { closeRow(t); if (!closing) t.row = []; }
        break;
      }
      case "td": case "th": {
        const t = tables[tables.length - 1];
        if (!t || deepTables) break;
        closeCell(t);
        if (!closing) { t.row ??= []; t.cellAt = out.length; t.cellHead = tag === "th"; t.cellSpan = Number(attr(attrs, "colspan")) || 1; fresh = out.length; }
        break;
      }
      default:
        if (tag === "div" && !closing && classHas(attrs, "ltx_listing")) { block(); pre = { at: out.length, lang: "", divs: [], lines: 0 }; break; }
        if (BLOCK.has(tag)) block();
    }
  }
  if (pre) closePre();
  while (tables.length) closeTable();

  return out.join("")
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n")
    .replace(/\u0000(\d+)\u0000/g, (_, i: string) => codes[Number(i)] ?? "")
    .replace(/\u0001(\d+)\u0001/g, (_, i: string) => images[Number(i)] ?? "")
    .trim();
}
