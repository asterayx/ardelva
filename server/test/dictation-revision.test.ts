import { test } from "node:test";
import assert from "node:assert/strict";
import { checkedRevision, DictationRevision } from "../web/lib/dictationRevision";

test("听写：在途请求只用一次，停止时合并积压，保留英文空格和段落", async () => {
  const calls: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const d = new DictationRevision(async (text) => {
    calls.push(text);
    await gate;
    return text;
  });
  d.add("First.\n\nVersion 2.5");
  d.prepare();
  d.add("is");
  d.prepare();
  d.add("ready.");
  const result = d.finish();
  assert.deepEqual(calls, ["First.\n\nVersion 2.5"]);
  release();
  assert.equal(await result, "First.\n\nVersion 2.5 is ready.");
  assert.deepEqual(calls, ["First.\n\nVersion 2.5", "Version 2.5 is ready."]);
});

test("听写：后台失败不反复请求，停止时重试，不漏掉期间到达的文字", async () => {
  const calls: string[] = [];
  const d = new DictationRevision(async (text) => {
    calls.push(text);
    if (calls.length === 1) throw new Error("502");
    return text;
  });
  d.add("甲");
  d.prepare();
  d.add("乙");
  await new Promise((r) => setTimeout(r, 0));
  d.prepare();
  d.add("丙");
  assert.equal(await d.finish(), "甲乙丙");
  assert.deepEqual(calls, ["甲", "甲乙丙"]);
});

test("听写：40 分钟分段录音只整理新段和上一句，尾段为空不重发", async () => {
  const calls: string[] = [];
  const d = new DictationRevision(async (text) => { calls.push(text); return text; });
  let full = "";
  for (let i = 0; i < 80; i++) {
    const part = "测试".repeat(60) + "。第" + i + "段。";
    full += part;
    d.add(part);
    d.prepare();
    await new Promise((r) => setTimeout(r, 0));
  }
  assert.equal(await d.finish(), full);
  assert.equal(calls.length, 80);
  assert.ok(calls.every((text) => text.length < 140));
});

test("听写：带引号的末句整体留给下一轮，避免只把右引号交给模型", async () => {
  const calls: string[] = [];
  const d = new DictationRevision(async (text) => { calls.push(text); return text; });
  d.add("计划如下。他说：“周二发布。”");
  d.prepare();
  d.add("不对，周四发布。");
  assert.equal(await d.finish(), "计划如下。他说：“周二发布。”不对，周四发布。");
  assert.equal(calls[1], "他说：“周二发布。”不对，周四发布。");
});

test("听写：整理服务 503 后在下一段恢复，避免把后面几分钟积压到停止", async () => {
  const calls: string[] = [];
  const d = new DictationRevision(async (text) => {
    calls.push(text);
    if (calls.length === 1) throw new Error("503");
    return text;
  });
  d.add("甲。");
  d.prepare();
  await new Promise((r) => setTimeout(r, 0));
  for (let i = 0; i < 300; i++) d.prepare();
  assert.deepEqual(calls, ["甲。"]);
  d.add("乙。");
  d.prepare();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls, ["甲。", "甲。乙。"]);
  d.add("丙。");
  assert.equal(await d.finish(), "甲。乙。丙。");
  assert.equal(calls.at(-1), "乙。丙。");
});

test("听写：整理吞掉独立内容时保留原稿，正常去重和短句改口仍生效", () => {
  const part = "常见格式比如AP格式系列都与这个长宽比相同或相当接近。";
  const input = "各国希望避免重蹈覆辙。" + part + "游猎活动很受欢迎。";
  assert.equal(checkedRevision(input, "各国希望避免重蹈覆辙。游猎活动很受欢迎。"), input);
  assert.equal(checkedRevision(part + part, part), part);
  assert.equal(checkedRevision("周二，不对，周四。", "周四。"), "周四。");
});

test("听写：合并短段，长段直接整理，停止后不等凑批", async () => {
  const calls: string[] = [];
  const d = new DictationRevision(async text => { calls.push(text); return text; });
  const parts = ["甲。", "乙。", "丙。", "长".repeat(180) + "。", "尾。"];
  for (const [i, part] of parts.entries()) {
    d.add(part);
    d.prepareBatch();
    await new Promise(r => setTimeout(r, 0));
    assert.equal(calls.length, [0, 0, 1, 2, 2][i]);
  }
  assert.equal(await d.finish(), parts.join(""));
  assert.equal(calls.length, 3);
});
