// 翻译、语音的小函数（与 iOS 本机模式的 Translator / Transcriber 一致）
// 运行：npx tsx --test test/assist.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyConfig } from "../src/types";
import { transcribe, AssistError, hintPrompt, resolvedTarget, splitForTranslation, tidyDictation, tidyDictationPrompt, translatePrompt, type AssistDeps } from "../src/assist";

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
  assert.match(tidyDictationPrompt([]), /数字、日期、单位、否定词/);
  assert.match(tidyDictationPrompt([]), /首尾的短句、半句/);
  const deps = { config: () => { throw new Error("不该调模型"); }, speechHints: () => [] } as unknown as AssistDeps;
  const signal = new AbortController().signal;
  assert.equal(await tidyDictation(deps, { text: "  " }, signal), "");
  await assert.rejects(tidyDictation(deps, { text: "字".repeat(30_001) }, signal), (e) => e instanceof AssistError && e.status === 413);
});

test("Deepgram 使用前 50 个服务端提示，按模型选参数，关闭提示后仍然纠错", async t => {
  const config = emptyConfig();
  config.services = [{ id: "DG", kind: "deepgram", model: "nova-3", name: "Deepgram", baseURL: "", language: "", extraHeaders: "" }];
  let hints = Array.from({ length: 55 }, (_, i) => "项目" + i);
  const deps: AssistDeps = {
    config: () => config, secret: async () => "test", readBlob: async () => null,
    speechHints: () => hints, speechFixes: () => [{ wrong: "青蓝", right: "青岚" }], timeZone: () => "UTC",
  };
  const calls: URL[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    calls.push(new URL(url));
    return Response.json({ results: { channels: [{ alternatives: [{ transcript: "青蓝" }] }] } });
  });
  const recognize = () => transcribe(deps, new Uint8Array([1]), "audio/m4a", "DG", new AbortController().signal);
  assert.equal(await recognize(), "青岚");
  assert.deepEqual(calls[0].searchParams.getAll("keyterm"), hints.slice(0, 50));
  config.services[0].model = "nova-2";
  await recognize();
  assert.deepEqual(calls[1].searchParams.getAll("keywords"), hints.slice(0, 50));
  hints = [];
  assert.equal(await recognize(), "青岚");
  assert.equal(calls[2].searchParams.has("keywords"), false);
});

test("翻译保留标签原文：占位符换回，漏掉的补在最后，流式分段也能换回", async () => {
  const { maskTags, unmaskTags, tagUnmasker } = await import("../src/assist");
  const m = maskTags("# 想法\n\n每个项目结束后复盘。（#项目/甲）\n\n#灵感 #2026 颜色 #a1b2c3");
  assert.deepEqual(m.tags, ["#项目/甲", "#灵感"]);
  assert.equal(m.text, "# 想法\n\n每个项目结束后复盘。（⟦T1⟧）\n\n⟦T2⟧ #2026 颜色 #a1b2c3");
  assert.equal(unmaskTags("Retro. (⟦T1⟧)\n\n⟦T2⟧ #2026", m.tags), "Retro. (#项目/甲)\n\n#灵感 #2026");
  // 模型把第二个占位符丢了：标签补在最后一行
  assert.equal(unmaskTags("Retro. (⟦T1⟧)", m.tags), "Retro. (#项目/甲)\n\n#灵感");
  const live = tagUnmasker(m.tags);
  const parts = ["Retro ⟦", "T1", "⟧ and ⟦T2⟧", " done ⟦"].map((d) => live.push(d)).join("") + live.flush();
  assert.equal(parts, "Retro #项目/甲 and #灵感 done ⟦");
});
