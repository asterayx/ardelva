// 按问题自动选择思考强度（reasoning effort）。
// 推理模型不指定时通常按 high 思考（Inkling 2 Small 默认就是 high），连「你好」也要想很久。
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

/// 这个服务商是否按问题自动选择：effort 设为 auto；Inkling 没设时也自动（它不指定时按 high 思考）
export function autoEffort(p: Provider): boolean {
  if (p.effort === "auto") return true;
  return !p.effort && /inkling/i.test(p.model);
}

export const EFFORT_LEVELS: readonly EffortLevel[] = ["low", "medium", "high"];

/// 手动可选、随消息发送的档位（各服务商实际接受的见 effortChoices）
export const EFFORT_CHOICES = ["low", "medium", "high", "max"] as const;
export type EffortChoiceValue = typeof EFFORT_CHOICES[number];

/// 由低到高的全部档位，用来把服务不接受的档位换成最接近的
const LADDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/// Inkling 只接受 low、high、max（不传按 high 思考）：medium、none、minimal、xhigh 都返回 400
const INKLING_LEVELS = ["low", "high", "max"] as const;

/// 服务商接受的 reasoning_effort；null 表示不知道，按原样发送
export function effortLevels(p: Pick<Provider, "model">): readonly string[] | null {
  return /inkling/i.test(p.model) ? INKLING_LEVELS : null;
}

/// 输入框旁可选的档位（不含「自动」）
export function effortChoices(p: Pick<Provider, "model">): readonly EffortChoiceValue[] {
  return effortLevels(p) ? INKLING_LEVELS : ["low", "medium", "high"];
}

/// 把档位换成 allowed 里最接近的：同档优先，没有就往高找一档（medium → high、none → low），再没有往低找
export function nearestEffort(effort: string, allowed: readonly string[]): string {
  if (allowed.includes(effort)) return effort;
  const i = LADDER.indexOf(effort);
  if (i < 0) return effort;
  for (let j = i + 1; j < LADDER.length; j++) if (allowed.includes(LADDER[j])) return LADDER[j];
  for (let j = i - 1; j >= 0; j--) if (allowed.includes(LADDER[j])) return LADDER[j];
  return effort;
}

/// 实际发给这个服务商的档位：已知接受哪几档的，换成最接近的一档
export function sendableEffort(p: Pick<Provider, "model">, effort: string | null): string | null {
  const levels = effortLevels(p);
  return effort && levels ? nearestEffort(effort, levels) : effort;
}

/// 一次请求实际使用的 effort：
/// - 用户在输入框旁手动选了档位（override）：服务商支持思考强度（自动或设了固定值）时以用户选的为准
/// - 服务商是自动：用 pick() 的结果
/// - 否则用服务商里固定的值（空表示不传）
export function resolveEffort(p: Provider, pick: () => EffortLevel, override?: string | null): string | null {
  const supported = autoEffort(p) || !!p.effort;
  if (override && supported && (EFFORT_CHOICES as readonly string[]).includes(override)) return sendableEffort(p, override);
  if (autoEffort(p)) return sendableEffort(p, pick());
  return sendableEffort(p, p.effort || null);
}

/// 客户端能否在输入框旁手动选档：服务商支持思考强度时才显示
export function effortSelectable(p: Provider | undefined | null): boolean {
  return !!p && (autoEffort(p) || !!p.effort);
}
