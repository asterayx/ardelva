// Ardelva App Shell Service Worker：仅缓存同源静态前端资源（HTML/JS/CSS/WASM/字体），
// 绝不缓存任何 /api/*、/auth/*、/ws 或分享接口响应（严格遵守 SSOT）。
// 让 Android 壳、手机浏览器（PWA）和 Windows 壳在离线冷启动时也能打开并编辑本机 SQLite 个人库副本。
const CACHE_NAME = "ardelva-shell-v1";
const MAX_CACHE_ENTRIES = 160;

async function pruneCache(cache) {
  const keys = await cache.keys();
  if (keys.length <= MAX_CACHE_ENTRIES) return;
  let excess = keys.length - MAX_CACHE_ENTRIES;
  for (const req of keys) {
    if (excess <= 0) break;
    try {
      const p = new URL(req.url).pathname;
      if (p === "/" || p === "/manifest.webmanifest" || p === "/icon.png" || p === "/symbol.svg") continue;
    } catch {
      continue;
    }
    await cache.delete(req);
    excess -= 1;
  }
}

function isNeverCachedPath(pathname) {
  return (
    pathname === "/telemetry" || pathname.startsWith("/telemetry/") ||
    pathname.startsWith("/api/") ||
    pathname === "/api" ||
    pathname.startsWith("/auth/") ||
    pathname === "/auth" ||
    pathname.startsWith("/ws") ||
    pathname.startsWith("/l/") ||
    pathname.startsWith("/b/") ||
    pathname === "/b" ||
    pathname.startsWith("/s/") ||
    pathname === "/version.json" ||
    pathname === "/sw.js"
  );
}

function isStaticAssetPath(pathname) {
  return (
    pathname.startsWith("/assets/") ||
    pathname.startsWith("/vendor/") ||
    pathname === "/manifest.webmanifest" ||
    pathname === "/symbol.svg" ||
    pathname === "/icon.png" ||
    pathname === "/icon-512.png" ||
    pathname === "/apple-touch-icon.png" ||
    pathname.endsWith(".wasm")
  );
}

// 静态资源只缓存真正的资源：部署后旧文件名不存在时，服务器按单页应用回退成 index.html（200、text/html），
// 把它当成 JS / 字体存下来，这个地址以后就一直是坏的
function cacheableAsset(res) {
  if (!res || !res.ok || res.type !== "basic") return false;
  const ct = res.headers.get("content-type") || "";
  return !ct.includes("text/html");
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.add(new Request("/", { cache: "reload" })).catch(() => undefined))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("ardelva-shell-") && k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => caches.open(CACHE_NAME).then(pruneCache).catch(() => undefined))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "SKIP_WAITING") {
    void self.skipWaiting();
    return;
  }
  if (data.type === "WARM_URLS" && Array.isArray(data.urls)) {
    const urls = data.urls
      .filter((u) => typeof u === "string")
      .map((u) => {
        try {
          const parsed = new URL(u, self.location.origin);
          if (parsed.origin !== self.location.origin) return null;
          if (isNeverCachedPath(parsed.pathname)) return null;
          if (parsed.pathname !== "/" && !isStaticAssetPath(parsed.pathname)) return null;
          return parsed.pathname + parsed.search;
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    if (!urls.length) return;
    event.waitUntil(
      caches.open(CACHE_NAME).then(async (cache) => {
        await Promise.all(
          [...new Set(urls)].map(async (u) => {
            try {
              const existing = await cache.match(u);
              if (existing && u !== "/") return;
              const res = await fetch(u, { credentials: "same-origin" });
              if (u === "/" ? res.ok && res.type === "basic" : cacheableAsset(res)) await cache.put(u, res);
            } catch {
              // 离线或单个资源预热失败时忽略
            }
          }),
        );
        await pruneCache(cache).catch(() => undefined);
      }),
    );
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (isNeverCachedPath(url.pathname)) return;

  // 页面导航：优先走网络拿到最新版，断网时回退到缓存的 App Shell（"/"）
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const ct = res.headers.get("content-type") || "";
          if (res.ok && res.type === "basic" && ct.includes("text/html")) {
            const copy = res.clone();
            void caches.open(CACHE_NAME).then((cache) => cache.put("/", copy)).catch(() => undefined);
          }
          return res;
        })
        .catch(async () => {
          const cache = await caches.open(CACHE_NAME);
          return (await cache.match("/")) || (await cache.match(req)) || Response.error();
        }),
    );
    return;
  }

  // 同源静态资源（带哈希的 /assets/*、/vendor/*、wasm、图标）：缓存优先，未命中则拉取并缓存
  if (isStaticAssetPath(url.pathname)) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (cacheableAsset(res)) {
          void cache.put(req, res.clone()).then(() => pruneCache(cache)).catch(() => undefined);
        }
        return res;
      }),
    );
  }
});
