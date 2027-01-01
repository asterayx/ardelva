// 注册 App Shell Service Worker（/sw.js），仅缓存同源静态前端资源，支持离线冷启动进入本机 SQLite 个人库。

function collectLoadedAssets(): string[] {
  const urls = ["/"];
  if (typeof performance === "undefined" || typeof performance.getEntriesByType !== "function") return urls;
  for (const entry of performance.getEntriesByType("resource")) {
    try {
      const parsed = new URL(entry.name, location.origin);
      if (parsed.origin !== location.origin) continue;
      if (parsed.pathname.startsWith("/assets/") || parsed.pathname.startsWith("/vendor/") || parsed.pathname.endsWith(".wasm")) {
        urls.push(parsed.pathname + parsed.search);
      }
    } catch { /* ignore */ }
  }
  return [...new Set(urls)];
}

export function warmOfflineShell(extra: string[] = []): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  void navigator.serviceWorker.ready
    .then((reg) => {
      const target = navigator.serviceWorker.controller ?? reg.active;
      if (!target) return;
      target.postMessage({ type: "WARM_URLS", urls: [...new Set([...collectLoadedAssets(), ...extra])] });
    })
    .catch(() => undefined);
}

export function registerOfflineShell(): void {
  if (!import.meta.env.PROD) return;
  if (typeof window === "undefined" || typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  if (location.protocol !== "https:" && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") return;
  const run = () => {
    void navigator.serviceWorker
      .register("/sw.js", { scope: "/" })
      .then(() => warmOfflineShell())
      .catch(() => undefined);
  };
  if (document.readyState === "complete") run();
  else window.addEventListener("load", run, { once: true });
}
