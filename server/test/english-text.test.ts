// 英文账号下的拼接、截断和排序：听写句子之间的空格、对话标题按单词截断、看板分组按选项顺序、转写稿冒号、识别提示词语言。
import { test } from "node:test";
import assert from "node:assert/strict";
import { joiner, joinSentences } from "../web/lib/dictationRevision";
import { laneOrder } from "../web/lib/boardLanes";
import { chatTitle } from "../src/runner";
import { formatLine, parseEntries } from "../src/meetings/transcript";
import { hintPrompt } from "../src/assist";
import { CATEGORY_EN, CATEGORIES } from "../src/mail/triage";

test("听写：英文句子之间留空格，中文句子直接相连", () => {
  assert.equal(joinSentences(["We reviewed the cards.", "After that we left."]), "We reviewed the cards. After that we left.");
  assert.equal(joinSentences(["我们看了卡片。", "然后走了。"]), "我们看了卡片。然后走了。");
  assert.equal(joinSentences(["中文一句。", "Then English."]), "中文一句。Then English.");
  assert.equal(joinSentences(["Ends with space. ", "Next"]), "Ends with space. Next");
  assert.equal(joinSentences(["He said “yes.”", "“Okay,” I replied."]), "He said “yes.” “Okay,” I replied.");
  assert.equal(joinSentences([]), "");
  // 黑字和灰字接缝处
  assert.equal(joiner("cards.", "After"), " ");
  assert.equal(joiner("卡片。", "然后"), "");
  assert.equal(joiner("", "After"), "");
});

test("对话标题：英文不从单词中间切开，中文照旧取前 24 个字", () => {
  assert.equal(chatTitle("Summarize the quarterly sales report for me"), "Summarize the quarterly");
  assert.equal(chatTitle("  short   question "), "short question");
  assert.equal(chatTitle("帮我把这周的会议纪要整理成一份给老板看的简短周报并且列出待办"), "帮我把这周的会议纪要整理成一份给老板看的简短周报");
  assert.equal(chatTitle("Supercalifragilisticexpialidocious!"), "Supercalifragilisticexpi");
  assert.equal(chatTitle("Draft an email, sendingthis"), "Draft an email");
  assert.ok(chatTitle("x".repeat(10) + " " + "y".repeat(30)).length <= 24);
});

test("看板：分组按单选字段的选项顺序，其他值在后，空值最后", () => {
  const choices = [{ name: "To do" }, { name: "In progress" }, { name: "Done" }];
  assert.deepEqual(laneOrder(["Done", "", "To do", "Archived", "In progress"], choices), ["To do", "In progress", "Done", "Archived", ""]);
  assert.deepEqual(laneOrder(["b", "a"]), ["a", "b"]);
});

test("转写稿：英文用半角冒号，中文用全角冒号，两种都能解析", () => {
  const en = formatLine({ ms: 0, speaker: null, text: "Hello everyone" }, "t000000");
  assert.equal(en, "**[00:00:00]**: Hello everyone ^t000000");
  assert.equal(formatLine({ ms: 3000, speaker: "我", text: "大家好" }, null), "**[00:00:03] 我**：大家好");
  assert.equal(formatLine({ ms: null, speaker: "Alex", text: "Hi" }, null), "**Alex**: Hi");
  assert.deepEqual(parseEntries(en).map((e) => [e.ms, e.text, e.id]), [[0, "Hello everyone", "t000000"]]);
});

test("识别提示词：按识别服务或账号的语言写", () => {
  assert.equal(hintPrompt(["Ardelva", "Q4"], "en"), "The following terms may come up in this conversation: Ardelva, Q4.");
  assert.equal(hintPrompt(["陆家嘴"], "zh"), "以下对话中可能出现这些词：陆家嘴。");
  assert.equal(hintPrompt(["陆家嘴"]), "以下对话中可能出现这些词：陆家嘴。");
});

test("邮件分类：内部值不变，每个分类都有英文显示名", () => {
  for (const c of CATEGORIES) assert.ok(CATEGORY_EN[c]);
  assert.equal(CATEGORY_EN["需要回复"], "Needs reply");
});
