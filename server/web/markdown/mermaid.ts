// Mermaid 图表渲染（聊天 Markdown、笔记编辑预览、PDF 导出与链接分享阅读页共用），按需懒加载 mermaid 库。
import { prepareMermaidPrintSvg, svgToDataUrl } from "../../src/notes/safeHtml";

const MERMAID_IMG_FONT = "'Noto Sans Variable', 'Noto Sans SC Variable', 'Noto Sans CJK SC', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif";
const mermaidCache = new Map<string, string>();
const mermaidImgCache = new Map<string, string>();
let mermaidSeq = 0;
let mermaidLoad: Promise<typeof import("mermaid").default> | null = null;
let mermaidQueue: Promise<unknown> = Promise.resolve();

function isDarkTheme(): boolean {
  return document.documentElement.dataset.theme === "dark" || (!document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches);
}

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const next = mermaidQueue.then(fn, fn);
  mermaidQueue = next.then(() => undefined, () => undefined);
  return next;
}

export async function renderMermaid(code: string): Promise<string> {
  const dark = isDarkTheme();
  const key = `${dark ? "d" : "l"}:${code}`;
  const hit = mermaidCache.get(key);
  if (hit) return hit;
  return enqueue(async () => {
    const cached = mermaidCache.get(key);
    if (cached) return cached;
    mermaidLoad ??= import("mermaid").then((m) => m.default);
    const mermaid = await mermaidLoad;
    mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: dark ? "dark" : "default", fontFamily: "inherit" });
    const { svg } = await mermaid.render(`mmd-${++mermaidSeq}`, code);
    mermaidCache.set(key, svg);
    return svg;
  });
}

/// 将 Mermaid 渲染为规范化的独立 SVG Data URL（供 <img> 原子沙盒渲染：
/// 1. 在链接分享页中零脚本、零外网请求、零宿主 DOM 注入；
/// 2. 在 PDF 导出中避免 paged.js 拆解内联 <svg> 导致删 id / 丢样式黑块或跨页截断）。
export async function renderMermaidImageUrl(code: string, theme?: "default" | "neutral" | "dark"): Promise<string> {
  const resolved = theme ?? (isDarkTheme() ? "dark" : "default");
  const key = `${resolved}:${code}`;
  const hit = mermaidImgCache.get(key);
  if (hit) return hit;
  return enqueue(async () => {
    const cached = mermaidImgCache.get(key);
    if (cached) return cached;
    mermaidLoad ??= import("mermaid").then((m) => m.default);
    const mermaid = await mermaidLoad;
    mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: resolved, fontFamily: MERMAID_IMG_FONT });
    const { svg } = await mermaid.render(`mmd-img-${++mermaidSeq}`, code);
    const url = svgToDataUrl(prepareMermaidPrintSvg(svg) ?? svg);
    mermaidImgCache.set(key, url);
    return url;
  });
}
