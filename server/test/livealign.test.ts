import { test } from "node:test";
import assert from "node:assert/strict";
import { extendPreview, alignedEnd, cutPreview, joinPreview, liveTail, previewBehind, resumePreview, trimAligned } from "../web/lib/livealign";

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

test("灰字：末字同音替换不应当作下一句的开头", () => {
  assert.equal(liveTail("第一句。", "第一据。第二句。"), "第二句。");
});

test("灰字：实时识别落后超过保留窗口时，等追上后再裁剪", () => {
  const fin = "开始" + "中间".repeat(45) + "结束";
  const rt = fin.slice(0, 40);
  const t = trimAligned(fin, rt, 20);
  assert.equal(liveTail(t.fin, t.rt + fin.slice(40) + "后续"), "后续");
});

test("灰字：重连后多了标点也不能把末字挤掉", () => {
  const current = "这段路频繁的途经多处偏僻的边。";
  const delayed = "这段路，频繁的。途经多处偏僻的";
  assert.equal(previewBehind(current, delayed), true);
  assert.equal(previewBehind(current, delayed + "边远地区。"), false);
  assert.equal(previewBehind("Hello world", "Hello, worl"), true);
});

test("灰字：实时稿前面多一个字，迟到的定稿末尾不能闪现", () => {
  const fin = "1789年王后玛丽·安托瓦内特。";
  const rt = "一七八九。九年王后玛丽·安托瓦。马";
  assert.equal(liveTail(fin, rt + "内"), "");
  assert.equal(liveTail(fin, rt + "内特"), "");
  assert.equal(liveTail(fin, rt + "内特和"), "和");
  assert.equal(liveTail("可以。", "可以。可以。"), "可以。");
});

test("灰字：停滞回显纠正的字不会被恢复后的流式前缀再次覆盖", () => {
  const corrected = "自然主义者和哲学家关注古典文本，特别是拉丁文版的《圣经》。";
  const stream = "自然主义者和哲学。学家关注古典文本，特别是拉丁文版的《圣经》。";
  assert.equal(resumePreview(corrected, stream + "警方说"), corrected + "警方说");
  assert.equal(resumePreview(corrected, stream + stream), stream + stream);
  assert.equal(resumePreview("然而，我们百分之八十的商品在。", "然而，我。我们百分之八十的商品"), "然而，我们百分之八十的商品在。");
  assert.equal(resumePreview("开始了茶。", "开始了长达"), "开始了长达");
});

test("听写：静音切点落在实时句尾之前，只保留能唯一定位的尾字", () => {
  const body = "他们的两个孩子，玛丽和四岁的。";
  const carry = cutPreview(body, "他们的两个孩子、玛丽和四岁的路易斯·查尔斯。");
  assert.equal(carry, "路易斯·查尔斯。");
  assert.equal(joinPreview(carry, "以及国王的妹妹"), "路易斯·查尔斯。以及国王的妹妹");
  assert.equal(joinPreview(carry, "路易斯"), carry);
  assert.equal(joinPreview(carry, "查尔斯以及"), "路易斯·查尔斯以及");
  assert.equal(joinPreview(carry, "路易斯查尔斯以及"), "路易斯查尔斯以及");
  assert.equal(cutPreview(body, body), "");
  assert.equal(cutPreview(body, body + body + "多余"), "");
  assert.equal(cutPreview("第一句", "第二句"), "");
  assert.equal(cutPreview(body, body + "很长".repeat(10)), "");
  const dense = "第0058句。第0059句。第0060句。";
  assert.equal(cutPreview("第0056句。第0057句。", "第0056句。第0057句。" + dense), dense);
  assert.equal(cutPreview("第0056句。第0057句。", "第0055句。第0057句。" + dense), "");
});

test("听写：Opus 灰字与正文数字格式不同也保留切点后的人名", () => {
  const text = "两个孩子——十一岁的玛丽·特蕾莎和四岁的。";
  const live = "两个孩子，11岁的玛丽·特蕾莎和4岁的路易斯·查尔斯。";
  assert.equal(cutPreview(text, live), "路易斯·查尔斯。");
  assert.equal(cutPreview(text, live.replace("4岁", "5岁")), "");
});

test("听写：短回显只拼接唯一重叠，保留原文标点，允许纠正末尾两字", () => {
  assert.equal(extendPreview("前言，新的工作计划今天。", "工作计划今天开始。"), "前言，新的工作计划今天开始。");
  assert.equal(extendPreview("项目：上线时间定在周五。", "上线时间定在周四下午。"), "项目：上线时间定在周四下午。");
  assert.equal(extendPreview("Try the new feature.", "NEW feature now."), "Try the new feature now.");
  assert.equal(extendPreview("准备工作已经完成", "下一段完全不同"), undefined);
  assert.equal(extendPreview("完成检查完成检查完成检查", "完成检查完成检查下一步"), undefined);
  assert.equal(extendPreview("准备工作已经完成", "准备工作已经完成。准备工作已经完成。"), undefined);
  assert.equal(extendPreview("准备工作已经完成", "工作已经完成。"), undefined);
});
