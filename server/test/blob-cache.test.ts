// 图片缓存：超出上限放掉最久没用的，但还显示在页面上的不放（web/lib/blobCache.ts）
import { test } from "node:test";
import assert from "node:assert/strict";
import { BlobCache } from "../web/lib/blobCache";

const tick = () => new Promise((r) => setTimeout(r, 0));

test("还在用的图片不放掉；不用了、又超出上限时才放", async () => {
  const revoked: string[] = [];
  const cache = new BlobCache(2, (u) => revoked.push(u));
  const load = (k: string) => () => Promise.resolve("blob:" + k);
  // 长对话：三张图都还在页面上，上限是 2
  for (const k of ["a", "b", "c"]) await cache.acquire(k, load(k));
  await tick();
  assert.deepEqual(revoked, [], "都显示着：一张都不能失效");
  assert.equal(cache.size, 3);
  // 最早的那张滚出去了（组件卸载）
  cache.release("a");
  await tick();
  assert.deepEqual(revoked, ["blob:a"]);
  assert.equal(cache.size, 2);
});

test("同一张图只下载一次；两个地方在用时，一个不用了还留着", async () => {
  let loads = 0;
  const revoked: string[] = [];
  const cache = new BlobCache(1, (u) => revoked.push(u));
  const load = (k: string) => () => { loads += 1; return Promise.resolve("blob:" + k); };
  await cache.acquire("a", load("a"));
  await cache.acquire("a", load("a"));
  assert.equal(loads, 1);
  cache.release("a");
  await cache.acquire("b", load("b"));
  await tick();
  assert.deepEqual(revoked, [], "a 还有一处在用");
  cache.release("a");
  await tick();
  assert.deepEqual(revoked, ["blob:a"]);
});

test("没人用的按最久没用的顺序放；下载失败的不留", async () => {
  const revoked: string[] = [];
  const cache = new BlobCache(2, (u) => revoked.push(u));
  const once = async (k: string) => { await cache.acquire(k, () => Promise.resolve("blob:" + k)); cache.release(k); };
  await once("a"); await once("b"); await once("a"); await once("c");
  await tick();
  assert.deepEqual(revoked, ["blob:b"]);
  await cache.acquire("x", () => Promise.reject(new Error("offline"))).catch(() => undefined);
  cache.release("x");
  await tick();
  let loads = 0;
  await cache.acquire("x", () => { loads += 1; return Promise.resolve("blob:x"); });
  assert.equal(loads, 1, "失败过的下次重新下载");
});
