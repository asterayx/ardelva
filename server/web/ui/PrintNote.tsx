import { useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { ArrowLeft, FileDown } from "lucide-react";
import { api } from "../lib/api";
import { NotesAPI, type NoteMeta } from "../lib/notes";
import { printableMarkdown, withTitle } from "../../src/notes/print";
import { preprocessMath } from "../markdown/math";
import { highlight } from "../markdown/highlight";
import { rehypeListNumbers } from "../markdown/listNumbers";
import { locale, t as tr } from "../lib/i18n";

// 导出 PDF：把一篇笔记排成 A4 页面（paged.js 分页，页眉是标题和日期，页脚是页码），再用浏览器的「打印 → 存储为 PDF」。
// 浏览器自己的页眉页脚（网址、日期）要在打印窗口里关掉（Chrome：「更多设置 → 页眉和页脚」；Safari 默认没有）。
// 服务器导出 PDF 也用这一页：容器里的 Chromium 打开它，window.__ARDELVA_PRINT__ 直接给出整理好的 Markdown（PrintJob，
// 见 src/notes/pdf.ts），不登录、不访问网络；排完后 window.__PRINT_STATE__ 变成 "done"（出错时是 "error: …"），再由 Chromium 存成 PDF。

/// 服务器导出时注入的数据
export interface PrintJob { md: string; title: string; path: string; updated: number; today: string }
const markState = (s: string) => { (window as { __PRINT_STATE__?: string }).__PRINT_STATE__ = s; };

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const cssString = (s: string) => JSON.stringify(s.replace(/[\r\n]+/g, " "));

let mermaidLoad: Promise<typeof import("mermaid").default> | null = null;
let mermaidSeq = 0;
async function mermaidSvg(code: string): Promise<string> {
  mermaidLoad ??= import("mermaid").then((m) => m.default);
  const mermaid = await mermaidLoad;
  mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: "neutral", fontFamily: "inherit" });
  return (await mermaid.render(`pmmd-${++mermaidSeq}`, code)).svg;
}

/// 打印页的样式（交给 paged.js：@page 规则生成页眉页脚，其余是正文排版）
function pageCSS(title: string, path: string, date: string) {
  const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  const meta = "font-family: 'Noto Sans Variable', 'Noto Sans SC Variable', sans-serif; font-size: 8pt; color: #8a867e;";
  return `
@page {
  size: A4;
  margin: 22mm 19mm 20mm 19mm;
  @top-left { content: ${cssString(title)}; ${meta} vertical-align: bottom; padding-bottom: 3mm; border-bottom: 0.5pt solid #d8d4cc; }
  @top-center { content: ""; vertical-align: bottom; padding-bottom: 3mm; border-bottom: 0.5pt solid #d8d4cc; }
  @top-right { content: ${cssString(date)}; ${meta} vertical-align: bottom; padding-bottom: 3mm; border-bottom: 0.5pt solid #d8d4cc; }
  @bottom-left { content: ${cssString(folder)}; ${meta} vertical-align: top; padding-top: 3mm; }
  @bottom-right { content: counter(page) " / " counter(pages); ${meta} vertical-align: top; padding-top: 3mm; }
}
@page :first {
  @top-left { content: none; border: none; }
  @top-center { content: none; border: none; }
  @top-right { content: none; border: none; }
}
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
.print-doc .mermaid { margin: 2mm 0 4mm; text-align: center; break-inside: avoid; }
.print-doc .mermaid svg { max-width: 100%; height: auto; }
.print-doc .katex-display { margin: 3mm 0; }
.print-doc section.footnotes { font-size: 8.5pt; color: #5b5852; border-top: 0.5pt solid #d8d4cc; margin-top: 8mm; padding-top: 2mm; }
`;
}

/// 网页里打开时：读笔记和全部笔记的列表，整理成通用 Markdown
async function loadNote(id: string): Promise<{ md: string; title: string; path: string; updated: number }> {
  const { note, content } = await NotesAPI.read(id);
  if (content == null) throw new Error(tr("这不是一篇笔记"));
  const all = (await api<{ changes: NoteMeta[] }>("GET", "/notes?since=0")).changes.filter((n) => !n.deleted);
  const byPath = new Map(all.map((n) => [n.path, n]));
  const md = await printableMarkdown(content, note.path, {
    paths: all.map((n) => n.path),
    today: today(),
    read: async (p) => { const n = byPath.get(p); return n ? (await NotesAPI.read(n.id)).content : null; },
    image: async (p) => { const n = byPath.get(p); return n ? NotesAPI.rawURL(n.id).catch(() => null) : null; },
  });
  const t = withTitle(md, note.path);
  return { md: t.md, title: t.title, path: note.path, updated: note.mtime };
}

