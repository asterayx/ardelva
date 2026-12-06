// HTML 预览：助理生成的 .html 文件、回答里的 ```html 代码块直接显示成网页。
// 放在沙盒 iframe 里（srcdoc，不给 allow-same-origin）：页面里的脚本能跑，但处在一个独立的空白来源里，
// 读不到本站的 cookie、localStorage（登录令牌）和接口，也改不了外面的页面。
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Download, Maximize2, X } from "lucide-react";

const SANDBOX = "allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox";

export const isHtmlFile = (name: string) => /\.html?$/i.test(name);
/// 代码块看起来是一整个网页（或者语言标的是 html）
export const looksLikeHtml = (code: string, lang?: string) =>
  /^(html|htm|xhtml)$/i.test(lang ?? "") || (!lang && /^\s*(<!doctype html|<html[\s>])/i.test(code));

export function HtmlFrame({ html, title, height = 420 }: { html: string; title: string; height?: number | string }) {
  return <iframe className="html-frame" title={title} sandbox={SANDBOX} referrerPolicy="no-referrer" srcDoc={html} style={{ height }} />;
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
        {onDownload && <button className="btn ghost sm" onClick={onDownload}><Download size={14} />下载</button>}
        <button className="icon-btn" onClick={onClose} aria-label="关闭"><X size={18} /></button>
      </div>
      <HtmlFrame html={html} title={title} height="100%" />
    </div>,
    document.body,
  );
}

/// 对话里的网页预览：上面是缩小的页面，点「全屏」放大
export function HtmlCard({ load, title, onDownload }: { load: () => Promise<string>; title: string; onDownload?: () => void }) {
  const [html, setHtml] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [full, setFull] = useState(false);
  useEffect(() => {
    let live = true;
    load().then((h) => live && setHtml(h)).catch((e) => live && setErr(String(e?.message ?? e)));
    return () => { live = false; };
  }, [load]);
  if (err) return <div className="html-card error-text">网页预览加载失败：{err}</div>;
  return (
    <div className="html-card">
      <div className="html-card-head">
        <span>网页预览</span>
        <button className="md-code-copy" onClick={() => setFull(true)} disabled={!html}><Maximize2 size={13} /> 全屏</button>
      </div>
      {html === null ? <div className="html-card-loading">正在加载…</div> : <HtmlFrame html={html} title={title} />}
      {full && html !== null && <HtmlViewer html={html} title={title} onClose={() => setFull(false)} onDownload={onDownload} />}
    </div>
  );
}
