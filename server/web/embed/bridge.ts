// iOS App 里的 WKWebView 和原生代码之间的消息：网页 → App 用 webkit.messageHandlers.ardelva，App → 网页调 window.ardelva 上的方法
type Handler = { postMessage(m: unknown): void };
const handler = (): Handler | undefined => (window as unknown as { webkit?: { messageHandlers?: { ardelva?: Handler } } }).webkit?.messageHandlers?.ardelva;

export function post(type: string, data: Record<string, unknown> = {}) {
  handler()?.postMessage({ type, ...data });
}

/// App 传进来的显示设置：深浅色、正文字体、字号
export type Look = { theme?: "light" | "dark"; serif?: string; sans?: string; fontSize?: number; reading?: "serif" | "sans" };

export function applyLook(l: Look) {
  const root = document.documentElement;
  if (l.theme) root.dataset.theme = l.theme;
  if (l.reading) root.dataset.reading = l.reading;
  if (l.serif) root.style.setProperty("--serif", l.serif);
  if (l.sans) root.style.setProperty("--sans", l.sans);
  if (l.fontSize) root.style.setProperty("--embed-size", `${l.fontSize}px`);
}

/// 内容高度变了告诉 App（App 按这个高度摆放网页，网页自己不滚动）。
/// 返回的函数在换了内容后调用：高度没变也再报一次（App 重复使用网页，新内容要知道自己的高度）
export function reportHeight(el: HTMLElement): () => void {
  let last = -1;
  let raf = 0;
  const send = () => {
    raf = 0;
    const h = Math.ceil(el.getBoundingClientRect().height);
    if (h === last) return;
    last = h;
    post("height", { height: h });
  };
  new ResizeObserver(() => { if (!raf) raf = requestAnimationFrame(send); }).observe(el);
  send();
  return () => { last = -1; if (!raf) raf = requestAnimationFrame(send); };
}

/// 链接交给 App 打开（网页里不跳转）
export function interceptLinks() {
  document.addEventListener("click", (e) => {
    const a = (e.target as HTMLElement | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute("href") ?? "";
    // [[笔记]] 链接由 Markdown 里的点击处理交给 App（MarkdownHost.openNote）
    if (href.startsWith("#note=")) return;
    // 指向对话里某个文件的链接同样（MarkdownFiles.open）
    if (href.startsWith("#file=")) return;
    post("link", { href });
  }, true);
}
