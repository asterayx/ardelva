import { DataView } from "../views/DataView";
import { createContext, isValidElement, memo, useContext, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
// 中文里 **加粗** 紧挨着引号、括号等标点时也能识别（CommonMark 原规则会把星号原样显示）
import remarkCjkFriendly from "remark-cjk-friendly";
import { useCopyFeedback } from "../lib/useCopyFeedback";
import { Check, Copy, Maximize2, NotebookPen, WrapText } from "lucide-react";
import { HtmlFrame, HtmlViewer, InlineSvgFigure, SvgImage, looksLikeHtml, looksLikeSvg, svgPage } from "../ui/HtmlPreview";
import { ClipContext } from "../lib/clipContext";
import { clipCode, clipLabel, defaultClipName } from "../lib/clip";
import { SaveToNote } from "../ui/notes/SaveToNote";
import { preprocessMath } from "./math";
import { splitBlocksIncremental, type IncrementalSplitState } from "./split";
import { highlight, cachedHighlight } from "./highlight";
import { rehypeListNumbers } from "./listNumbers";
import { rehypeTableCells } from "./tableCells";
import { remarkSafeHtml } from "./safeHtml";
import { remarkCjkAutolink } from "./cjkAutolink";
import { NOTE_HREF, remarkWikiLinks } from "./wikilinks";
import { linkKind } from "./links";
import { renderMermaid } from "./mermaid";
import { extractSvgDimensions, normalizeSvgSource, safeMediaHref, type SafeAlign } from "../../src/notes/safeHtml";
import { FILE_HREF, fileHref, fileRef, findFile, isImageFile, type NamedFile } from "../lib/chatFiles";
import { tableHost } from "../lib/tables";
import { openNoteLink } from "../ui/notes/openNoteLink";
import { t } from "../lib/i18n";

/// 嵌在 App 里（iOS 的 WKWebView）时由宿主接管复制和全屏预览：网页的剪贴板、全屏浮层在那里用不了
/// view 块在网页和 App 阅读器中使用同一个入口


/// openNote：点了回复里的 [[笔记]]（App 里交给 App 打开；不给就由网页自己打开）
/// App 阅读器和编辑器的样式强制换行。网页也会提供笔记链接处理，仍需允许切换换行。
export const MarkdownHost = createContext<{ /** 完整文档的阅读（不是对话里的回复）：长表格不折叠，页面查找、全选复制能覆盖全部行 */ fullTables?: boolean; alwaysWrapCode?: boolean; image?:(alt:string)=>ReactNode; view?:(source:string)=>ReactNode; copy?: (text: string) => void; fullscreen?: (html: string, title: string) => void; openNote?: (target: string) => void } | null>(null);

/// 对话里的文件：回复和 .md 文件里写到的文件名在这里找。open 打开它；image 把图片显示在原位
export const MarkdownFiles = createContext<{ files: readonly NamedFile[]; open: (f: NamedFile & { remoteKey?: string | null }) => void; image: (f: NamedFile, alt: string) => ReactNode; inlinePreview?: boolean } | null>(null);

/// Markdown 渲染：GFM（表格、任务列表、删除线、自动链接）+ 公式（KaTeX）+ 代码高亮（Shiki，按需加载）+ [[笔记]] 链接 + 白名单安全 HTML/SVG。
/// 仅放行 safeHtml.ts 定义的安全标签，SVG 始终经 <img> 隔离渲染，不执行脚本。
// 公式渲染（KaTeX，约 75 kB gzip）只在正文里真的有公式时才下载；大多数对话用不到。
// 下载完之前公式先按原样显示，完成后重画一次
type RehypePlugin = typeof import("rehype-katex").default;
let katex: RehypePlugin | null = null;
let katexLoading: Promise<void> | null = null;
const KATEX_OPTIONS = { throwOnError: false, strict: "ignore", trust: false, output: "htmlAndMathml" } as const;
function useKatex(need: boolean): RehypePlugin | null {
  const [, bump] = useState(0);
  useEffect(() => {
    if (!need || katex) return;
    let live = true;
    katexLoading ??= Promise.all([import("rehype-katex"), import("katex/dist/katex.min.css")])
      .then(([m]) => { katex = m.default; }, () => { katexLoading = null; });
    void katexLoading.then(() => { if (live && katex) bump((n) => n + 1); });
    return () => { live = false; };
  }, [need]);
  return need ? katex : null;
}

export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  const cache = useRef<IncrementalSplitState | null>(null);
  const split = useMemo(() => {
    const next = splitBlocksIncremental(cache.current, text, preprocessMath);
    cache.current = next;
    return next;
  }, [text]);
  const math = useKatex(split.hasMath);
  // 切成各自渲染的几段：流式输出时每帧只有最后一段的文字在变，前面各段的解析和 React 对比都跳过。
  // 各段直接并排放在同一个 .md 里（没有包一层），页面结构和整篇渲染时一样
  return (
    <div className={`md ${className ?? ""}`}>
      {split.blocks.map((block, i) => <Block key={i} text={block} math={math} />)}
    </div>
  );
});

