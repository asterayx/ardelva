import { ConfirmHost } from "./ui/common";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/noto-sans";
import "@fontsource-variable/noto-sans/wght-italic.css";
import "@fontsource-variable/noto-serif";
import "@fontsource-variable/noto-serif/wght-italic.css";
import "./styles.css";
import { apply, onPrefsChange, prefs } from "./lib/prefs";
import { loadCjkFonts } from "./lib/cjkFonts";
import { initI18n, lang } from "./lib/i18n";
import { App, RootBoundary } from "./App";
import { OriginNotice } from "./ui/OriginNotice";
import { registerOfflineShell } from "./lib/offlineShell";
import type { PrintJob } from "./ui/PrintNote";

apply();
// iOS 聚焦字号小于 16px 的输入框 / 下拉框时会自动放大页面、不缩回来。加 maximum-scale=1 后不再自动放大，
// 双指缩放照样能用（iOS 不按这个限制手势）。别的系统没有这个问题，不加（Android 上会禁止缩放）
if (/iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) {
  const m = document.querySelector('meta[name="viewport"]');
  if (m && !/maximum-scale/.test(m.getAttribute("content") ?? "")) m.setAttribute("content", `${m.getAttribute("content")}, maximum-scale=1`);
}
const root = createRoot(document.getElementById("root")!);
// 服务器导出 PDF：容器里的 Chromium 注入整理好的笔记，只渲染排版页（不登录、不连服务器），见 ui/PrintNote.tsx
const printJob = (window as { __ARDELVA_PRINT__?: PrintJob }).__ARDELVA_PRINT__;
if (!printJob) {
  void loadCjkFonts({ needSerif: prefs.reading === "serif" });
  onPrefsChange(() => {
    if (prefs.reading === "serif") void loadCjkFonts({ needSerif: true });
  });
}
const mount = () => {
  if (printJob) {
    void Promise.all([loadCjkFonts({ force: true }), import("./ui/PrintNote")]).then(([, { PrintNote }]) =>
      root.render(<PrintNote job={printJob} />),
    );
  } else {
    registerOfflineShell();
    root.render(<RootBoundary><OriginNotice /><App /><ConfirmHost /></RootBoundary>);
  }
};
if (lang === "en") void initI18n().then(mount);
else mount();
