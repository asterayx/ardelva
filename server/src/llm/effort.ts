// 按问题自动选择思考强度（reasoning effort）。
// 默认仅在已验证可选档位时自动判断。
// 服务商的 effort 设为 auto 时，每一轮按用户这条消息的内容挑一档：简单的 low、一般的 medium、复杂的 high。
// 只用规则判断，不额外请求模型，不增加延迟。放在服务器上做，网页、iOS、定时任务都用同一套判断。
import type { Attachment, Provider } from "../protocol";

export type EffortLevel = "low" | "medium" | "high";

/// 用户明确要求（优先于其他判断）
const ASK_DEEP = /(仔细|认真|深入|好好)(想|思考|分析)|深度思考|一步一步|step[\s-]*by[\s-]*step|think (hard|carefully|deeply)/i;
const ASK_QUICK = /(简单|简短|快速|直接)(说|讲|回答|答|点)|一句话|不用(解释|展开)|(briefly|quick(ly)? answer|tl;?dr)/i;

/// 需要认真推理的任务
const HARD = new RegExp([
  "分析", "对比", "比较一下", "评估", "推导", "证明", "求解", "计算", "算一下", "算算", "估算",
  "规划", "计划", "方案", "策略", "设计", "架构", "优化", "重构", "调试", "排查", "报错", "bug", "debug",
  "代码", "编程", "程序", "函数", "算法", "脚本", "正则", "sql", "python", "javascript", "typescript",
  "数学", "方程", "积分", "概率", "统计", "论文", "研究", "调研",
  "写一篇", "写篇", "撰写", "起草", "改写", "润色", "审阅", "审查", "总结一下这", "梳理",
  "利弊", "优缺点", "权衡", "该不该", "怎么选", "如何选择",
  "analy[sz]", "compare", "prove", "derive", "solve", "calculat", "estimate", "plan", "strateg", "design",
  "architect", "optimi[sz]", "refactor", "debug", "algorithm", "trade-?off", "pros and cons", "essay", "draft",
].join("|"), "i");

/// 闲聊、确认、简单指令
const TRIVIAL = /^(你好|您好|嗨|hi|hello|hey|早上好|早安|晚安|晚上好|午安|谢谢|多谢|感谢|thanks?|thank you|好的?|好吧|ok(ay)?|嗯+|哦+|收到|明白了?|知道了|可以|行|没问题|对|是的?|不是|不用了?|算了|再见|拜拜|bye)[\s!！。.~～,，?？]*$/i;

/// 接着上一轮做：沿用中等强度，避免把正在做的复杂任务降成 low
const CONTINUE = /^(继续|接着|然后呢?|还有呢?|go on|continue|next)[\s!！。.~～,，?？]*$/i;

/// 字数：中文一个字算一个，英文按词
function size(text: string): number {
  const cjk = (text.match(/[㐀-鿿豈-﫿]/g) ?? []).length;
  const words = text.replace(/[㐀-鿿豈-﫿]/g, " ").split(/\s+/).filter(Boolean).length;
  return cjk + words;
}

export interface EffortInput {
  text: string;
  attachments?: Pick<Attachment, "kind">[] | null;
  /// 定时任务自动发出的消息
  scheduled?: boolean;
}

export function classifyEffort({ text, attachments, scheduled }: EffortInput): EffortLevel {
  const t = text.trim();
  if (ASK_DEEP.test(t)) return "high";
  if (ASK_QUICK.test(t)) return "low";
  const docs = (attachments ?? []).filter((a) => a.kind !== "image").length;
  const images = (attachments ?? []).length - docs;
  const n = size(t);
  if (/```|\$\$|\\\(|\\\[|\\frac|\\sum|\\int/.test(t)) return "high"; // 代码、公式
  if (HARD.test(t)) return n <= 6 && !docs ? "medium" : "high";       // 「分析一下」这种很短的也至少 medium
  if (docs) return n > 20 ? "high" : "medium";                         // 文档：问得具体就认真读，只问「讲了什么」用 medium
  if (n > 300) return "high";
  if (scheduled) return "medium";
  if (CONTINUE.test(t)) return "medium";
  if (TRIVIAL.test(t)) return "low";
  if (images) return "medium";
  return n <= 30 ? "low" : "medium";
}

export function autoEffort(p:Provider):boolean { return p.effort==="auto"; }
export const EFFORT_LEVELS: readonly EffortLevel[] = ["low","medium","high"];
export const EFFORT_CHOICES = ["none","minimal","low","medium","high","xhigh","max"] as const;
export type EffortChoiceValue = typeof EFFORT_CHOICES[number];
const LADDER:readonly string[]=EFFORT_CHOICES;

/// 把档位换成 allowed 里最接近的：同档优先，没有就往高找一档（medium → high、none → low），再没有往低找
export function nearestEffort(effort: string, allowed: readonly string[]): string {
  if (allowed.includes(effort)) return effort;
  const i = LADDER.indexOf(effort);
  if (i < 0) return effort;
  for (let j = i + 1; j < LADDER.length; j++) if (allowed.includes(LADDER[j])) return LADDER[j];
  for (let j = i - 1; j >= 0; j--) if (allowed.includes(LADDER[j])) return LADDER[j];
  return effort;
}

// Unverified providers retain their explicitly configured effort only.
export function resolveEffort(p: Provider, pick: () => EffortLevel, override?: string | null,
    verified?: readonly EffortChoiceValue[]): string | null {
  if (verified && !verified.length) return null;
  if (!verified && !p.effort) return null;
  if (override && EFFORT_CHOICES.some(v=>v===override))
    return verified ? nearestEffort(override, verified) : override;
  const value = !p.effort || autoEffort(p) ? pick() : p.effort;
  return verified ? nearestEffort(value, verified) : value;
}