const REMARK = [remarkGfm, remarkCjkAutolink, remarkCjkFriendly, [remarkMath, { singleDollarTextMath: true }], remarkWikiLinks, remarkSafeHtml] as NonNullable<Parameters<typeof ReactMarkdown>[0]["remarkPlugins"]>;
const REHYPE_PLAIN = [rehypeListNumbers, rehypeTableCells] as NonNullable<Parameters<typeof ReactMarkdown>[0]["rehypePlugins"]>;

const Block = memo(function Block({ text, math }: { text: string; math: RehypePlugin | null }) {
  const rehype = useMemo(() => (math ? [[math, KATEX_OPTIONS], rehypeListNumbers, rehypeTableCells] : REHYPE_PLAIN) as typeof REHYPE_PLAIN, [math]);
  return <ReactMarkdown remarkPlugins={REMARK} rehypePlugins={rehype} components={components} urlTransform={keepFileLinks}>{text}</ReactMarkdown>;
});

/// sandbox:/…/报告.pdf 这类地址默认会被去掉：留下文件名，好找到对话里的那个文件；同时保留安全的 data:image base64 图片
const keepFileLinks = (url: string) => {
  const name = /^(sandbox|file|attachment):/i.test(url) ? fileRef(url) : null;
  if (name) return fileHref(name);
  if (/^data:image\//i.test(url.trim())) return safeMediaHref(url) ?? "";
  return defaultUrlTransform(url);
};

function InlineSvgSpan({ svg, title }: { svg: string; title?: string }) {
  const normalized = useMemo(() => normalizeSvgSource(svg) ?? svg, [svg]);
  const dims = useMemo(() => extractSvgDimensions(normalized), [normalized]);
  const src = useMemo(() => URL.createObjectURL(new Blob([normalized], { type: "image/svg+xml" })), [normalized]);
  useEffect(() => () => URL.revokeObjectURL(src), [src]);
  const style = dims.fluid
    ? { width: dims.viewBoxWidth ? `${Math.min(Math.round(dims.viewBoxWidth), 960)}px` : "100%", maxWidth: "100%", height: "auto" }
    : undefined;
  return (
    <span className="md-svg-inline">
      <img src={src} alt={title || t("SVG 图")} width={dims.width ?? undefined} height={dims.height ?? undefined} style={style} />
    </span>
  );
}

const components: Components = {
  a: ({ href, children }) => {
    if (href?.startsWith(NOTE_HREF)) return <NoteLink target={decodeURIComponent(href.slice(NOTE_HREF.length))}>{children}</NoteLink>;
    const file = fileRef(href, typeof location === "undefined" ? undefined : location.origin);
    if (file) return <FileLink name={file}>{children}</FileLink>;
    const link = linkKind(href, typeof location === "undefined" ? undefined : location.origin);
    // 没有地址的链接（空、#、被去掉的自定义协议）点了只会把当前对话再打开一遍：显示成普通文字
    if (link.kind === "none") return <span>{children}</span>;
    // 站内表格在应用里打开（App 里交给 App），和工具卡片上的「打开表格」一样
    if (link.kind === "table") return <a href={link.href} onClick={(e) => { e.preventDefault(); tableHost.open(link.href); }}>{children}</a>;
    if (link.kind === "note") return <NoteLink target={link.target}>{children}</NoteLink>;
    return <a href={href} target="_blank" rel="noopener noreferrer nofollow">{children}</a>;
  },
  figure: ({ node: _node, children, ...rest }) => {
    const props = rest as Record<string, unknown>;
    const svg = typeof props["data-safe-svg"] === "string" ? props["data-safe-svg"] : null;
    if (svg) {
      return (
        <InlineSvgFigure
          svg={svg}
          title={typeof props["data-title"] === "string" ? props["data-title"] : undefined}
          caption={typeof props["data-caption"] === "string" ? props["data-caption"] : undefined}
          align={(typeof props["data-align"] === "string" ? props["data-align"] : null) as SafeAlign | null}
        />
      );
    }
    return <figure {...rest}>{children}</figure>;
  },
  span: ({ node: _node, children, ...rest }) => {
    const props = rest as Record<string, unknown>;
    const svg = typeof props["data-safe-svg"] === "string" ? props["data-safe-svg"] : null;
    if (svg) {
      return <InlineSvgSpan svg={svg} title={typeof props["data-title"] === "string" ? props["data-title"] : undefined} />;
    }
    return <span {...rest}>{children}</span>;
  },
  table: ({ children, className, node }) => <MdTable className={className} rows={Number(node?.properties?.dataRows ?? 0)}>{children}</MdTable>,
  tbody: ({ children }) => <MdTableBody>{children}</MdTableBody>,
  img: ({ src, alt, width, height }) => (typeof src === "string" ? <MdImage src={src} alt={alt ?? ""} width={width} height={height} /> : null),
  // 代码块：```围起来的（无论有没有语言、几行）。直接取子元素 <code> 的 class 和内容
  pre: ({ children }) => {
    const el = (Array.isArray(children) ? children[0] : children) as ReactElement<{ className?: string; children?: ReactNode }>;
    if (!isValidElement(el)) return <pre>{children}</pre>;
    const lang = /language-([\w+#.-]+)/.exec(el.props.className ?? "")?.[1];
    // 声明式数据视图：配置校验后才取数
    if (lang === "view") return <MarkdownDataView source={String(el.props.children ?? "")} />;
    return <CodeBlock code={String(el.props.children ?? "").replace(/\n$/, "")} lang={lang} />;
  },
  code: ({ children }) => <code className="md-inline-code">{children}</code>,
  // 任务列表的勾选框（只读）：读屏软件要有名字，待办文字紧跟在后面
  input: ({ node: _node, ...props }) => props.type === "checkbox" ? <input {...props} aria-label={t("完成")} /> : <input {...props} />,
};

/// 表格。行多的（超过 TABLE_FOLD 行）先只显示前 TABLE_FIRST 行，下面一个按钮接着显示：
/// 几百行的表格全画出来又长又慢，多数时候看前面一段就够了。列怎么排见 tableCells.ts
const TABLE_FOLD = 50, TABLE_FIRST = 30, TABLE_STEP = 500;
const TableRows = createContext(Infinity);

function MdTable({ children, className, rows }: { children: ReactNode; className?: string; rows: number }) {
  const [shown, setShown] = useState(TABLE_FIRST);
  const full = useContext(MarkdownHost)?.fullTables;
  const folded = !full && rows > TABLE_FOLD && shown < rows;
  const rest = rows - shown;
  return (
    <div className="md-table">
      <table className={className}><TableRows.Provider value={folded ? shown : Infinity}>{children}</TableRows.Provider></table>
      {folded && (
        <button type="button" className="md-table-more" onClick={() => setShown(rest > TABLE_STEP ? shown + TABLE_STEP : rows)}>
          {rest > TABLE_STEP ? t("再显示 {n} 行（共 {total} 行）", { n: TABLE_STEP, total: rows }) : t("显示全部 {n} 行", { n: rows })}
        </button>
      )}
    </div>
  );
}

function MdTableBody({ children }: { children?: ReactNode }) {
  const limit = useContext(TableRows);
  const rows = limit === Infinity ? children : (Array.isArray(children) ? children : [children]).filter(isValidElement).slice(0, limit);
  return <tbody>{rows}</tbody>;
}

function MarkdownDataView({ source }: { source: string }) {
  const host = useContext(MarkdownHost);
  if (host?.view) return <>{host.view(source)}</>;
  return <DataView source={source} delay={400} copy={text => host?.copy ? host.copy(text) : navigator.clipboard.writeText(text)} />;
}

/// 指向对话里某个文件的链接：点了打开它；没有这个文件但指向 .md 时按知识库笔记打开
function FileLink({ name, children }: { name: string; children?: ReactNode }) {
  const host = useContext(MarkdownFiles);
  const file = host && findFile(name, host.files);
  if (file) {
    return <a className="md-filelink" href={FILE_HREF + encodeURIComponent(name)} title={file.filename}
      onClick={(e) => { e.preventDefault(); host.open(file); }}>{children}</a>;
  }
  if (/\.md$/i.test(name)) return <NoteLink target={name.replace(/\.md$/i, "")}>{children}</NoteLink>;
  return <span>{children}</span>;
}

/// [[笔记]]：点了打开那篇（App 里交给 App）
function NoteLink({ target, children }: { target: string; children?: ReactNode }) {
  const host = useContext(MarkdownHost);
  return (
    <a className="md-notelink" href={NOTE_HREF + encodeURIComponent(target)} title={target}
      onClick={(e) => { e.preventDefault(); if(target.startsWith("org:"))void openNoteLink(target); else if (host?.openNote) host.openNote(target); else void openNoteLink(target); }}>
      {children}
    </a>
  );
}

/// 站内图片直接显示；外站图片点一下才加载。回复里的内容可能被网页、邮件里的指令左右，
/// 外站图片地址能把对话内容带出去（![](https://x/?q=…) 一显示就发出请求）
function MdImage({ src, alt, width, height }: { src: string; alt: string; width?: string | number; height?: string | number }) {
  const [show, setShow] = useState(false);
  const image=useContext(MarkdownHost)?.image;
  const local = useContext(MarkdownFiles);
  if(image)return image(alt);
  // 对话里生成的图（![说明](图1.svg)）显示在原位；还没有这张图时只显示说明文字
  const name = fileRef(src, typeof location === "undefined" ? undefined : location.origin);
  if (name) {
    const file = local && isImageFile(name) ? findFile(name, local.files) : undefined;
    return file ? <>{local!.image(file, alt)}</> : <span className="md-image-missing">{alt || name}</span>;
  }
  let host = "";
  try {
    const u = new URL(src, location.href);
    if (u.origin !== location.origin && u.protocol !== "data:" && u.protocol !== "blob:") host = u.hostname;
  } catch { return null; }
  const style = width || height ? { ...(width ? { width: typeof width === "number" ? `${width}px` : width } : {}), ...(height ? { height: typeof height === "number" ? `${height}px` : height } : {}) } : undefined;
  if (!host || show) return <img src={src} alt={alt} style={style} loading="lazy" referrerPolicy="no-referrer" />;
  return (
    <button type="button" className="md-image-blocked" onClick={() => setShow(true)} title={src}>
      {t("加载外部图片")}{alt ? `「${alt}」` : ""} · {host}
    </button>
  );
}

function MermaidPreview({ code }: { code: string }) {
  const [svg, setSvg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setErr(null);
    const timer = setTimeout(() => {
      renderMermaid(code)
        .then((out) => { if (live) { setSvg(out); setErr(null); } })
        .catch((e) => { if (live) { setErr(e instanceof Error ? e.message.split("\n")[0] : String(e)); } });
    }, 320);
    return () => { live = false; clearTimeout(timer); };
  }, [code]);
  if (err && !svg) return <div className="cm-mermaid error">{t("Mermaid 图有错误：{error}", { error: err })}</div>;
  if (!svg) return <div className="cm-mermaid">{t("正在绘制图表…")}</div>;
  return <div className="cm-mermaid" dangerouslySetInnerHTML={{ __html: svg }} />;
}

function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  const [html, setHtml] = useState<string | null>(() => cachedHighlight(code, lang));
  const { result, copy } = useCopyFeedback();
  const [wrap, setWrap] = useState(false);
  // 网页 / SVG / Mermaid 代码：可以切到「预览」直接看效果
  const mermaid = lang?.toLowerCase() === "mermaid";
  const svg = !mermaid && !looksLikeHtml(code, lang) && looksLikeSvg(code, lang);
  const page = svg || looksLikeHtml(code, lang);
  const previewable = page || mermaid;
  const [view, setView] = useState<"code" | "preview">(mermaid ? "preview" : "code");
  const [full, setFull] = useState(false);
  // 对话里：这个代码块可以单独存到笔记（代码存成附件，网页 / SVG 带预览截图）
  const convId = useContext(ClipContext);
  const [clipping, setClipping] = useState(false);
  const kind = svg ? "svg" : page ? "html" : "code";
  const host = useContext(MarkdownHost);

  useEffect(() => {
    let live = true;
    const hit = cachedHighlight(code, lang);
    if (hit) { setHtml(hit); return; }
    // 代码内容变了且未命中缓存：立刻切回最新纯文本，避免流式输出时画面卡死在旧的高亮 HTML 上
    setHtml(null);
    // 流式输出时代码还在变化：稍等一下再高亮，避免每个字都重新高亮
    const t = setTimeout(() => {
      highlight(code, lang).then((h) => { if (live) setHtml(h); }).catch(() => { /* 不认识的语言：保持纯文本 */ });
    }, 120);
    return () => { live = false; clearTimeout(t); };
  }, [code, lang]);

  return (
    <div className={wrap ? "md-code wrap" : "md-code"}>
      <div className="md-code-head">
        {previewable
          ? <span className="md-code-tabs">
              <button type="button" className={view === "code" ? "on" : ""} onClick={() => setView("code")}>{mermaid ? "Mermaid" : lang ? displayLang(lang) : svg ? "SVG" : "HTML"}</button>
              <button type="button" className={view === "preview" ? "on" : ""} onClick={() => setView("preview")}>{t("预览")}</button>
            </span>
          : <span>{lang ? displayLang(lang) : t("代码")}</span>}
        <span className="md-code-actions">
          {!host?.alwaysWrapCode && view === "code" && <button type="button" className="md-code-copy" aria-pressed={wrap}
            onClick={() => setWrap(!wrap)} title={t("代码自动换行")} aria-label={t("代码自动换行")}><WrapText size={15} /></button>}
          {page && <button type="button" className="md-code-copy" onClick={() => host?.fullscreen ? host.fullscreen(svg ? svgPage(code) : code, svg ? t("SVG 预览") : t("网页预览")) : setFull(true)} aria-label={t("全屏预览")}><Maximize2 size={13} /> {t("全屏")}</button>}
          {convId && <button type="button" className="md-code-copy" onClick={() => setClipping(true)} aria-label={t("存到笔记")}><NotebookPen size={13} /> {t("存到笔记")}</button>}
          <button type="button" className="md-code-copy" onClick={() => void copy(code, host?.copy)} aria-label={t("复制代码")}>
            {result === "copied" ? <><Check size={13} /> {t("已复制")}</> : <><Copy size={13} /> {t("复制")}</>}
          </button>
        </span>
      </div>
      {result === "failed" && <div role="status" className="copy-status failed">{t("复制失败，请手动复制")}</div>}
      {previewable && view === "preview"
        ? mermaid ? <MermaidPreview code={code} /> : svg ? <SvgImage svg={code} title={t("SVG 预览")} /> : <HtmlFrame html={code} title={t("网页预览")} />
        : html
          ? <div className="md-code-body" dangerouslySetInnerHTML={{ __html: html }} />
          : <pre className="md-code-body"><code>{code}</code></pre>}
      {clipping && convId && <SaveToNote convId={convId} defaultTitle={defaultClipName(code, kind)} onClose={() => setClipping(false)}
        clip={{ note: clipLabel(kind), build: (name) => clipCode(code, lang, kind, name) }} />}
      {full && <HtmlViewer html={svg ? svgPage(code) : code} title={svg ? t("SVG 预览") : t("网页预览")} onClose={() => setFull(false)} />}
    </div>
  );
}

function displayLang(l: string): ReactNode {
  const map: Record<string, string> = {
    js: "JavaScript", javascript: "JavaScript", ts: "TypeScript", typescript: "TypeScript", tsx: "TSX", jsx: "JSX",
    py: "Python", python: "Python", sh: "Shell", bash: "Bash", zsh: "Zsh", shell: "Shell", swift: "Swift",
    json: "JSON", yaml: "YAML", yml: "YAML", html: "HTML", css: "CSS", sql: "SQL", go: "Go", rust: "Rust", rs: "Rust",
    java: "Java", kotlin: "Kotlin", c: "C", cpp: "C++", "c++": "C++", csharp: "C#", cs: "C#", md: "Markdown",
    markdown: "Markdown", text: "文本", plaintext: "文本", diff: "Diff", toml: "TOML", xml: "XML", ruby: "Ruby", php: "PHP",
  };
  const name = map[l.toLowerCase()];
  return name ? t(name) : l;
}
