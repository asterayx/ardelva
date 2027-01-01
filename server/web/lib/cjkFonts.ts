// 中文字体（Noto Sans SC / Noto Serif SC 共 202 条 unicode-range @font-face，~222 KB CSS）按需异步加载：
// - 不再静态打进首屏阻塞渲染的 index.css，大幅缩短 4G / 移动端首屏 FCP/LCP；
// - Android / iOS / macOS 系统已自带高质量 Noto Sans CJK / 苹方，默认免下载 101 片无衬线中文字体；
// - 衬线阅读模式（reading === "serif"）或打印导出页按需加载 Noto Serif SC。

let sansPromise: Promise<void> | null = null;
let serifPromise: Promise<void> | null = null;

function hasNativeCjkSans(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return /Android|iPhone|iPad|iPod|Macintosh/i.test(ua);
}

export function loadCjkFonts(opts?: { needSerif?: boolean; force?: boolean }): Promise<void> {
  const jobs: Promise<unknown>[] = [];
  if (opts?.force || !hasNativeCjkSans()) {
    if (!sansPromise) {
      sansPromise = import("@fontsource-variable/noto-sans-sc").then(() => undefined, () => { sansPromise = null; });
    }
    jobs.push(sansPromise);
  }
  if (opts?.force || opts?.needSerif) {
    if (!serifPromise) {
      serifPromise = import("@fontsource-variable/noto-serif-sc").then(() => undefined, () => { serifPromise = null; });
    }
    jobs.push(serifPromise);
  }
  return jobs.length ? Promise.all(jobs).then(() => undefined) : Promise.resolve();
}
