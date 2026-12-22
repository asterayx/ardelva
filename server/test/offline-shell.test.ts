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

test("sw.js 不把 SPA 回退的 HTML 当作静态资源缓存，\"/\" 只缓存 HTML", async () => {
  const vm = await import("node:vm");
  const ctx = vm.createContext({ self: { addEventListener: () => {}, location: { origin: "https://example.com" } } });
  vm.runInContext(readFileSync(join(serverDir, "public/sw.js"), "utf8"), ctx);
  const res = (contentType: string, ok = true) =>
    ({ ok, type: "basic", headers: { get: (k: string) => (k === "content-type" ? contentType : null) } });
  const cacheable = ctx.isCacheableResponse as (path: string, res: unknown) => boolean;
  assert.equal(cacheable("/assets/index-abc.js", res("text/javascript")), true);
  assert.equal(cacheable("/assets/index-abc.js", res("text/html; charset=utf-8")), false);
  assert.equal(cacheable("/assets/index-abc.js", res("text/javascript", false)), false);
  assert.equal(cacheable("/", res("text/html")), true);
  assert.equal(cacheable("/", res("application/json")), false);
});
