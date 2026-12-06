// HTML 预览：助理生成的 .html 文件、回答里的 ```html 代码块直接显示成网页；SVG 显示成图片。
// 网页放在沙盒 iframe 里，加载服务器的外壳页 /api/preview（它自带 CSP sandbox，不受主页面 CSP 限制），
// 再用 postMessage 把 HTML 发进去：页面里的脚本、外部库能跑，但处在一个独立的空白来源里，
// 读不到本站的 cookie、localStorage（登录令牌）和接口，也改不了外面的页面。
// 不用 srcdoc：srcdoc 的页面继承主页面的 CSP（只允许本站脚本），模型生成的页面脚本跑不了。
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Download, Maximize2, X } from "lucide-react";
import { t } from "../lib/i18n";

const SANDBOX = "allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox";

export const isHtmlFile = (name: string) => /\.html?$/i.test(name);
/// 代码块看起来是一整个网页（或者语言标的是 html）
export const looksLikeHtml = (code: string, lang?: string) =>
  /^(html|htm|xhtml)$/i.test(lang ?? "") || (!lang && /^\s*(<!doctype html|<html[\s>])/i.test(code));

export const isSvgFile = (name: string) => /\.svg$/i.test(name);
/// 代码块是一张 SVG 图
export const looksLikeSvg = (code: string, lang?: string) =>
  (/^svg$/i.test(lang ?? "") || (!lang || /^xml$/i.test(lang ?? ""))) && /^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(code);

/// SVG 当图片显示（<img> 里的 SVG 不运行脚本、不加载外部资源）
export function SvgImage({ svg, title }: { svg: string; title: string }) {
  const src = useMemo(() => URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" })), [svg]);
  useEffect(() => () => URL.revokeObjectURL(src), [src]);
  return <div className="svg-preview"><img src={src} alt={title} /></div>;
}

/// 全屏看 SVG：包成一个居中的网页（在沙盒外壳页里显示）
export const svgPage = (svg: string) =>
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;height:100%}body{display:grid;place-items:center;background:#fff}svg{max-width:100vw;max-height:100vh;width:auto;height:auto}</style>${svg}`;

export function HtmlFrame({ html, title, height = 420 }: { html: string; title: string; height?: number | string }) {
  // 外壳页只接一次内容（document.write 之后监听就没了），内容变了换一个新的 iframe
  return <ShellFrame key={html} html={html} title={title} height={height} />;
}

/// 没有适配手机的页面按这个宽度排版（和存到笔记时的截图一样）
const DESKTOP_WIDTH = 1024;
/// 页面自己声明了适配手机（viewport 写了 width=device-width）
export const isResponsive = (html: string) => /<meta[^>]+name\s*=\s*["']?viewport["']?[^>]*width\s*=\s*device-width/i.test(html) || /<meta[^>]+width\s*=\s*device-width[^>]*name\s*=\s*["']?viewport/i.test(html);

function ShellFrame({ html, title, height }: { html: string; title: string; height: number | string }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const box = useRef<HTMLDivElement>(null);
  // 框比电脑窄（手机）时：没适配手机的页面按电脑宽度排版再缩小显示，和手机浏览器打开普通网页一样，
  // 不然为电脑设计的页面（固定宽度的面板 + 3D 画布）挤在窄框里，内容被挤掉或盖住
  const responsive = useMemo(() => isResponsive(html), [html]);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el || responsive) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [responsive]);
  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      const w = ref.current?.contentWindow;
      if (!w || e.source !== w || (e.data as { type?: string })?.type !== "ardelva-preview-ready") return;
      w.postMessage({ type: "ardelva-preview", html }, "*"); // 外壳页是空白来源，只能用 "*"；发给的是这个 iframe 本身
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [html]);
  const k = !responsive && size && size.w > 0 && size.w < DESKTOP_WIDTH ? size.w / DESKTOP_WIDTH : 1;
  const style = k < 1 && size
    ? { position: "absolute" as const, left: 0, top: 0, width: DESKTOP_WIDTH, height: size.h / k, transform: `scale(${k})`, transformOrigin: "0 0" }
    : { width: "100%", height: "100%" };
  return (
    <div ref={box} className="html-frame-box" style={{ height }}>
      {/* 尺寸量出来之前先不加载：页面脚本一开始就按窗口大小建画布 */}
      {(responsive || size) && <iframe ref={ref} className="html-frame" title={title} sandbox={SANDBOX} referrerPolicy="no-referrer" src="/api/preview" style={style} />}
    </div>
  );
}

/// 全屏查看
export function HtmlViewer({ html, title, onClose, onDownload }: { html: string; title: string; onClose: () => void; onDownload?: () => void }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return createPortal(
    <div className="html-viewer" role="dialog" aria-modal="true" aria-label={title}>
      <div className="html-viewer-head">
        <span className="title">{title}</span>
        {onDownload && <button className="btn ghost sm" onClick={onDownload}><Download size={14} />{t("下载")}</button>}
        <button className="icon-btn" onClick={onClose} aria-label={t("关闭")}><X size={18} /></button>
      </div>
      <HtmlFrame html={html} title={title} height="100%" />
    </div>,
    document.body,
  );
}

/// 对话里的网页预览：上面是缩小的页面，点「全屏」放大
export function HtmlCard({ load, title, onDownload, onEdit }: { load: () => Promise<string>; title: string; onDownload?: () => void; onEdit?: () => void }) {
  const [html, setHtml] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [full, setFull] = useState(false);
  useEffect(() => {
    let live = true;
    load().then((h) => live && setHtml(h)).catch((e) => live && setErr(String(e?.message ?? e)));
    return () => { live = false; };
  }, [load]);
  if (err) return <div className="html-card error-text">{t("网页预览加载失败：{error}", { error: err })}</div>;
  return (
    <div className="html-card">
      <div className="html-card-head">
        <span>{onEdit ? title : t("网页预览")}</span>
        <span>
          {onEdit && <button className="md-code-copy" onClick={onEdit}>{t("编辑链接")}</button>}
          <button className="md-code-copy" onClick={() => setFull(true)} disabled={!html}><Maximize2 size={13} /> {t("全屏")}</button>
        </span>
      </div>
      {html === null ? <div className="html-card-loading">{t("正在加载…")}</div> : <HtmlFrame html={html} title={title} />}
      {full && html !== null && <HtmlViewer html={html} title={title} onClose={() => setFull(false)} onDownload={onDownload} />}
    </div>
  );
}

/// 笔记里的 ```html / ```svg 代码块：光标不在里面时显示预览，「编辑代码」进入原文
export function CodePreviewCard({ code, svg, onEdit }: { code: string; svg: boolean; onEdit: () => void }) {
  const [full, setFull] = useState(false);
  const title = svg ? t("SVG 预览") : t("网页预览");
  return (
    <div className="html-card">
      <div className="html-card-head">
        <span>{title}</span>
        <span>
          <button className="md-code-copy" onClick={onEdit}>{t("编辑代码")}</button>
          <button className="md-code-copy" onClick={() => setFull(true)}><Maximize2 size={13} /> {t("全屏")}</button>
        </span>
      </div>
      {svg ? <SvgImage svg={code} title={title} /> : <HtmlFrame html={code} title={title} />}
      {full && <HtmlViewer html={svg ? svgPage(code) : code} title={title} onClose={() => setFull(false)} />}
    </div>
  );
}
