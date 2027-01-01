import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const serverDir = join(dirname(fileURLToPath(import.meta.url)), "..");

test("sw.js 遵守 SSOT 边界：只缓存同源静态壳资源，绝不缓存 /api、/auth、/ws 和分享页", () => {
  const sw = readFileSync(join(serverDir, "public/sw.js"), "utf8");
  const headers = readFileSync(join(serverDir, "public/_headers"), "utf8");

  for (const forbidden of ["/api/", "/auth/", "/ws", "/l/", "/s/", "/version.json", "/sw.js"]) {
    assert.ok(sw.includes(`"${forbidden}"`), `sw.js 必须排除 ${forbidden}`);
  }
  assert.match(sw, /req\.method !== "GET"/);
  assert.match(sw, /url\.origin !== self\.location\.origin/);
  assert.match(sw, /req\.mode === "navigate"/);
  assert.match(headers, /\/sw\.js\s+Cache-Control:\s*no-cache/);
  assert.match(headers, /worker-src 'self'/);
});

test("sw.js 不把单页回退的 index.html 当成静态资源缓存", async () => {
  const src = readFileSync(join(serverDir, "public/sw.js"), "utf8");
  const handlers: Record<string, (e: any) => void> = {};
  const stored = new Map<string, Response>();
  const cache = {
    match: async (k: any) => stored.get(typeof k === "string" ? k : new URL(k.url).pathname),
    put: async (k: any, r: Response) => { stored.set(typeof k === "string" ? k : new URL(k.url).pathname, r); },
    add: async () => {},
  };
  const origin = "https://ardelva.test";
  const respond = (path: string) => path.endsWith(".js") && path.includes("missing")
    ? new Response("<!doctype html>", { headers: { "content-type": "text/html" } })
    : new Response("export {}", { headers: { "content-type": "text/javascript" } });
  const fakeFetch = async (r: any) => {
    const res = respond(new URL(typeof r === "string" ? r : r.url, origin).pathname);
    Object.defineProperty(res, "type", { value: "basic" });
    return res;
  };
  const self = { location: { origin }, addEventListener: (n: string, f: any) => { handlers[n] = f; }, skipWaiting: () => {}, clients: { claim: () => {} } };
  new Function("self", "caches", "fetch", src)(self, { open: async () => cache, keys: async () => [] }, fakeFetch);
  const get = async (path: string) => {
    let p: Promise<Response> | undefined;
    handlers.fetch({ request: { method: "GET", url: origin + path, mode: "cors" }, respondWith: (x: Promise<Response>) => { p = x; } });
    await p; await new Promise((r) => setTimeout(r, 0));
  };
  await get("/assets/missing-OLD.js");
  await get("/assets/index-NEW.js");
  assert.equal(stored.has("/assets/missing-OLD.js"), false, "回退的 HTML 不能存成 JS");
  assert.equal(stored.has("/assets/index-NEW.js"), true, "真正的资源照常缓存");
  const waits: Promise<unknown>[] = [];
  handlers.message({ data: { type: "WARM_URLS", urls: ["/assets/missing-WARM.js", "/assets/ok-WARM.js"] }, waitUntil: (x: Promise<unknown>) => waits.push(x) });
  await Promise.all(waits);
  assert.equal(stored.has("/assets/missing-WARM.js"), false);
  assert.equal(stored.has("/assets/ok-WARM.js"), true);
});

test("auth.offlineProfile 仅对 sync 个人库生效，且在退出或 401 清理时立即失效", async () => {
  const prevStorage = (globalThis as Record<string, unknown>).localStorage;
  const prevSession = (globalThis as Record<string, unknown>).sessionStorage;
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
  };
  (globalThis as Record<string, unknown>).localStorage = mockStorage;
  (globalThis as Record<string, unknown>).sessionStorage = mockStorage;
  (globalThis as Record<string, unknown>).window = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  try {
    const { auth } = await import("../web/lib/api.ts");

    // 1. 非 sync 模式（普通或只读演示账号）不写入离线身份
    auth.signedIn("user-1", "server", false, "a@example.com");
    assert.equal(auth.offlineProfile(), null);
    auth.signedIn("user-demo", "sync", true, "demo@example.com");
    assert.equal(auth.offlineProfile(), null);

    // 2. sync 个人库写入离线身份
    auth.signedIn("user-sync", "sync", false, "sync@example.com");
    assert.deepEqual(auth.offlineProfile(), {
      userId: "user-sync",
      personalStorage: "sync",
      email: "sync@example.com",
    });

    // 3. 标记已退出登录时拒绝恢复
    store.set("ardelva.signedOut", "1");
    assert.equal(auth.offlineProfile(), null);
    store.delete("ardelva.signedOut");

    // 4. activeAccount 不一致时拒绝恢复
    store.set("ardelva.activeAccount", "other-user");
    assert.equal(auth.offlineProfile(), null);
    store.set("ardelva.activeAccount", "user-sync");
    assert.ok(auth.offlineProfile());

    // 5. auth.clear() 立即清除离线身份
    auth.clear();
    assert.equal(auth.offlineProfile(), null);
  } finally {
    if (prevStorage === undefined) delete (globalThis as Record<string, unknown>).localStorage;
    else (globalThis as Record<string, unknown>).localStorage = prevStorage;
    if (prevSession === undefined) delete (globalThis as Record<string, unknown>).sessionStorage;
    else (globalThis as Record<string, unknown>).sessionStorage = prevSession;
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWindow;
  }
});
