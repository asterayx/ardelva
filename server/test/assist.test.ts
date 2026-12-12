// 翻译、语音的小函数（与 iOS 本机模式的 Translator / Transcriber 一致）
// 运行：npx tsx --test test/assist.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { AssistError, hintPrompt, resolvedTarget, splitForTranslation, tidyDictation, tidyDictationPrompt, translatePrompt, type AssistDeps } from "../src/assist";

test("目标语言：auto 中文译英文、其他译中文；指定语言带代码", () => {
  assert.equal(resolvedTarget("auto", "今天天气很好"), "English");
  assert.equal(resolvedTarget("auto", "The weather is nice"), "简体中文");
  assert.equal(resolvedTarget(undefined, "こんにちは"), "简体中文");
  assert.equal(resolvedTarget("ja", "hello"), "日本語（ja）");
  assert.equal(resolvedTarget("xx", "你好"), "English");
  assert.match(translatePrompt("English"), /翻译成English。/);
});

test("长文档按段落切块，超长段落按行切", () => {
  const para = "字".repeat(2000);
  assert.deepEqual(splitForTranslation("a\n\nb"), ["a\n\nb"]);
  const chunks = splitForTranslation([para, para, para].join("\n\n"));
  assert.equal(chunks.length, 3);
  assert.ok(chunks.every((c) => [...c].length <= 3000));
  const long = Array.from({ length: 10 }, () => "行".repeat(1000)).join("\n");
  const parts = splitForTranslation(long);
  assert.ok(parts.length >= 4 && parts.every((c) => [...c].length <= 3000));
  assert.equal(parts.join("\n"), long);
});

test("识别提示词最多约 300 字", () => {
  assert.equal(hintPrompt([]), null);
  assert.equal(hintPrompt(["陆家嘴", "Ardelva"]), "以下对话中可能出现这些词：陆家嘴、Ardelva。");
  const p = hintPrompt(Array.from({ length: 200 }, (_, i) => `词${i}`))!;
  assert.ok([...p].length < 340);
});

test("听写整理：提示词带常用词；空的不调模型，太长的不整理", async () => {
  assert.match(tidyDictationPrompt(["RoCE", "陆家嘴"]), /用户常用的词（识别错时按这些写）：RoCE、陆家嘴/);
  assert.doesNotMatch(tidyDictationPrompt([]), /常用的词/);
  const deps = { config: () => { throw new Error("不该调模型"); }, speechHints: () => [] } as unknown as AssistDeps;
  const signal = new AbortController().signal;
  assert.equal(await tidyDictation(deps, { text: "  " }, signal), "");
  await assert.rejects(tidyDictation(deps, { text: "字".repeat(30_001) }, signal), (e) => e instanceof AssistError && e.status === 413);
});
