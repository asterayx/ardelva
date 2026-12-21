// 没有新信息的寒暄不触发记忆提取（每轮少一次模型请求）
import { test } from "node:test";
import assert from "node:assert/strict";
import { trivialTurn } from "../src/memory/service";

test("寒暄和确认不提取记忆，有内容的话照常提取", () => {
  for (const t of ["好的", "谢谢！", "OK", "ok.", "Thanks", "继续", "嗯嗯", "收到。", "  ", "got it", "thank you"])
    assert.equal(trivialTurn({ text: t }), true, t);
  for (const t of ["好的，我下周三搬到杭州", "谢谢，我其实对花生过敏", "我叫小王", "继续，用英文写", "OK let's use the second option for the contract", "不要香菜"])
    assert.equal(trivialTurn({ text: t }), false, t);
  assert.equal(trivialTurn({ text: "好的", attachments: [{ filename: "a.pdf" }] as never }), false);
});
