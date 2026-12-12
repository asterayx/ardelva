import { test } from "node:test";
import assert from "node:assert/strict";
import { alignedEnd, liveTail, trimAligned } from "../web/lib/livealign";

test("灰字：实时文字里定稿之后的部分", () => {
  assert.equal(liveTail("", "葱油饼很好吃"), "葱油饼很好吃");
  assert.equal(liveTail("葱油饼很好吃。", "葱油饼很好吃，一吃一口"), "一吃一口");
  // 用字、标点不完全一样也能对上
  assert.equal(liveTail("我是一个 ROCE 网络的工程师。", "我是一个 Rocky 网络的工程师，我知道如何"), "我知道如何");
  assert.equal(liveTail("今天三点开会", "今天3点开会，记得带电脑"), "记得带电脑");
  // 实时接口落后：没有灰字
  assert.equal(liveTail("葱油饼很好吃，一吃一口大油花", "葱油饼很"), "");
  assert.equal(liveTail("你好", ""), "");
});

test("灰字：英文按词接上，大小写不算", () => {
  assert.equal(liveTail("Hello world.", "hello world how are"), "how are");
});

test("灰字：去掉对齐过的前面，结果不变", () => {
  const fin = "一二三四五六七八九十".repeat(30) + "。";
  const rt = fin.replace(/。$/, "，") + "后面的话";
  const t = trimAligned(fin, rt, 20);
  assert.ok(t.fin.length < fin.length);
  assert.equal(liveTail(t.fin, t.rt), "后面的话");
  assert.equal(liveTail(fin, rt), "后面的话");
  assert.equal(alignedEnd("", "abc"), 0);
});
