import { MEMORY_CATEGORIES, type MemoryItem, type MemoryOp } from "./model";

// MARK: 字符串小工具（按 Unicode 码点计数，接近 Swift 的 Character）

export const cpLen = (s: string): number => {
  let n = 0;
  for (const _ of s) n++;
  return n;
};

export const cpPrefix = (s: string, n: number): string => {
  if (s.length <= n) return s;
  let out = "";
  let i = 0;
  for (const ch of s) {
    if (i++ >= n) break;
    out += ch;
  }
  return out;
};

export const cpSuffix = (s: string, n: number): string => {
  if (n <= 0) return "";
  const arr = Array.from(s);
  return arr.length <= n ? s : arr.slice(arr.length - n).join("");
};

// MARK: 日期格式

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string, weekday: boolean): Intl.DateTimeFormat {
  const key = `${tz}|${weekday}`;
  let f = fmtCache.get(key);
  if (!f) {
    const opts: Intl.DateTimeFormatOptions = {
      timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    };
    if (weekday) opts.weekday = "short";
    try {
      f = new Intl.DateTimeFormat("zh-CN", opts);
    } catch {
      f = new Intl.DateTimeFormat("zh-CN", { ...opts, timeZone: "Asia/Shanghai" });
    }
    fmtCache.set(key, f);
  }
  return f;
}

function parts(ms: number, tz: string, weekday: boolean): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of formatter(tz, weekday).formatToParts(new Date(ms))) out[p.type] = p.value;
  return out;
}

/// yyyy-MM-dd
export function ymd(ms: number, tz: string): string {
  const p = parts(ms, tz, false);
  return `${p.year}-${p.month}-${p.day}`;
}

/// yyyy-MM-dd HH:mm EEE（与 iOS 的 DateParse.display 一致，例如 2026-12-04 10:30 周五）
export function displayDate(ms: number, tz: string): string {
  const p = parts(ms, tz, true);
  const hour = p.hour === "24" ? "00" : p.hour;
  return `${p.year}-${p.month}-${p.day} ${hour}:${p.minute} ${p.weekday}`;
}

// MARK: 提示词

/// 记忆提取、整理、文档上下文增强用到的提示词，以及解析模型输出的 JSON
export const opsFormat = `只输出一个 JSON 对象，不要输出其他文字、不要用代码块：
{"operations":[
  {"op":"add","content":"……","category":"类别","core":false},
  {"op":"update","id":"已有记忆的 id","content":"更新后的完整内容","category":"类别","core":true},
  {"op":"delete","id":"已有记忆的 id","reason":"原因"}
]}
没有需要修改的就输出 {"operations":[]}。
category 只能是：${MEMORY_CATEGORIES.join("、")}。`;

export const extractSystem = `你是个人助理的记忆管理模块。根据最近一轮对话，决定长期记忆库需要新增、修改或删除哪些条目。

要记住的：用户本人的长期信息——身份、家庭和重要的人、所在地、工作与项目、偏好与习惯、健康状况、目标、未来的计划和约定（写明具体日期）、用户明确要求记住的事。
不要记住的：一次性的问题和任务细节、助理自己说的通用知识、闲聊、密码和 API Key 等机密、已经在记忆里的内容。

规则：
1. 每条记忆只写一件事，用第三人称「用户……」，简洁完整，脱离对话也能看懂。
2. 相对时间（明天、下周五）换算成具体日期。
3. 新信息和已有记忆冲突或是它的更新时，用 update 修改那一条，不要新增重复条目；已经失效的用 delete。
4. core=true 只给最基本、几乎每次对话都用得上的信息（称呼、所在城市、职业、家庭成员、关键偏好），总数保持在 20 条以内。
5. 宁缺毋滥：不确定是否值得长期记住的，不要记。

` + opsFormat;

export const consolidateSystem = `你是个人助理的记忆管理模块，现在做定期整理。检查下面所有记忆：
1. 合并重复或高度相似的条目：update 保留其中一条为合并后的完整内容，delete 其余的。
2. 修正互相矛盾的条目：以更新时间较新的为准。
3. 删除已经过期且以后没有参考价值的计划和日程（对照当前时间）。
4. 调整 core：只保留最基本、几乎每次对话都需要的信息，总数不超过 20 条。
5. 修正分类错误。内容没有问题的条目不要动。

` + opsFormat;