export function PrintNote({ id, job }: { id?: string; job?: PrintJob }) {
  const [state, setState] = useState<{ md: string; title: string; path: string; updated: number; today: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [blocks, setBlocks] = useState<Map<string, string>>(new Map());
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
      const t = job ?? await loadNote(id!);
      const pre = new Map<string, string>();
      for (const m of t.md.matchAll(/^(```|~~~)[ \t]*([^\s`]*)[^\n]*\n([\s\S]*?)^\1[ \t]*$/gm)) {
        const lang = m[2].toLowerCase(), code = m[3].replace(/\n$/, "");
        const key = `${lang}\u0000${code}`;
        if (pre.has(key)) continue;
        if (lang === "mermaid") pre.set(key, await mermaidSvg(code).catch(() => ""));
        else pre.set(key, await highlight(code, lang || undefined).catch(() => ""));
      }
      if (!live) return;
      document.title = t.title;
      setBlocks(pre);
      setState({ md: preprocessMath(t.md), title: t.title, path: t.path, updated: t.updated, today: job?.today ?? today() });
    })().catch((e) => { if (!live) return; setError(e instanceof Error ? e.message : String(e)); markState(`error: ${e}`); });
    return () => { live = false; };
  }, [id, job]);

  const components: Components = useMemo(() => ({
    pre: ({ children }) => {
      const el = (Array.isArray(children) ? children[0] : children) as { props?: { className?: string; children?: unknown } };
      const lang = /language-([\w+#.-]+)/.exec(el?.props?.className ?? "")?.[1]?.toLowerCase() ?? "";
      const code = String(el?.props?.children ?? "").replace(/\n$/, "");
      const html = blocks.get(`${lang}\u0000${code}`);
      if (lang === "mermaid" && html) return <div className="mermaid" dangerouslySetInnerHTML={{ __html: html }} />;
      if (html) return <div className="code-wrap">{lang && <span className="code-lang">{lang}</span>}<div dangerouslySetInnerHTML={{ __html: html }} /></div>;
      return <pre>{lang && <span className="code-lang">{lang}</span>}<code>{code}</code></pre>;
    },
    img: ({ src, alt }) => {
      if (typeof src !== "string" || !src) return null;
      const w = /^w=(\d+)$/.exec(alt ?? "")?.[1];
      return <img src={src} alt={w ? "" : alt ?? ""} style={w ? { width: `${Math.min(Number(w) * 0.75, 600)}pt` } : undefined} />;
    },
    a: ({ href, children }) => <a href={href}>{children}</a>,
  }), [blocks]);

  // 内容排好后（字体、图片都加载完）用 paged.js 分页
  useEffect(() => {
    if (!state || !source.current || !pages.current || paged) return;
    let live = true;
    (async () => {
      const root = source.current!;
      await document.fonts.ready;
      await Promise.all([...root.querySelectorAll("img")].map((img) => img.complete ? null : new Promise((r) => { img.onload = img.onerror = r; })));
      const { Previewer } = await import("pagedjs");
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
      const frag = document.createDocumentFragment();
      frag.appendChild(content);
      await new Previewer().preview(frag, [{ [location.href]: pageCSS(state.title, state.path, state.today) }], pages.current!);
      if (!live) return;
      setPaged(true);
      markState("done");
    })().catch((e) => { if (!live) return; setError(tr("排版失败：{error}", { error: e instanceof Error ? e.message : String(e) })); markState(`error: ${e}`); });
    return () => { live = false; };
  }, [state, paged]);

  return (
    <div className="print-shell">
      <div className="print-bar">
        <button className="btn ghost sm" onClick={() => (history.length > 1 ? history.back() : location.assign(`/notes/${id}`))}><ArrowLeft size={15} />{tr("返回")}</button>
        <div className="print-bar-title">{state?.title ?? tr("导出 PDF")}</div>
        <button className="btn primary sm" disabled={!paged} onClick={() => window.print()}><FileDown size={15} />{tr("存为 PDF")}</button>
      </div>
      <div className="print-hint">
        {error ? <span className="error-text">{error}</span>
          : paged ? tr("点「存为 PDF」，在打印窗口里选「存储为 PDF」（手机上在打印预览里点分享 → 存储到「文件」）。电脑上的 Chrome 请在「更多设置」里关掉「页眉和页脚」，以免多出网址。")
          : tr("正在排版…")}
      </div>
      {/* 先按普通网页排好（看不见），再交给 paged.js 分页 */}
      {state && !paged && (
        <div ref={source} className="print-doc print-source" aria-hidden>
          <ReactMarkdown
            remarkPlugins={[remarkGfm, [remarkMath, { singleDollarTextMath: true }]]}
            rehypePlugins={[[rehypeKatex, { throwOnError: false, strict: "ignore", trust: false, output: "htmlAndMathml" }], rehypeListNumbers]}
            components={components}
            urlTransform={(url) => (url.startsWith("blob:") ? url : defaultUrlTransform(url))}
          >
            {state.md}
          </ReactMarkdown>
        </div>
      )}
      <div ref={pages} className="print-pages" />
    </div>
  );
}
