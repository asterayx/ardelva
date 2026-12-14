// 对同一用户消息比较 Runner 历史估算和模型实际接收的文本。
// 不联网，不模拟 tokenizer，结果只说明按同一估算器计量时哪些字段计入。
import assert from "node:assert/strict";
import test from "node:test";
import { withContext } from "../src/llm/core";
import { estimateTokens, prepare } from "../src/runner";
import { newMessage } from "../src/types";

test("上下文容量审查：带来源的用户消息与最终发送文本分别计量", t => {
  const original = newMessage("user", { text: "请核对" });
  const plain = estimateTokens([original]);
  const samples = [0, 2000, 9000].map(size => {
    const block = "甲".repeat(size);
    const [message] = prepare([{ ...original, contextBlock: block }]);
    const wire = withContext(message);
    assert.equal(wire, block ? `<context>\n${block}\n</context>\n\n请核对` : original.text);
    const history = estimateTokens([message]);
    const rendered = estimateTokens([{ ...message, contextBlock: null, text: wire }]);
    return { size, history, rendered, gap: rendered - history };
  });
  t.diagnostic(JSON.stringify(samples));
  assert.equal(samples[0].history, plain);
  assert.equal(samples[0].gap, 0);
  assert.ok(samples.every(s => s.gap === 0), "contextBlock 必须计入历史压缩阈值");
  // 以渲染后的消息做审查基准，避免把漏算固化为期望行为。
  assert.ok(samples[1].rendered < 8000);
  assert.ok(samples[2].rendered > 8000);
});
