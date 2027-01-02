// 空间首页旧版 overview 兼容、检索就绪度展示及目录缓存权限作用域回归测试
import { test } from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Item, SpaceSearchStats } from "../src/org/spaceTypes";

const g = globalThis as Record<string, unknown>;
g.React ??= React;
const mem = new Map<string, string>();
g.localStorage ??= {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
};
g.sessionStorage ??= g.localStorage;
g.window ??= {
  location: { origin: "http://localhost", pathname: "/spaces" },
  addEventListener: () => {},
  removeEventListener: () => {},
};
g.location ??= { origin: "http://localhost", pathname: "/spaces", search: "" };

const { SpaceHomeOverview, normalizeOverview } = await import("../web/ui/SpaceHomeOverview");
const {
  cachedFolder,
  rememberFolder,
  clearFolderCache,
  readFolder,
} = await import("../web/lib/networkFolder");
const { auth } = await import("../web/lib/api");

const now = Date.now();
const sampleDocs: Item[] = [
  {
    id: "readme-1",
    title: "01-foundation/README.md",
    kind: "note",
    rev: 1,
    author: "u1",
    modified: now - 3600_000,
    deleted: 0,
  },
  {
    id: "doc-1",
    title: "01-foundation/01-intro.md",
    kind: "note",
    rev: 2,
    author: "u1",
    modified: now - 1000,
    deleted: 0,
  },
  {
    id: "doc-2",
    title: "02-reasoning/01-chain.md",
    kind: "note",
    rev: 1,
    author: "u1",
    modified: now - 86400_000 * 2,
    deleted: 0,
  },
  {
    id: "tbl-1",
    title: "02-reasoning/benchmarks",
    kind: "table",
    rev: 1,
    author: "u1",
    modified: now - 86400_000 * 5,
    deleted: 0,
  },
];

function makePage(overrides: Partial<import("../web/lib/networkFolder").Page> = {}): import("../web/lib/networkFolder").Page {
  return {
    id: "space-1",
    name: "Ardelva Knowledge",
    owner: "u1",
    archived: 0,
    role: "reader",
    version: 3,
    actor: "user-a",
    items: sampleDocs,
    revision: 10,
    itemCursor: '["space-1",1,10,"user-a",false,[]]',
    more: false,
    unchanged: false,
    ...overrides,
  };
}

test("SpaceHomeOverview 兼容旧版服务器仅返回 notes/tables/files 的 overview 响应", () => {
  const legacyOverview = { notes: 14, tables: 1, files: 2 };
  const normalized = normalizeOverview(legacyOverview, sampleDocs, "Ardelva Knowledge");
  assert.equal(normalized.notes, 14);
  assert.equal(normalized.tables, 1);
  assert.equal(normalized.files, 2);
  assert.equal(normalized.topics.length, 2);
  assert.equal(normalized.recentItems.length, 3);
  assert.equal(normalized.recentItems.some((item) => item.id === "readme-1"), false);

  const html = renderToStaticMarkup(
    createElement(SpaceHomeOverview, {
      spaceName: "Ardelva Knowledge",
      curated: true,
      overview: legacyOverview,
      documents: sampleDocs,
      tagCount: 0,
      subspaceCount: 0,
      onOpenItem: () => {},
      onOpenDirectory: () => {},
    }),
  );
  assert.match(html, />17</);
  assert.match(html, /01-intro/);
  assert.match(html, /foundation/);
  assert.match(html, /reasoning/);
});

test("SpaceHomeOverview 正确呈现检索就绪度不同状态", () => {
  const cases: Array<{ stats: SpaceSearchStats; expectText: RegExp }> = [
    {
      stats: { eligible: 10, ready: 10, pending: 0, failed: 0, lexical: 0, passages: 84, indexed: true, vectorModel: "bge-m3", rerank: true },
      expectText: /100%.*全文 · 向量 · 重排/s,
    },
    {
      stats: { eligible: 10, ready: 6, pending: 4, failed: 0, lexical: 0, passages: 42, indexed: true, vectorModel: "bge-m3", rerank: false },
      expectText: /60%.*4 篇索引中/,
    },
    {
      stats: { eligible: 10, ready: 7, pending: 1, failed: 2, lexical: 0, passages: 50, indexed: true, vectorModel: "bge-m3", rerank: false },
      expectText: /70%.*2 篇索引失败/,
    },
    {
      stats: { eligible: 10, ready: 0, pending: 0, failed: 0, lexical: 0, passages: 0, indexed: false, vectorModel: null, rerank: false },
      expectText: /未配置向量模型/,
    },
  ];
  for (const { stats, expectText } of cases) {
    const html = renderToStaticMarkup(
      createElement(SpaceHomeOverview, {
        spaceName: "Team Space",
        curated: false,
        search: stats,
        documents: sampleDocs,
        tagCount: 2,
        subspaceCount: 1,
        onOpenItem: () => {},
        onOpenDirectory: () => {},
      }),
    );
    assert.match(html, expectText);
  }
});

