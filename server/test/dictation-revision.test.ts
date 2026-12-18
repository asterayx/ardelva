import { test } from "node:test";
import assert from "node:assert/strict";
import { checkedRevision, DictationRevision, faithfulRevision, joinSentences } from "../web/lib/dictationRevision";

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

test("听写：整理超时保留前缀、在途原文和新尾段，不再追加请求", async () => {
  let release!: (s: string) => void;
  const slow = new Promise<string>(resolve => { release = resolve; });
  const calls: string[] = [];
  const d = new DictationRevision(async text => {
    calls.push(text);
    return calls.length === 1 ? "已整理。Alpha" : slow;
  });
  d.add("原文。Alpha");
  d.prepare();
  await new Promise(r => setTimeout(r, 0));
  d.add("beta");
  d.prepare();
  d.add("gamma");
  assert.equal(await d.finish(5), "已整理。Alpha beta gamma");
  release("迟到的结果");
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(calls, ["原文。Alpha", "Alpha beta"]);
});

test("听写：最后一次整理慢时按时返回，快时仍使用完整整理稿", async () => {
  const slow = new DictationRevision(() => new Promise(() => {}));
  slow.add("原始尾段。");
  assert.equal(await slow.finish(5), "原始尾段。");
  const fast = new DictationRevision(async () => "整理后。");
  fast.add("原始尾段。");
  assert.equal(await fast.finish(500), "整理后。");
});

test("听写：剩余时间远短于已完成批次时不再启动尾段整理", async t => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  let calls = 0;
  const d = new DictationRevision(async s => {
    calls++;
    now += 8000;
    return s + "。";
  });
  d.add("前文");
  d.prepare();
  d.add("末句");
  await new Promise(r => setTimeout(r, 0));
  assert.equal(await d.finish(1000), "前文。末句");
  assert.equal(calls, 1);
});

test("听写：长批次保护被删掉的限定语，保留正常改口和重复修正", () => {
  const lead = "会议已经开始，参会人员正在核对明天的议程。".repeat(4);
  const output = lead + "这条规则今天生效。";
  assert.equal(checkedRevision(lead + "这条规则仅在本地今天生效。", output), lead + "这条规则仅在本地今天生效。");
  assert.equal(checkedRevision(lead + "这条规则明天，不对，今天生效。", output), output);
  assert.equal(checkedRevision(lead + "这条规则这条规则今天生效。", output), output);
});

test("听写：空的静音句不参与拼接", () => {
  const parts = ["First."];
  parts[2] = "Next.";
  assert.equal(joinSentences(parts), "First. Next.");
});

test("听写：分批整理只回退被改写的句子，保留其他句子的断句、去重和分段", () => {
  const input = "这次行动持续十天。结束之后我们我们立刻回家。下一次会议另行通知。";
  const result = "这次行动持续十年。结束之后，我们立刻回家。\n\n下一次会议，另行通知。";
  assert.equal(faithfulRevision(input, result), result.replace("十年", "十天"));
  assert.equal(faithfulRevision("目前条件还不成熟。", "目前条件已经成熟。"), "目前条件还不成熟。");
  assert.equal(faithfulRevision("周二，不对，周四开会。", "周四开会。"), "周四开会。");
  assert.equal(faithfulRevision("嗯，接下来开始。", "接下来开始。"), "接下来开始。");
  assert.equal(faithfulRevision("The launch is tomorrow", "The launch is tomorrow."), "The launch is tomorrow.");
  assert.equal(faithfulRevision("部署十天的军事军事力量。", "部署十年的军事力量。"), "部署十天的军事力量。");
  assert.equal(faithfulRevision("历史上人人都可以参加。", "所有人都能参加。"), "历史上人人都可以参加。");
  assert.equal(faithfulRevision("明明今天没有来。", "明明今天来了。"), "明明今天没有来。");
});

test("听写：整理不能更换数值、单位、否定和限定条件，不能用扩写抵消漏字", () => {
  for (const [before, after] of [
    ["预算是 3.5 万。", "预算是35万。"], ["下跌 -6%。", "下跌6。"],
    ["温度是11度。", "温度是1度。"], ["降价 5%。", "降价 5。"],
    ["文森峰四千二百九十二米。", "文森峰四千八百九十二米。"],
    ["Do not submit yet.", "Do submit yet."],
    ["We are now here.", "We are nowhere."],
    ["这条规则仅在本地生效。", "这条规则在所有设备上生效。"],
    ["这是李明的意见。暂不执行。", "这是李铭的意见。马上执行。"],
  ]) assert.equal(faithfulRevision(before, after), before);
});

test("听写：后台和最后一批使用同一保真检查，超时后保住尚未整理的尾句", async () => {
  const d = new DictationRevision(async s => s.replace("十天", "十年").replace("不允许", "允许"));
  d.add("行动持续十天。");
  d.add("预算暂时不变。");
  d.add("随后举行会议。");
  d.prepareBatch();
  d.add("不允许提前提交。");
  assert.equal(await d.finish(500), "行动持续十天。预算暂时不变。随后举行会议。不允许提前提交。");

  const calls: string[] = [];
  const late = new DictationRevision(async s => { calls.push(s); return "错误的改写"; });
  late.add("完整的原文。");
  assert.equal(await late.finish(-100), "完整的原文。");
  assert.equal(await late.finish(0), "完整的原文。");
  assert.deepEqual(calls, []);
});

test("听写：整理从新段开始时补回跨批次末句，保留新段的整理结果", async () => {
  const first = "商品被征收关税。我们对待你。";
  const next = "两小时内，政府大楼附近又发生了三起炸弹爆炸事件。";
  const revised = "两小时内，政府大楼附近又发生了三起爆炸事件。";
  for (const background of [true, false]) {
    const d = new DictationRevision(async text => text === first ? first : revised);
    d.add(first);
    d.prepare();
    await new Promise(r => setTimeout(r, 0));
    d.add(next);
    if (background) d.prepare();
    assert.equal(await d.finish(), first + revised);
  }
});

test("听写：跨批次末句已保留、重复或改口时不额外拼接", () => {
  const last = "周三下午开会。";
  const next = "会议地点还是原来的办公室。";
  assert.equal(checkedRevision(last + next, last + next, last), last + next);
  assert.equal(checkedRevision(next + next, next, next), next);
  const correction = "不对，周四下午开会才对。";
  assert.equal(checkedRevision(last + correction, correction, last), correction);
});

test("听写：连续失败不再滚动重发整篇，末次失败仍能取到已整理前文", async () => {
  const calls: string[] = [];
  const d = new DictationRevision(async text => {
    calls.push(text);
    if (calls.length === 3) return "乙。丙已整理。丁。";
    throw new Error("502");
  });
  for (const text of ["甲。", "乙。", "丙。丁。"]) {
    d.add(text);
    d.prepare();
    await new Promise(r => setTimeout(r, 0));
  }
  d.add("戊。");
  await assert.rejects(d.finish(), /502/);
  assert.deepEqual(calls, ["甲。", "甲。乙。", "乙。丙。丁。", "丁。戊。"]);
  assert.equal(d.snapshot(), "甲。乙。丙已整理。丁。戊。");
});
