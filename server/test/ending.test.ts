import assert from "node:assert/strict";
import { test } from "node:test";
import { completeAnswer, endingMarker } from "../src/llm/ending";
import type { LLMResult, CompleteOptions } from "../src/llm/core";

const request = "撰写手册。必须以【访谈结束Q91】结尾。请只回答正文。";
const answer: LLMResult = { text: "正文", toolCalls: [], reasoning: "", stopReason: "stop" };
test("仅识别明确的末尾格式，不从引用、否定和冲突要求推断", () => {
  assert.equal(endingMarker(request), "【访谈结束Q91】");
  assert.equal(endingMarker("请严格以【手册结束Z93】收尾。"), "【手册结束Z93】");
  assert.equal(endingMarker("End with [END-9]."), "[END-9]");
  for (const q of ["不要以【完成】结尾。", "例句：以【完成】结尾。", "如果成功就以【完成】结尾。", "以【甲】结尾。以【乙】结尾。"])
    assert.equal(endingMarker(q), undefined);
});
test("正常停止但漏标时，仅接受一次无工具复核得到的准确标记", async () => {
  for (const check of ["【访谈结束Q91】", "INCOMPLETE", "【其他】"]) {
    let suffix = "";
    const calls: CompleteOptions[] = [];
    const r = await completeAnswer({ async complete(o) {
      calls.push(o);
      return calls.length === 1 ? answer : { ...answer, text: check };
    } }, { messages: [], system: "", tools: [{ name: "tool", description: "", schema: {} }], onDelta: d => suffix += d.text }, request);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].tools.length, 0);
    assert.equal(suffix, check === "【访谈结束Q91】" ? "\n" + check : "");
    assert.equal(r.text, answer.text + suffix);
    assert.equal(!!r.notice, !suffix);
  }
});
test("已有标记、截断、工具调用、空文本、拒答、流中断都不补标", async () => {
  for (const r of [{ ...answer, text: "正文【访谈结束Q91】" }, { ...answer, stopReason:"length" }, { ...answer, text:"" },
    { ...answer, notice:"拒答" }, { ...answer, stopReason:undefined }, { ...answer, toolCalls: [{}] } as LLMResult]) {
    let n = 0;
    const out = await completeAnswer({async complete() { n++; return r; }}, {messages:[], tools:[], system:""}, request);
    assert.equal(out.text, r.text);
    assert.equal(n, 1);
  }
});
test("远少于明确汉字下限时不允许以结束标记冒充成功", async () => {
  let count = 0;
  const r = await completeAnswer({async complete() { count++; return answer; }}, { messages: [], tools: [], system: "" },
    "总计不少于 2400 个汉字。" + request);
  assert.equal(count, 1);
  assert.ok(r.notice);
  assert.equal(r.text, "正文");
});
