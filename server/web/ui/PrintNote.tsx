import { loadTeamPrint } from "../lib/teamPrint";
import { Tables } from "../lib/tables";
import { useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkCjkFriendly from "remark-cjk-friendly";
import rehypeKatex from "rehype-katex";
import "katex/dist/katex.min.css";
import { ArrowLeft, FileDown } from "lucide-react";
import { api } from "../lib/api";
import { shellPrint } from "../lib/shell";
import { NotesAPI, baseName, type NoteMeta } from "../lib/notes";
import { printableMarkdown, withTitle, type QueryBlockLang } from "../../src/notes/print";
import { PRIORITY_SIGN, runTaskQuery, type NoteTask } from "../../src/notes/todo";
import { pageResultText, parsePageQuery, runPageQuery, type PageEntry } from "../../src/notes/pages";
import { parseFrontmatterEntries, splitFrontmatterBlock, type PropValue } from "../../src/notes/properties";
import { brandFontIsSerif, brandFontStack, type HeaderSlot, type PrintBrand } from "../../src/notes/brand";
import { printSelection } from "../lib/brand";
import { preprocessMath } from "../markdown/math";
import { highlight } from "../markdown/highlight";
import { rehypeListNumbers } from "../markdown/listNumbers";
import { remarkCjkAutolink } from "../markdown/cjkAutolink";
import { remarkSafeHtml } from "../markdown/safeHtml";
import { renderMermaidImageUrl } from "../markdown/mermaid";
import { extractSvgDimensions, safeMediaHref, svgToDataUrl, type SafeAlign } from "../../src/notes/safeHtml";
import { lang as uiLang, locale, t as tr } from "../lib/i18n";

// 导出 PDF：把一篇笔记排成 A4 页面（paged.js 分页，页眉是标题和日期，页脚是页码），再用浏览器的「打印 → 存储为 PDF」。
// 浏览器自己的页眉页脚（网址、日期）要在打印窗口里关掉（Chrome：「更多设置 → 页眉和页脚」；Safari 默认没有）。
// 服务器导出 PDF 也用这一页：容器里的 Chromium 打开它，window.__ARDELVA_PRINT__ 直接给出整理好的 Markdown（PrintJob，
// 见 src/notes/pdf.ts），不登录、不访问网络；排完后 window.__PRINT_STATE__ 变成 "done"（出错时是 "error: …"），再由 Chromium 存成 PDF。
// 设置里打开了「导出 PDF 时套用品牌」时（设置 → 品牌，src/notes/brand.ts）按公司品牌排：标题、正文、链接、表头、引用用品牌色，
// 字体用品牌字体（没装时退回 Noto），页眉左右两格、页脚按设置放（Logo 用 paged.js 的 running 元素放进页眉），
// 有浅色背景用的 Logo 时第一页标题上面放大 Logo。没有品牌时和原来完全一样。

/// 服务器导出时注入的数据
export interface PrintJob { md: string; title: string; path: string; updated: number; today: string; brand?: PrintBrand }
const markState = (s: string) => { (window as { __PRINT_STATE__?: string }).__PRINT_STATE__ = s; };

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const cssString = (s: string) => JSON.stringify(s.replace(/[\r\n]+/g, " "));

const SANS = "'Noto Sans Variable', 'Noto Sans SC Variable', sans-serif";
const SERIF = "'Noto Serif Variable', 'Noto Serif SC Variable', 'Songti SC', serif";

const mermaidImageUrl = (code: string) => renderMermaidImageUrl(code, "neutral");

/// 打印页的样式（交给 paged.js：@page 规则生成页眉页脚，其余是正文排版）
/// 页眉一格的 content（品牌设置里选的）：Logo 是 running 元素，没有 Logo 时空着
function slotContent(s: HeaderSlot, title: string, date: string, brand: PrintBrand): string {
  switch (s) {
    case "logo": return brand.logo ? "element(brandLogo)" : `""`;
    case "title": return cssString(title);
    case "date": return cssString(date);
    case "title+date": return cssString(`${title}  ·  ${date}`);
    case "text": return cssString(brand.header.text ?? "");
    default: return `""`;
  }
}

/// 页眉里用到了 Logo
const headerLogo = (b: PrintBrand | null | undefined) => !!b?.logo && (b.header.left === "logo" || b.header.right === "logo");

function pageCSS(title: string, path: string, date: string, brand?: PrintBrand | null) {
  const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  const meta = "font-family: 'Noto Sans Variable', 'Noto Sans SC Variable', sans-serif; font-size: 8pt; color: #8a867e;";
  // 没有品牌：页眉左边标题、右边日期，页脚左边文件夹、右边页码（和以前一字不差）。有品牌时按设置放，页脚文字在中间
  const left = brand ? slotContent(brand.header.left, title, date, brand) : cssString(title);
  const right = brand ? slotContent(brand.header.right, title, date, brand) : cssString(date);
  const noHeader = !!brand && brand.header.left === "none" && brand.header.right === "none";
  const rule = "vertical-align: bottom; padding-bottom: 3mm; border-bottom: 0.5pt solid #d8d4cc;";
  const top = noHeader ? "" : `
  @top-left { content: ${left}; ${meta} ${rule} }
  @top-center { content: ""; ${rule} }
  @top-right { content: ${right}; ${meta} ${rule} }`;
  const folderBox = !brand || brand.footer.showFolder ? `\n  @bottom-left { content: ${cssString(folder)}; ${meta} vertical-align: top; padding-top: 3mm; }` : "";
  const pageBox = !brand || brand.footer.showPageNumber ? `\n  @bottom-right { content: counter(page) " / " counter(pages); ${meta} vertical-align: top; padding-top: 3mm; }` : "";
  const footer = brand?.footer.text ? `\n  @bottom-center { content: ${cssString(brand.footer.text)}; ${meta} vertical-align: top; padding-top: 3mm; }` : "";
  // 第一页默认不要页眉（大标题在上面）；品牌设置里可以打开
  const first = noHeader || brand?.header.firstPage ? "" : `
@page :first {
  @top-left { content: none; border: none; }
  @top-center { content: none; border: none; }
  @top-right { content: none; border: none; }
}`;
  return `
@page {
  size: A4;
  margin: 22mm 19mm 20mm 19mm;${top}${folderBox}${pageBox}${footer}
}${first}
.print-doc { font-family: 'Noto Serif Variable', 'Noto Serif SC Variable', 'Songti SC', serif; font-size: 10.5pt; line-height: 1.78; color: #1d1c1a; text-align: left; orphans: 2; widows: 2; }
/* paged.js 给跨页的元素加 text-align-last: justify（整篇容器也会跨页，子元素都继承了）：只留给跨页的段落 */
.print-doc:not(p), .print-doc *:not(p) { text-align-last: auto !important; }
.print-doc p, .print-doc li { text-align: justify; }
.print-doc h1, .print-doc h2, .print-doc h3, .print-doc h4, .print-doc h5, .print-doc h6 { font-family: 'Noto Sans Variable', 'Noto Sans SC Variable', sans-serif; color: #141413; line-height: 1.35; text-align: left; break-after: avoid; }
.print-doc > h1:first-child { font-size: 23pt; font-weight: 700; letter-spacing: 0.01em; margin: 6mm 0 2.5mm; }
.print-doc .doc-meta { font-family: 'Noto Sans Variable', 'Noto Sans SC Variable', sans-serif; font-size: 8.5pt; color: #8a867e; padding-bottom: 5mm; margin-bottom: 7mm; border-bottom: 1.2pt solid #1d1c1a; }
.print-doc h1 { font-size: 17pt; font-weight: 700; margin: 9mm 0 3mm; }
.print-doc h2 { font-size: 14pt; font-weight: 650; margin: 8mm 0 3mm; padding-bottom: 1.6mm; border-bottom: 0.5pt solid #e2ded6; }
.print-doc h3 { font-size: 12pt; font-weight: 650; margin: 6mm 0 2mm; }
.print-doc h4, .print-doc h5, .print-doc h6 { font-size: 10.5pt; font-weight: 650; margin: 5mm 0 1.5mm; }
.print-doc p { margin: 0 0 3.2mm; }
.print-doc ul, .print-doc ol { margin: 0 0 3.2mm; padding-left: 6.5mm; }
.print-doc li { margin: 0.8mm 0; }
.print-doc li > p { margin: 0; }
.print-doc li.task-list-item { list-style: none; margin-left: -5mm; }
/* 圆点按层级 ● ○ ■ 循环；嵌套在有序列表里的编号显示成 1.1、1.2.1（data-n 见 markdown/listNumbers.ts） */
.print-doc ul { list-style-type: disc; }
.print-doc :is(ul, ol) ul { list-style-type: circle; }
.print-doc :is(ul, ol) :is(ul, ol) ul { list-style-type: square; }
.print-doc :is(ul, ol) :is(ul, ol) :is(ul, ol) ul { list-style-type: disc; }
.print-doc :is(ul, ol) :is(ul, ol) :is(ul, ol) :is(ul, ol) ul { list-style-type: circle; }
.print-doc :is(ul, ol) :is(ul, ol) :is(ul, ol) :is(ul, ol) :is(ul, ol) ul { list-style-type: square; }
.print-doc li[data-n]::marker { content: attr(data-n) "  "; }
.print-doc li.task-list-item input { margin: 0 2mm 0 0; vertical-align: -0.5pt; }
.print-doc strong { font-weight: 700; color: #000; }
.print-doc a { color: #1f5d99; text-decoration: none; }
.print-doc blockquote { margin: 0 0 3.5mm; padding: 2.2mm 4.5mm; border-left: 2.4pt solid #c9c2b4; background: #f7f5f1; color: #3d3b37; break-inside: avoid; }
.print-doc blockquote p:last-child { margin-bottom: 0; }
.print-doc hr { border: none; border-top: 0.5pt solid #cfcac0; margin: 6mm 0; }
.print-doc code { font-family: 'JetBrains Mono', Menlo, Consolas, 'Noto Sans SC Variable', monospace; font-size: 0.86em; background: #f1efea; padding: 0.2mm 1.1mm; border-radius: 1.2mm; }
/* 行内代码里的长文件名可以断开：不然两端对齐时整行的字被拉得很开 */
.print-doc :not(pre) > code { overflow-wrap: anywhere; word-break: break-all; }
.print-doc pre { font-family: 'JetBrains Mono', Menlo, Consolas, 'Noto Sans SC Variable', monospace; font-size: 8.4pt; line-height: 1.55; background: #f7f6f3 !important; border: 0.5pt solid #e4e0d8; border-radius: 1.6mm; padding: 3mm 3.8mm; margin: 0 0 3.8mm; white-space: pre-wrap; word-break: break-word; text-align: left; }
.print-doc pre code { background: none; padding: 0; font-size: inherit; }
.print-doc .shiki span { color: var(--shiki-light); }
.print-doc .code-lang { display: block; font-family: 'Noto Sans Variable', sans-serif; font-size: 7pt; color: #9a958b; text-transform: uppercase; letter-spacing: 0.06em; margin-bottom: 1.5mm; }
.print-doc table { width: 100%; border-collapse: collapse; margin: 0 0 4mm; font-family: 'Noto Sans Variable', 'Noto Sans SC Variable', sans-serif; font-size: 9pt; line-height: 1.5; text-align: left; }
.print-doc thead { display: table-header-group; }
.print-doc th { background: #f1efea; font-weight: 650; color: #1d1c1a; }
.print-doc th, .print-doc td { border: 0.5pt solid #d6d1c7; padding: 1.6mm 2.4mm; vertical-align: top; }
.print-doc tr { break-inside: avoid; }
.print-doc img { display: block; max-width: 100%; max-height: 200mm; margin: 2mm auto 4mm; border-radius: 1mm; break-inside: avoid; }
.print-doc figure { margin: 3mm 0 4.5mm; break-inside: avoid; text-align: center; }
.print-doc figure img { margin: 0 auto; }
.print-doc figcaption { font-family: 'Noto Sans Variable', 'Noto Sans SC Variable', sans-serif; font-size: 8.5pt; color: #6e6a62; margin-top: 1.5mm; text-align: center; }
.print-doc .md-svg-inline img { display: inline-block; max-height: 1.4em; width: auto; margin: 0 1mm; vertical-align: middle; }
.print-doc details { margin: 0 0 3.5mm; padding: 2mm 3.5mm; border: 0.5pt solid #d8d4cc; border-radius: 1.6mm; background: #faf9f6; }
.print-doc summary { font-family: 'Noto Sans Variable', 'Noto Sans SC Variable', sans-serif; font-weight: 600; color: #1d1c1a; margin-bottom: 1.5mm; }
.print-doc kbd { font-family: 'JetBrains Mono', Menlo, Consolas, monospace; font-size: 0.84em; background: #f1efea; border: 0.5pt solid #cfc9be; border-radius: 1mm; padding: 0.2mm 1.2mm; }
.print-doc mark { background: #fff3b0; color: inherit; padding: 0 0.6mm; border-radius: 0.8mm; }
.print-doc sup, .print-doc sub { font-size: 0.76em; line-height: 0; }
.print-doc u, .print-doc ins { text-decoration: underline; text-underline-offset: 1.5pt; }
.print-doc small { font-size: 0.86em; color: #5b5852; }
.print-doc .mermaid { margin: 2mm 0 4mm; text-align: center; break-inside: avoid; }
.print-doc .mermaid img { display: block; width: auto; height: auto; max-width: 100%; max-height: 200mm; margin: 0 auto; border-radius: 0; }
.print-doc .mermaid svg { max-width: 100%; max-height: 200mm; height: auto; }
.print-doc .katex-display { margin: 3mm 0; }
.print-doc section.footnotes { font-size: 8.5pt; color: #5b5852; border-top: 0.5pt solid #d8d4cc; margin-top: 8mm; padding-top: 2mm; }
` + (brand ? brandCSS(brand) : "");
}

/// 品牌部分的样式：品牌色写成 CSS 变量（没给的颜色按原来的），字体先写品牌字体再写原来的备用字体。
/// Logo 写死高度、宽度 auto：只有 viewBox、没写宽高的 SVG 也按比例显示（没有固有尺寸时 max-height 不起作用）
function brandCSS(b: PrintBrand): string {
  const c = b.colors;
  const hex = (...v: (string | undefined)[]) => { const x = v.find(Boolean); return x ? `#${x}` : null; };
  const vars = Object.entries({
    "--brand-text": hex(c.text), "--brand-head": hex(c.heading, c.primary), "--brand-link": hex(c.link, c.primary),
    "--brand-accent": hex(c.primary, c.heading), "--brand-tint": hex(c.tint),
  }).filter(([, v]) => v).map(([k, v]) => `${k}: ${v};`).join(" ");
  // 品牌字体是无衬线的（微软雅黑、Calibri…）时备用字体也用无衬线的，免得没装品牌字体时变成宋体
  const stack = (f: PrintBrand["fonts"]["body"]) => {
    const head = brandFontStack(f);
    return head ? `${head}, ${brandFontIsSerif(f) ? SERIF : SANS}` : null;
  };
  const body = stack(b.fonts.body), heading = stack(b.fonts.heading);
  return `
.print-doc { ${vars} color: var(--brand-text, #1d1c1a);${body ? ` font-family: ${body};` : ""} }
.print-doc h1, .print-doc h2, .print-doc h3, .print-doc h4, .print-doc h5, .print-doc h6 { color: var(--brand-head, #141413);${heading ? ` font-family: ${heading};` : ""} }
${body ? `.print-doc table, .print-doc .doc-meta { font-family: ${body}; }\n` : ""}.print-doc strong { color: var(--brand-text, #000); }
.print-doc a { color: var(--brand-link, #1f5d99); }
.print-doc .doc-meta { border-bottom: 0.8pt solid var(--brand-accent, #1d1c1a); }
.print-doc blockquote { border-left-color: var(--brand-accent, #c9c2b4); background: var(--brand-tint, #f7f5f1); }
.print-doc th { background: var(--brand-tint, #f1efea); color: var(--brand-head, #1d1c1a); border-bottom: 1pt solid var(--brand-accent, #d6d1c7); }
.print-doc img.brand-logo { display: block; width: auto; height: 13mm; max-width: 60mm; object-fit: contain; object-position: left center; margin: 0 0 5mm; border-radius: 0; }
.print-doc > .brand-logo + h1 { font-size: 23pt; font-weight: 700; letter-spacing: 0.01em; margin: 2mm 0 2.5mm; }
.brand-logo-run { position: running(brandLogo); }
.brand-logo-run img { display: block; width: auto; height: 8mm; max-width: 45mm; object-fit: contain; margin: 0; }
.brand-logo-run.right img { margin-left: auto; object-position: right center; }
`;
}

/// 网页里打开时：读笔记和全部笔记的列表，整理成通用 Markdown
async function loadNote(id: string): Promise<{ md: string; title: string; path: string; updated: number; brand: PrintBrand | null }> {
  const { note, content } = await NotesAPI.read(id);
  if (content == null) throw new Error(tr("这不是一篇笔记"));
  const all = (await api<{ changes: NoteMeta[] }>("GET", "/notes?since=0")).changes.filter((n) => !n.deleted);
  const byPath = new Map(all.map((n) => [n.path, n]));
  const paths = all.map((n) => n.path);
  const read = async (p: string) => { const n = byPath.get(p); return n ? (await NotesAPI.read(n.id)).content : null; };
  const image = async (p: string) => { const n = byPath.get(p); return n ? NotesAPI.rawURL(n.id, n.path).catch(() => null) : null; };
  const todayStr = today();
  const en = uiLang === "en";
  let tasksPromise: Promise<{ today: string; tasks: (NoteTask & { path: string })[] } | null> | null = null;
  let pagesPromise: Promise<{ today: string; exclude: string[]; pages: PageEntry[] } | null> | null = null;
  const fm = splitFrontmatterBlock(content);
  const selfProps: Record<string, PropValue> = fm
    ? Object.fromEntries(
      parseFrontmatterEntries(fm.fm)
        .filter((e): e is { kind: "prop"; prop: { key: string; type: never; value: PropValue } } => e.kind === "prop")
        .map((e) => [e.prop.key, e.prop.value]),
    )
    : {};
  const query = async (kind: QueryBlockLang, body: string): Promise<string | null> => {
    const src = body.trim();
    if (kind === "tasks") {
      tasksPromise ??= api<{ today: string; tasks: (NoteTask & { path: string })[] }>("GET", "/notes/tasks?all=1").catch(() => null);
      const data = await tasksPromise;
      if (!data) return null;
      const r = runTaskQuery(data.tasks, src, data.today || todayStr);
      if (!r.tasks.length) return en ? "*(No matching tasks)*" : "*（没有符合条件的待办）*";
      const shown = r.tasks.slice(0, 200);
      const lines = shown.map((tk) => {
        const mark = tk.done ? "x" : tk.cancelled ? "-" : " ";
        const due = tk.due ? ` 📅 ${tk.due}` : "";
        const prio = tk.priority ? ` ${PRIORITY_SIGN[tk.priority]}` : "";
        const from = tk.path !== note.path ? ` — ${baseName(tk.path)}` : "";
        return `- [${mark}] ${tk.text}${due}${prio}${from}`;
      });
      if (r.total > shown.length) {
        lines.push(en ? `…${r.total} tasks in total, showing first ${shown.length}` : `…共 ${r.total} 条，仅展示前 ${shown.length} 条`);
      }
      return lines.join("\n");
    }
    if (kind === "pages") {
      pagesPromise ??= api<{ today: string; exclude: string[]; pages: PageEntry[] }>("GET", "/notes/pages").catch(() => null);
      const data = await pagesPromise;
      if (!data) return null;
      const r = runPageQuery(data.pages, parsePageQuery(src), {
        today: data.today || todayStr,
        exclude: data.exclude,
        self: { path: note.path, props: selfProps },
      });
      if (!r.pages.length) return en ? "*(No matching pages)*" : "*（没有符合条件的页面）*";
      return pageResultText(r, en ? "en" : "zh");
    }
    return null;
  };
  const md = await printableMarkdown(content, note.path, { paths, today: todayStr, read, image, view: spec => Tables.view(spec), query });
  const t = withTitle(md, note.path);
  // 设置里的品牌（读不到时照常导出，只是不加品牌）；Logo 下载成 blob 地址
  return { md: t.md, title: t.title, path: note.path, updated: note.mtime, brand:null };
}

export function PrintNote({ id, job }: { id?: string; job?: PrintJob }) {
  const [state, setState] = useState<{ md: string; title: string; path: string; updated: number; today: string; brand: PrintBrand | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [blocks, setBlocks] = useState<Map<string, string>>(new Map());
  const [choices,setChoices] = useState<{id:string;name:string}[]>([]);
  const [paged, setPaged] = useState(false);
  const source = useRef<HTMLDivElement>(null);
  const pages = useRef<HTMLDivElement>(null);

  useEffect(() => {
    document.documentElement.classList.add("print-page");
    return () => document.documentElement.classList.remove("print-page");
  }, []);

  // 读笔记，整理成通用 Markdown，预先高亮代码、画好 Mermaid 图
  useEffect(() => {
    let live = true;
    (async () => {
      const query=new URLSearchParams(window.location.search);
      const t = job ?? (query.has("org") ? await loadTeamPrint(query.get("org")!,query.get("space")!,id!) : await loadNote(id!));
      if (!job) {
        const picked=await printSelection(query.get("org") ?? "",query.get("brand") ?? undefined);
        if (!live) return;
        t.brand=picked.brand;
        setChoices(picked.options);
      }
      const pre = new Map<string, string>();
      for (const m of t.md.matchAll(/^(```|~~~)[ \t]*([^\s`]*)[^\n]*\n([\s\S]*?)^\1[ \t]*$/gm)) {
        const lang = m[2].toLowerCase(), code = m[3].replace(/\n$/, "");
        const key = `${lang}\u0000${code}`;
        if (pre.has(key)) continue;
        if (lang === "mermaid") pre.set(key, await mermaidImageUrl(code).catch(() => ""));
        else pre.set(key, await highlight(code, lang || undefined).catch(() => ""));
      }
      if (!live) return;
      document.title = t.title;
      setBlocks(pre);
      setState({ md: preprocessMath(t.md), title: t.title, path: t.path, updated: t.updated, today: job?.today ?? today(), brand: t.brand ?? null });
    })().catch((e) => { if (!live) return; setError(e instanceof Error ? e.message : String(e)); markState(`error: ${e}`); });
    return () => { live = false; };
  }, [id, job]);

  const components: Components = useMemo(() => ({
    pre: ({ children }) => {
      const el = (Array.isArray(children) ? children[0] : children) as { props?: { className?: string; children?: unknown } };
      const lang = /language-([\w+#.-]+)/.exec(el?.props?.className ?? "")?.[1]?.toLowerCase() ?? "";
      const code = String(el?.props?.children ?? "").replace(/\n$/, "");
      const html = blocks.get(`${lang}\u0000${code}`);
      if (lang === "mermaid" && html) {
        return <div className="mermaid"><img src={html} alt={tr("Mermaid 图")} /></div>;
      }
      if (html) return <div className="code-wrap">{lang && <span className="code-lang">{lang}</span>}<div dangerouslySetInnerHTML={{ __html: html }} /></div>;
      return <pre>{lang && <span className="code-lang">{lang}</span>}<code>{code}</code></pre>;
    },
    figure: ({ node: _node, children, ...rest }) => {
      const props = rest as Record<string, unknown>;
      const svg = typeof props["data-safe-svg"] === "string" ? props["data-safe-svg"] : null;
      if (svg) {
        const dims = extractSvgDimensions(svg);
        const title = typeof props["data-title"] === "string" ? props["data-title"] : "";
        const caption = typeof props["data-caption"] === "string" ? props["data-caption"] : "";
        const align = typeof props["data-align"] === "string" ? (props["data-align"] as SafeAlign) : null;
        const imgStyle = dims.fluid ? { width: "100%", height: "auto" } : undefined;
        return (
          <figure className="md-svg-figure" style={align ? { textAlign: align } : undefined}>
            <img src={svgToDataUrl(svg)} alt={title || caption || tr("SVG 图")} width={dims.width ?? undefined} height={dims.height ?? undefined} style={imgStyle} />
            {caption && <figcaption>{caption}</figcaption>}
          </figure>
        );
      }
      return <figure {...rest}>{children}</figure>;
    },
    span: ({ node: _node, children, ...rest }) => {
      const props = rest as Record<string, unknown>;
      const svg = typeof props["data-safe-svg"] === "string" ? props["data-safe-svg"] : null;
      if (svg) {
        const title = typeof props["data-title"] === "string" ? props["data-title"] : "";
        return <span className="md-svg-inline"><img src={svgToDataUrl(svg)} alt={title || tr("SVG 图")} /></span>;
      }
      return <span {...rest}>{children}</span>;
    },
    details: ({ node: _node, children, ...rest }) => <details {...rest} open>{children}</details>,
    img: ({ src, alt, width, height }) => {
      if (typeof src !== "string" || !src) return null;
      const w = /^w=(\d+)$/.exec(alt ?? "")?.[1];
      const numW = w ? Number(w) : typeof width === "number" ? width : typeof width === "string" && /^\d+$/.test(width) ? Number(width) : null;
      const numH = typeof height === "number" ? height : typeof height === "string" && /^\d+$/.test(height) ? Number(height) : null;
      const style = numW || numH
        ? { ...(numW ? { width: `${Math.min(numW * 0.75, 600)}pt` } : {}), ...(numH ? { height: `${Math.min(numH * 0.75, 700)}pt` } : {}) }
        : undefined;
      return <img src={src} alt={w ? "" : alt ?? ""} style={style} />;
    },
    a: ({ href, children }) => <a href={href} rel="noopener noreferrer">{children}</a>,
  }), [blocks]);

  // 内容排好后（字体、图片都加载完）用 paged.js 分页
  useEffect(() => {
    if (!state || !source.current || !pages.current || paged) return;
    let live = true;
    (async () => {
      const root = source.current!;
      await document.fonts.ready;
      await Promise.all([...root.querySelectorAll("img")].map((img) => (
        img.complete
          ? img.decode?.().catch(() => {})
          : new Promise((r) => { img.onload = img.onerror = r; })
      )));
      const { Previewer, Chunker } = await import("pagedjs");
      // paged.js 分页前会把页面声明的每个字体都加载一遍（Noto 四套 + 中文分片，两百多个文件、十几 MB），
      // 在导出用的小容器里要几十秒。只等实际用到的字体：上面已经等过 fonts.ready，分页后再等一次页眉页脚用到的
      Chunker.prototype.loadFonts = () => document.fonts.ready;
      if (!live) return;
      pages.current!.innerHTML = "";
      const content = document.createElement("div");
      content.className = "print-doc";
      content.innerHTML = root.innerHTML;
      // 大标题下面一行：所在文件夹、最后修改日期
      const h1 = content.firstElementChild;
      if (h1?.tagName === "H1") {
        const meta = document.createElement("div");
        meta.className = "doc-meta";
        const d = new Date(state.updated);
        const folder = state.path.includes("/") ? state.path.slice(0, state.path.lastIndexOf("/")) : "";
        meta.textContent = [folder, tr("最后修改 {date}", { date: d.toLocaleDateString(locale, { year: "numeric", month: "long", day: "numeric" }) })].filter(Boolean).join(" · ");
        h1.after(meta);
      }
      // 品牌 Logo（设置里浅色背景用的那个）：第一页放在大标题上面（第一页也显示页眉、页眉里已经有 Logo 时不放）；
      // 页眉里用到 Logo 时再复制一份（position: running，paged.js 放进各页页眉的那一格）
      let brand = state.brand;
      if (brand?.logo) {
        const logo = document.createElement("img");
        logo.className = "brand-logo";
        logo.src = brand.logo;
        logo.alt = brand.company ?? "";
        const ok = await logo.decode().then(() => true, () => false);
        if (!live) return;
        if (!ok) brand = { ...brand, logo: null }; // 打不开：页眉那一格空着
        else {
          if (headerLogo(brand)) {
            const run = document.createElement("div");
            run.className = brand.header.left === "logo" ? "brand-logo-run" : "brand-logo-run right";
            run.appendChild(logo.cloneNode());
            content.prepend(run);
          }
          if (!(brand.header.firstPage && headerLogo(brand))) {
            const run = content.querySelector(".brand-logo-run");
            if (run) run.after(logo); else content.prepend(logo);
          }
        }
      }
      const frag = document.createDocumentFragment();
      frag.appendChild(content);
      await new Previewer().preview(frag, [{ [location.href]: pageCSS(state.title, state.path, state.today, brand) }], pages.current!);
      await document.fonts.ready;
      if (!live) return;
      setPaged(true);
      markState("done");
    })().catch((e) => { if (!live) return; setError(tr("排版失败：{error}", { error: e instanceof Error ? e.message : String(e) })); markState(`error: ${e}`); });
    return () => { live = false; };
  }, [state, paged]);

  const goBack = () => {
    const q = new URLSearchParams(window.location.search);
    const org = q.get("org");
    const space = q.get("space");
    if (org && space) {
      const params = new URLSearchParams({ org, space });
      if (id) params.set("item", id);
      location.assign(`/spaces?${params.toString()}`);
      return;
    }
    location.assign(id ? `/notes/${encodeURIComponent(id)}` : "/notes");
  };

  return (
    <div className="print-shell">
      <div className="print-bar">
        <button className="btn ghost sm" onClick={goBack}><ArrowLeft size={15} />{tr("返回")}</button>
        <div className="print-bar-title">{state?.title ?? tr("导出 PDF")}</div>
        {choices.length>0 && <select className="select" style={{width:"auto",maxWidth:"32vw"}} aria-label={tr("品牌模板")}
          value={new URLSearchParams(location.search).get("brand") ?? "auto"}
          onChange={e=>{
            const url=new URL(location.href);
            if (e.target.value==="auto") url.searchParams.delete("brand");
            else url.searchParams.set("brand",e.target.value);
            location.replace(url);
          }}>
          {choices.map(c=><option value={c.id} key={c.id}>{c.name}</option>)}
        </select>}
        <button className="btn primary sm" disabled={!paged} onClick={() => void shellPrint(state?.title).then((ok) => { if (!ok) window.print(); }).catch(() => window.print())}><FileDown size={15} />{tr("存为 PDF")}</button>
      </div>
      <div className="print-hint">
        {error ? <span className="error-text">{error}</span>
          : paged ? (typeof window !== "undefined" && window.ardelvaShell?.platform === "android"
            ? tr("点「存为 PDF」，在系统打印窗口顶部的打印机列表里选择「保存为 PDF」即可导出。")
            : tr("点「存为 PDF」，在打印窗口里选「存储为 PDF」（手机上在打印预览里点分享 → 存储到「文件」）。电脑上的 Chrome 请在「更多设置」里关掉「页眉和页脚」，以免多出网址。"))
          : tr("正在排版…")}
      </div>
      {/* 先按普通网页排好（看不见），再交给 paged.js 分页 */}
      {state && !paged && (
        <div ref={source} className="print-doc print-source" aria-hidden>
          <ReactMarkdown
            remarkPlugins={[remarkGfm, remarkCjkAutolink, remarkCjkFriendly, [remarkMath, { singleDollarTextMath: true }], remarkSafeHtml]}
            rehypePlugins={[[rehypeKatex, { throwOnError: false, strict: "ignore", trust: false, output: "htmlAndMathml" }], rehypeListNumbers]}
            components={components}
            urlTransform={(url) => (url.startsWith("blob:") ? url : /^data:image\//i.test(url.trim()) ? safeMediaHref(url) ?? "" : defaultUrlTransform(url))}
          >
            {state.md}
          </ReactMarkdown>
        </div>
      )}
      <div ref={pages} className="print-pages" />
    </div>
  );
}
