// iOS App 内置的 Markdown 阅读器：对话回复、修改预览等只读内容用网页同一套渲染（react-markdown + KaTeX + Shiki）。
// App 用 WKWebView 加载这页（不联网，文件在 App 里），调 window.ardelva.render(text) 显示内容
import "katex/dist/katex.min.css";
import "../styles.css";
import "./embed.css";
import { useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { createElement } from "react";
import { Markdown, MarkdownHost, chartBlock } from "../markdown/Markdown";
import { ChartBlock } from "../ui/Chart";
import { tableHost, useTablesVersion } from "../lib/tables";
import { applyLook, interceptLinks, post, reportHeight, type Look } from "./bridge";
import { apiReply, installFetchShim } from "./apiBridge";

// 回复里的 ```chart 块：和网页一样画图。取数的 /api/tables/chart 交给 App 转给服务器；「打开表格」交给 App
installFetchShim();
chartBlock.render = (source) => createElement(ChartBlock, { source, delay: 400, copy: true });
tableHost.open = (href) => post("nav", { href });

const host = {
  copy: (text: string) => post("copy", { text }),
  fullscreen: (html: string, title: string) => post("fullscreen", { html, title }),
  // 回复里的 [[笔记]]：交给 App 打开
  openNote: (target: string) => post("nav", { href: `/notes/link?target=${encodeURIComponent(target)}` }),
};

let setText: (t: string) => void = () => undefined;
let pending: string | null = null;

function Reader() {
  const [text, set] = useState(pending ?? "");
  setText = set;
  useLayoutEffect(() => forceHeight(), [text]);
  return <MarkdownHost.Provider value={host}><Markdown text={text} /></MarkdownHost.Provider>;
}

const el = document.getElementById("root")!;
const forceHeight = reportHeight(el);
createRoot(el).render(<Reader />);
interceptLinks();

/// App 的原生视图不让网页接收触摸（长按菜单是原生的），点按由 App 转过来：点到按钮、链接就触发它
function tap(x: number, y: number): boolean {
  const target = document.elementFromPoint(x, y)?.closest?.("a[href], button, summary, label, input") as HTMLElement | null;
  if (!target) return false;
  target.click();
  return true;
}

Object.assign(window, {
  ardelva: {
    render: (text: string) => { pending = text; setText(text); },
    look: (l: Look) => applyLook(l),
    tap,
    apiReply,
    /// 服务器上的表格变了（App 收到 tables_changed）：图重新取数
    changed: (tableId: string | null) => useTablesVersion.getState().bump(tableId),
  },
});
post("ready");