export const docSummarySystem = "用 3 到 5 句话概括这份文档：它是什么、讲了哪些主要内容、涉及的关键人物/项目/日期/数字。只输出概括。";

export const chunkContextSystem = "你在为检索系统给文档片段写说明。用一到两句话说明这一段在整份文档中的位置和主要内容，补全片段里省略的主语和指代（例如是哪个项目、哪个季度）。只输出说明，不要复述原文。";

export const vocabSystem = `你在为语音识别准备热词表。从下面的记忆里找出语音识别容易听错、写错的词：人名、昵称、地名、公司/机构/学校名、产品和项目名、品牌、专业术语、外文词和缩写。
要求：
- 只要专有名词和术语，不要常用词，也不要整句话。
- 按重要性和出现频率从高到低排列，最多 80 个。
- 保持记忆里的原始写法，每个词不超过 12 个字。
只输出 JSON：{"terms": ["词1", "词2"]}`;

/// 一条记忆在提示词里的写法
export function line(m: MemoryItem, tz: string): string {
  return `[${m.id}]（${m.category}${m.core ? "，核心" : ""}，更新于 ${ymd(m.updated, tz)}）${m.content}`;
}

function jsonObject(text: string): Record<string, unknown> | null {
  const s = text.trim();
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start < 0 || end < 0 || start >= end) return null;
  try {
    const obj = JSON.parse(s.slice(start, end + 1));
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

/// 从模型输出中取出热词列表
export function parseTerms(text: string): string[] | null {
  const obj = jsonObject(text);
  if (!obj || !Array.isArray(obj.terms)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of obj.terms) {
    if (typeof v !== "string") continue;
    const t = v.trim();
    if (!t || cpLen(t) > 20) continue;
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
    if (out.length >= 100) break;
  }
  return out;
}

/// 从模型输出中取出 operations（容忍代码块、前后多余文字）
export function parseOps(text: string): MemoryOp[] | null {
  const obj = jsonObject(text);
  if (!obj || !Array.isArray(obj.operations)) return null;
  const list = obj.operations as unknown[];
  if (!list.every((d) => d && typeof d === "object" && !Array.isArray(d))) return null;
  const out: MemoryOp[] = [];
  for (const raw of list as Record<string, unknown>[]) {
    const op = typeof raw.op === "string" ? raw.op.toLowerCase() : "";
    if (!["add", "update", "delete"].includes(op)) continue;
    let category = typeof raw.category === "string" ? raw.category : null;
    if (category !== null && !MEMORY_CATEGORIES.includes(category)) category = "其他";
    out.push({
      op,
      id: typeof raw.id === "string" ? raw.id : null,
      content: typeof raw.content === "string" ? raw.content.trim() : null,
      category,
      core: typeof raw.core === "boolean" ? raw.core : null,
      reason: typeof raw.reason === "string" ? raw.reason : null,
    });
  }
  return out;
}

/// 文档切块：按段落累积到约 1200 字，相邻块重叠约 150 字
export function chunkText(text: string, size = 1200, overlap = 150): string[] {
  const chunks: string[] = [];
  let cur = "";
  const push = () => {
    const t = cur.trim();
    if (t) chunks.push(t);
    cur = cpSuffix(cur, overlap);
  };
  for (const para of text.replace(/\r\n/g, "\n").split("\n")) {
    const plen = cpLen(para);
    if (cpLen(cur) + plen > size && cpLen(cur) > overlap) push();
    if (plen > size) {
      let rest = Array.from(para);
      while (rest.length > 0) {
        const n = size - Math.min(cpLen(cur), overlap);
        const take = rest.slice(0, n);
        cur += take.join("");
        rest = rest.slice(take.length);
        if (rest.length > 0) push();
      }
      cur += "\n";
    } else {
      cur += para + "\n";
    }
  }
  const t = cur.trim();
  if (t && (chunks.length === 0 || cpLen(t) > overlap)) chunks.push(t);
  return chunks;
}