test("networkFolder 缓存绑定账号、角色和空间版本，变化时主动失效", () => {
  clearFolderCache();
  const baseA = "/o/org1/spaces/s1";
  const baseB = "/o/org1/spaces/s2";
  const pageA = makePage({ actor: "user-a", role: "editor", version: 5 });
  const pageB = makePage({ id: "space-2", actor: "user-a", role: "reader", version: 2 });

  rememberFolder(baseA, pageA);
  rememberFolder(baseB, pageB);

  // 同账号、同角色、同版本命中
  assert.equal(cachedFolder(baseA, { actor: "user-a", role: "editor", version: 5 })?.itemCursor, pageA.itemCursor);

  // 角色或空间权限版本变化时立即失效
  assert.equal(cachedFolder(baseA, { actor: "user-a", role: "reader", version: 5 }), undefined);
  assert.equal(cachedFolder(baseA, { actor: "user-a", role: "editor", version: 5 }), undefined);

  rememberFolder(baseA, pageA);
  assert.equal(cachedFolder(baseA, { actor: "user-a", role: "editor", version: 6 }), undefined);

  // 切换账号时清空旧账号的所有空间缓存
  rememberFolder(baseA, pageA);
  rememberFolder(baseB, pageB);
  assert.equal(cachedFolder(baseA, { actor: "user-b", role: "editor", version: 5 }), undefined);
  assert.equal(cachedFolder(baseB, { actor: "user-a", role: "reader", version: 2 }), undefined);

  // overview 预览绝不写入目录缓存
  rememberFolder(baseA, makePage({
    actor: "user-a",
    overview: { notes: 1, tables: 0, files: 0, recent30d: 1, updated: now, topics: [], recentItems: [] },
  }));
  assert.equal(cachedFolder(baseA, { actor: "user-a" }), undefined);

  // 绑定当前登录态 auth.userId：未显式传 actor 也会按登录账号隔离
  auth.signedIn("user-a", "sync");
  rememberFolder(baseA, pageA);
  assert.equal(cachedFolder(baseA, { role: "editor", version: 5 })?.actor, "user-a");
  auth.signedIn("user-b", "sync");
  assert.equal(cachedFolder(baseA, { role: "editor", version: 5 }), undefined);
  clearFolderCache();
});

test("readFolder 仅在首页请求 search 统计，并在已有完整统计时用 search=changed 避免重复计算", async () => {
  clearFolderCache();
  auth.signedIn("user-a", "sync");
  const base = "/o/org1/spaces/s1";
  const urls: string[] = [];
  const originalFetch = globalThis.fetch;
  const searchStats: SpaceSearchStats = {
    eligible: 4, ready: 4, pending: 0, failed: 0, lexical: 0, passages: 20, indexed: true, vectorModel: "bge-m3", rerank: true,
  };
  let nextResponse: import("../web/lib/networkFolder").Page = makePage({ search: undefined });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return new Response(JSON.stringify(nextResponse), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    // 1. 侧栏目录请求：不带 search 参数
    await readFolder(base, new AbortController().signal, undefined, false, undefined, { role: "reader", version: 3 }, false);
    assert.equal(urls.at(-1), "/api/o/org1/spaces/s1?page=1&batch=1");

    // 2. 切到空间首页：缓存里还没有 search，用 since + search=1 补齐统计
    nextResponse = makePage({ unchanged: true, items: [], search: searchStats });
    const homeFirst = await readFolder(base, new AbortController().signal, undefined, false, undefined, { role: "reader", version: 3 }, true);
    assert.match(urls.at(-1)!, /since=.*&search=1$/);
    assert.equal(homeFirst.items.length, sampleDocs.length);
    assert.deepEqual(homeFirst.search, searchStats);

    // 3. 空间首页再次刷新：已有完整 search，改用 search=changed；服务端 unchanged 时不返 search，客户端沿用旧统计
    nextResponse = makePage({ unchanged: true, items: [], search: undefined });
    const homeRefresh = await readFolder(base, new AbortController().signal, homeFirst, false, undefined, { role: "reader", version: 3 }, true);
    assert.match(urls.at(-1)!, /since=.*&search=changed$/);
    assert.deepEqual(homeRefresh.search, searchStats);

    // 4. 索引尚未完成（pending > 0）时继续发 search=1 以便跟进进度
    const pendingStats: SpaceSearchStats = { ...searchStats, ready: 2, pending: 2 };
    const homePending = makePage({ search: pendingStats });
    nextResponse = makePage({ unchanged: true, items: [], search: searchStats });
    const progressed = await readFolder(base, new AbortController().signal, homePending, false, undefined, { role: "reader", version: 3 }, true);
    assert.match(urls.at(-1)!, /since=.*&search=1$/);
    assert.deepEqual(progressed.search, searchStats);
  } finally {
    globalThis.fetch = originalFetch;
    clearFolderCache();
  }
});
