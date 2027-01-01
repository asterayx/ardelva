// iOS App 内置的 Markdown 阅读器：对话回复、修改预览等只读内容用网页同一套渲染（react-markdown + KaTeX + Shiki）。
// App 用 WKWebView 加载这页（不联网，文件在 App 里），调 window.ardelva.render(text) 显示内容
import "katex/dist/katex.min.css";
import "../styles.css";
import "./embed.css";
import { useLayoutEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { initI18n, lang } from "../lib/i18n";
import { Markdown, MarkdownFiles, MarkdownHost } from "../markdown/Markdown";
import type { NamedFile } from "../lib/chatFiles";
import { tableHost, useTablesVersion } from "../lib/tables";
import { applyLook, interceptLinks, post, reportHeight, type Look } from "./bridge";
import { apiReply, installFetchShim } from "./apiBridge";

// 回复里的 ```view 块：和网页一样画图。取数的 /api/tables/view 交给 App 转给服务器；「打开表格」交给 App
installFetchShim();
tableHost.open = (href) => post("nav", { href });

const host = {
  alwaysWrapCode: true,
  copy: (text: string) => post("copy", { text }),
  fullscreen: (html: string, title: string) => post("fullscreen", { html, title }),
  // 回复里的 [[笔记]]：交给 App 打开
  openNote: (target: string) => post("nav", { href: `/notes/link?target=${encodeURIComponent(target)}` }),
};

/// 对话里的文件（App 给的）：回复里写到文件名的链接交给 App 打开；.md 文件里引用的图在原位显示。
/// ready：图片已经下载到设备上，能从 /chat-file/<id>/<文件名> 读到
type AppFile = NamedFile & { ready?: boolean };
let setFiles: (f: AppFile[]) => void = () => undefined;
let pendingFiles: AppFile[] = [];

let wideKey = "";
let setText: (t: string) => void = () => undefined;
let pending: string | null = null;

function Reader() {
  const [text, set] = useState(pending ?? "");
  const [files, updateFiles] = useState(pendingFiles);
  setText = set;
  setFiles = updateFiles;
  const chat = useMemo(() => ({
    files,
    open: (f: NamedFile) => post("file", { id: f.id }),
    image: (f: NamedFile, alt: string) => (f as AppFile).ready
      ? <img src={`/chat-file/${f.id}/${encodeURIComponent(f.filename)}`} alt={alt || f.filename} />
      : <span className="md-image-missing">{alt || f.filename}</span>,
  }), [files]);
  useLayoutEffect(() => { forceHeight(); reportWide(); }, [text]);
  return <MarkdownHost.Provider value={host}><MarkdownFiles.Provider value={chat}><Markdown text={text} /></MarkdownFiles.Provider></MarkdownHost.Provider>;
}

const el = document.getElementById("root")!;
const forceHeight = reportHeight(el);
const mount = () => createRoot(el).render(<Reader />);
if (lang === "en") void initI18n().then(mount);
else mount();
interceptLinks();

/// App 的原生视图不让网页接收触摸（长按菜单是原生的），点按由 App 转过来：点到按钮、链接就触发它
function tap(x: number, y: number): boolean {
  const target = document.elementFromPoint(x, y)?.closest?.("a[href], button, summary, label, input") as HTMLElement | null;
  if (!target) return false;
  target.click();
  return true;
}

/// 宽表格横着滚：手机上网页收不到触摸，手指横向拖动由 App 转过来。
/// 先把「哪几块能横着滚」告诉 App（wide），App 只在这些地方接管横向拖动，别处照常上下滚动
function reportWide() {
  const rects = [...document.querySelectorAll<HTMLElement>(".md-table")]
    .filter((t) => t.scrollWidth > t.clientWidth + 1)
    .map((t) => { const r = t.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]; });
  const key = JSON.stringify(rects);
  if (key === wideKey) return;
  wideKey = key;
  post("wide", { rects });
}
new ResizeObserver(reportWide).observe(el);

let glide = 0;
const tableAt = (x: number, y: number) => document.elementFromPoint(x, y)?.closest?.(".md-table") as HTMLElement | null;

/// 手指横向移动了 dx：表格跟着走
function pan(x: number, y: number, dx: number): boolean {
  cancelAnimationFrame(glide);
  const t = tableAt(x, y);
  if (!t) return false;
  t.scrollLeft -= dx;
  return true;
}

/// 松手时的速度 v（点/秒）：再滑一小段慢慢停下
function fling(x: number, y: number, v: number): boolean {
  cancelAnimationFrame(glide);
  const t = tableAt(x, y);
  if (!t) return false;
  // 首帧时间戳可能早于松手时间。累计小数位移，不能把取整后不变的 scrollLeft 当成滚到了边界。
  let speed = -v, last = performance.now(), position = t.scrollLeft;
  const step = (now: number) => {
    const dt = Math.min(now - last, 48);
    if (dt > 0) {
      last = now;
      position += speed * dt / 1000;
      t.scrollLeft = position;
      speed *= Math.pow(0.996, dt);
    }
    const canScroll = speed > 0 ? position < t.scrollWidth - t.clientWidth : position > 0;
    if (Math.abs(speed) > 12 && canScroll) glide = requestAnimationFrame(step);
  };
  if (Math.abs(speed) > 60) glide = requestAnimationFrame(step);
  return true;
}

Object.assign(window, {
  ardelva: {
    render: (text: string) => { pending = text; wideKey = ""; setText(text); },
    files: (f: AppFile[]) => { pendingFiles = f; setFiles(f); },
    look: (l: Look) => applyLook(l),
    tap,
    pan,
    fling,
    apiReply,
    /// 服务器上的表格变了（App 收到 tables_changed）：图重新取数
    changed: (tableId: string | null) => useTablesVersion.getState().bump(tableId),
  },
});
post("ready");
