// 待办：Obsidian Tasks 的写法。服务器、网页共用；iOS 有同样的实现（Ardelva/Notes/NoteTodo.swift），
// 用例见 test/fixtures/note-todo.json。
//
//   - [ ] 交报价单 ⏫ 🔁 every week 🛫 2026-12-01 ⏳ 2026-12-08 📅 2026-12-10 ➕ 2026-11-30 ✅ 2026-12-09 ^abc
//
// 📅 到期  ⏳ 计划在哪天做  🛫 开始  ✅ 完成  ➕ 创建  ❌ 取消；优先级 🔺 最高 ⏫ 高 🔼 中 🔽 低 ⏬ 最低；🔁 重复
// 重复规则：every day / every 3 days / every week / every week on Monday, Friday / every weekday / every month /
// every month on the 15th / every month on the last / every year / every 2 weeks …，末尾加 when done 表示从完成那天算。
// 也认中文：每天 / 每 3 天 / 每周 / 每周一、五 / 工作日 / 每月 / 每月 15 日 / 每月最后一天 / 每年 / 每 2 周，末尾「完成后」。

import { parseTags } from "./paths";

export type DateField = "due" | "scheduled" | "start" | "done" | "created" | "cancelled";
export type Priority = "highest" | "high" | "medium" | "low" | "lowest";

export interface NoteTask {
  /// 第几行（从 0 开始）
  line: number;
  /// 这一行原文
  raw: string;
  indent: string;
  /// [ ] 里的字符：" " 未完成，x/X 完成，- 取消，/ 进行中
  status: string;
  done: boolean;
  cancelled: boolean;
  /// 去掉日期、优先级、重复、块 ID 之后的描述（保留 #标签、[[链接]]）
  text: string;
  due: string | null;
  scheduled: string | null;
  start: string | null;
  doneDate: string | null;
  created: string | null;
  cancelledDate: string | null;
  priority: Priority | null;
  recurrence: string | null;
  blockId: string | null;
  tags: string[];
}

const DATE_SIGNS: Record<DateField, string[]> = {
  due: ["📅", "📆", "🗓"],
  scheduled: ["⏳", "⌛"],
  start: ["🛫"],
  done: ["✅"],
  created: ["➕"],
  cancelled: ["❌"],
};
/// 写回时用的符号
export const FIELD_SIGN: Record<DateField, string> = { due: "📅", scheduled: "⏳", start: "🛫", done: "✅", created: "➕", cancelled: "❌" };
const PRIORITY_SIGNS: [string, Priority][] = [["🔺", "highest"], ["⏫", "high"], ["🔼", "medium"], ["🔽", "low"], ["⏬", "lowest"]];
export const PRIORITY_SIGN: Record<Priority, string> = { highest: "🔺", high: "⏫", medium: "🔼", low: "🔽", lowest: "⏬" };
/// 给助理看的优先级名字（工具结果是中文，免得回答里冒出 Highest / High）
export const PRIORITY_NAME: Record<Priority, string> = { highest: "最高", high: "高", medium: "中", low: "低", lowest: "最低" };
/// 排序：数字小的在前（没有优先级排在「中」和「低」之间，和 Obsidian Tasks 一致）
export const PRIORITY_RANK: Record<Priority | "none", number> = { highest: 0, high: 1, medium: 2, none: 3, low: 4, lowest: 5 };

const ALL_SIGNS = [...Object.values(DATE_SIGNS).flat(), ...PRIORITY_SIGNS.map(([s]) => s), "🔁"];
const signAlt = ALL_SIGNS.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");

export const TASK_LINE = /^(\s*)(?:[-*+]|\d+[.)]) \[(.)\](?: (.*))?$/;
const VS = "\\uFE0F?";
const DATE_RE: [DateField, RegExp][] = (Object.keys(DATE_SIGNS) as DateField[]).map((f) =>
  [f, new RegExp(`\\s*(?:${DATE_SIGNS[f].join("|")})${VS}\\s*(\\d{4}-\\d{2}-\\d{2})`, "gu")]);
const PRIORITY_RE = new RegExp(`(?:^|\\s)(${PRIORITY_SIGNS.map(([s]) => s).join("|")})${VS}(?=\\s|$)`, "u");
const RECUR_RE = new RegExp(`\\s*🔁${VS}\\s*(.*?)(?=\\s*(?:${signAlt})|\\s+@[\\p{L}\\p{N}_.-]+(?=\\s|$)|\\s+\\^[A-Za-z0-9-]+\\s*$|\\s*$)`, "u");
const BLOCK_RE = /\s\^([A-Za-z0-9-]+)\s*$/;
const INTERNAL_TASK_TOKEN_RE = /(?:^|\s)(?:#gtd\/(?:inbox|next|waiting|someday|reference)|@(?:captured|deadline|remind|follow|estimate|context|owner|energy|project)\([^()]*\))(?=\s|$)/g;

/// 校验 YYYY-MM-DD 是否为真实公历日期（拒绝 2027-02-29、2027-04-31、2026-13-01 等，接受闰日 2028-02-29）
export function isValidYmd(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const y = +s.slice(0, 4), m = +s.slice(5, 7), d = +s.slice(8, 10);
  if (m < 1 || m > 12 || d < 1) return false;
  const max = m === 2
    ? ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28)
    : [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m];
  return d <= max;
}

/// 展示前清理待办行里的内部元数据标记（#gtd/*、@captured(...) 等内部属性、行尾 ^block-id），保留正文和日期/优先级/重复
export function stripInternalTaskTokens(markdown: string): string {
  const lines = markdown.split("\n");
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const cr = raw.endsWith("\r") ? "\r" : "";
    const line = cr ? raw.slice(0, -1) : raw;
    const f = /^\s*(```+|~~~+)/.exec(line)?.[1];
    if (fence) {
      if (f && f[0] === fence[0] && f.length >= fence.length) fence = null;
      continue;
    }
    if (f) {
      fence = f;
      continue;
    }
    const m = /^(\s*(?:[-*+]|\d+[.)]) \[.\])(?: (.*))?$/.exec(line);
    if (!m || m[2] === undefined) continue;
    let body = m[2].replace(BLOCK_RE, "");
    body = body.replace(INTERNAL_TASK_TOKEN_RE, " ");
    // 连续的内部标记可能因为共享空格边界需要再扫一遍
    body = body.replace(INTERNAL_TASK_TOKEN_RE, " ");
    const cleaned = body.replace(/[ \t]{2,}/g, " ").trim();
    lines[i] = (cleaned ? `${m[1]} ${cleaned}` : m[1]) + cr;
  }
  return lines.join("\n");
}

/// 解析一行；不是待办返回 null
export function parseTaskLine(raw: string, line = 0): NoteTask | null {
  const m = TASK_LINE.exec(raw);
  if (!m) return null;
  let body = m[3] ?? "";
  const t: NoteTask = {
    line, raw, indent: m[1], status: m[2], done: m[2] === "x" || m[2] === "X", cancelled: m[2] === "-",
    text: "", due: null, scheduled: null, start: null, doneDate: null, created: null, cancelledDate: null,
    priority: null, recurrence: null, blockId: null, tags: [],
  };
  const b = BLOCK_RE.exec(body);
  if (b) { t.blockId = b[1]; body = body.slice(0, b.index); }
  const cut = (re: RegExp): RegExpExecArray | null => {
    const x = re.exec(body);
    if (x) body = body.slice(0, x.index) + " " + body.slice(x.index + x[0].length);
    return x;
  };
  const r = cut(RECUR_RE);
  if (r) t.recurrence = r[1].trim() || null;
  for (const [f, re] of DATE_RE) {
    re.lastIndex = 0;
    let x: RegExpExecArray | null;
    while ((x = re.exec(body)) !== null) {
      if (!isValidYmd(x[1])) continue;
      body = body.slice(0, x.index) + " " + body.slice(x.index + x[0].length);
      const v = x[1];
      if (f === "due") t.due = v; else if (f === "scheduled") t.scheduled = v; else if (f === "start") t.start = v;
      else if (f === "done") t.doneDate = v; else if (f === "created") t.created = v; else t.cancelledDate = v;
      break;
    }
  }
  const p = cut(PRIORITY_RE);
  if (p) t.priority = PRIORITY_SIGNS.find(([s]) => s === p[1])![1];
  if (/(?:^|\s)#gtd\/(?:inbox|next|waiting|someday|reference)(?=\s|$)/.test(body)) {
    body = body.replace(INTERNAL_TASK_TOKEN_RE, " ").replace(INTERNAL_TASK_TOKEN_RE, " ");
  }
  t.text = body.replace(/\s+/g, " ").trim();
  t.tags = parseTags(t.text);
  return t;
}

/// 笔记里的全部待办（跳过开头的属性和代码块）
export function parseTasks(md: string): NoteTask[] {
  const lines = md.split("\n");
  const out: NoteTask[] = [];
  let i = 0;
  if (lines[0]?.trimEnd() === "---") {
    const end = lines.findIndex((l, k) => k > 0 && l.trimEnd() === "---");
    if (end > 0) i = end + 1;
  }
  let fence: string | null = null;
  for (; i < lines.length; i++) {
    const l = lines[i];
    const f = /^\s*(```+|~~~+)/.exec(l)?.[1];
    if (fence) { if (f && f[0] === fence[0] && f.length >= fence.length) fence = null; continue; }
    if (f) { fence = f; continue; }
    const t = parseTaskLine(l.replace(/\r$/, ""), i);
    if (t) out.push(t);
  }
  return out;
}

/// 汇总页（待办清单、查询、日历订阅）里列出的待办：只有方括号、没写内容的不算（刚起了个头的空条目）
export function listedTasks(md: string): NoteTask[] {
  return parseTasks(md).filter((t) => t.text !== "");
}

// MARK: 改一行

/// 设置或去掉一个日期（value 为 null 去掉）。新加的放在行尾（块 ID 之前）
export function setTaskDate(raw: string, field: DateField, value: string | null): string {
  const re = new RegExp(`\\s?(?:${DATE_SIGNS[field].join("|")})${VS}\\s*\\d{4}-\\d{2}-\\d{2}`, "u");
  if (re.test(raw)) return value ? raw.replace(re, (s) => s.replace(/\d{4}-\d{2}-\d{2}/, value)) : raw.replace(re, "");
  if (!value) return raw;
  return appendToken(raw, `${FIELD_SIGN[field]} ${value}`);
}

export function setTaskPriority(raw: string, p: Priority | null): string {
  const re = new RegExp(`\\s?(?:${PRIORITY_SIGNS.map(([s]) => s).join("|")})${VS}(?=\\s|$)`, "u");
  const without = raw.replace(re, "");
  return p ? appendToken(without, PRIORITY_SIGN[p]) : without;
}

function appendToken(raw: string, token: string): string {
  const b = BLOCK_RE.exec(raw);
  const head = b ? raw.slice(0, b.index) : raw.replace(/\s+$/, "");
  const tail = b ? raw.slice(b.index) : "";
  // 空的待办「- [ ]」：补上空格再加
  const sep = /\[.\]$/.test(head) || !/\s$/.test(head) ? " " : "";
  return head + sep + token + tail;
}

function setStatus(raw: string, s: string): string {
  return raw.replace(/^(\s*(?:[-*+]|\d+[.)]) \[).(\])/, `$1${s}$2`);
}

/// 勾选 / 取消勾选第 line 行的待办。完成时加 ✅ 今天；有 🔁 的在上面一行生成下一次（和 Obsidian Tasks 默认一致）。
/// 返回新全文和光标该往后挪多少行（插入了下一次时为 1）；那一行不是待办返回 null
export function toggleTask(md: string, line: number, today: string): { text: string; inserted: number } | null {
  const lines = md.split("\n");
  const cr = lines[line]?.endsWith("\r") ? "\r" : "";
  const raw = (lines[line] ?? "").replace(/\r$/, "");
  const t = parseTaskLine(raw, line);
  if (!t) return null;
  if (t.status === " " || t.status === "/") {
    const done = setTaskDate(setStatus(raw, "x"), "done", today);
    let inserted = 0;
    if (t.recurrence) {
      const next = nextOccurrence(t, today);
      if (next) {
        lines.splice(line, 0, next + cr);
        inserted = 1;
      }
    }
    lines[line + inserted] = done + cr;
    return { text: lines.join("\n"), inserted };
  }
  lines[line] = setTaskDate(setTaskDate(setStatus(raw, " "), "done", null), "cancelled", null) + cr;
  return { text: lines.join("\n"), inserted: 0 };
}

/// 把第 line 行待办的某个日期改掉
export function setTaskDateInNote(md: string, line: number, field: DateField, value: string | null): string | null {
  const lines = md.split("\n");
  const cr = lines[line]?.endsWith("\r") ? "\r" : "";
  const raw = (lines[line] ?? "").replace(/\r$/, "");
  if (!parseTaskLine(raw)) return null;
  lines[line] = setTaskDate(raw, field, value) + cr;
  return lines.join("\n");
}

/** 只接受本次保存命中的一行（重复任务为两行），绝不按行号再次切换。 */
export interface TaskUndo {
  id: string;
  rev: number;
  line: number;
  before: string;
  after: string[];
}

export function taskUndo(id: string, rev: number, line: number, before: string, after: string, inserted = 0): TaskUndo {
  return { id, rev, line, before: before.split("\n")[line], after: after.split("\n").slice(line, line + 1 + inserted) };
}

export function undoTaskChange(md: string, rev: number, undo: TaskUndo): string | null {
  const { line, before, after } = undo;
  if (undo.rev !== rev || !Number.isInteger(line) || line < 0 || typeof before !== "string" ||
      /[\r\n]/.test(before.replace(/\r$/, "")) || !parseTaskLine(before.replace(/\r$/, "")) ||
      !Array.isArray(after) || (after.length !== 1 && after.length !== 2)) return null;
  const lines = md.split("\n");
  if (!after.every((text, i) => typeof text === "string" && lines[line + i] === text && parseTaskLine(text.replace(/\r$/, "")))) return null;
  lines.splice(line, after.length, before);
  return lines.join("\n");
}

// MARK: 日期

const DAY = 86_400_000;
export const toDay = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
export const fromDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const addDays = (s: string, n: number) => fromDay(toDay(s) + n * DAY);
const weekday = (s: string) => new Date(toDay(s)).getUTCDay();
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); // m 从 0 开始

// MARK: 重复

export interface Recurrence {
  unit: "day" | "week" | "month" | "year";
  interval: number;
  /// 每周的哪几天（0 = 周日）
  weekdays: number[] | null;
  /// 每月的几号；-1 = 最后一天
  monthDay: number | null;
  whenDone: boolean;
}

const EN_DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const ZH_DAYS: Record<string, number> = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };
const ZH_NUM: Record<string, number> = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

export function parseRecurrence(src: string): Recurrence | null {
  let s = src.trim().toLowerCase().replace(/\s+/g, " ");
  let whenDone = false;
  if (/\s*when done$/.test(s)) { whenDone = true; s = s.replace(/\s*when done$/, ""); }
  if (/\s*完成后$/.test(s)) { whenDone = true; s = s.replace(/\s*完成后$/, ""); }
  const base = { weekdays: null, monthDay: null, whenDone };
  // 英文
  let m = /^every (?:(\d+) )?(day|week|month|year)s?(?: on (.+))?$/.exec(s);
  if (m) {
    const interval = Math.max(1, Number(m[1] ?? 1));
    const unit = m[2] as Recurrence["unit"];
    const on = m[3]?.trim();
    if (!on) return { unit, interval, ...base };
    if (unit === "week") {
      const days = on.split(/\s*(?:,|and)\s*/).map((d) => EN_DAYS.findIndex((x) => x.startsWith(d.slice(0, 3)))).filter((d) => d >= 0);
      return days.length ? { unit, interval, ...base, weekdays: [...new Set(days)].sort() } : null;
    }
    if (unit === "month") {
      if (/^the last( day)?$/.test(on)) return { unit, interval, ...base, monthDay: -1 };
      const d = /^the (\d{1,2})(?:st|nd|rd|th)?$/.exec(on);
      return d && +d[1] >= 1 && +d[1] <= 31 ? { unit, interval, ...base, monthDay: +d[1] } : null;
    }
    return null;
  }
  if (s === "every weekday") return { unit: "week", interval: 1, ...base, weekdays: [1, 2, 3, 4, 5] };
  m = /^every ((?:sun|mon|tue|wed|thu|fri|sat)[a-z]*(?:\s*(?:,|and)\s*(?:sun|mon|tue|wed|thu|fri|sat)[a-z]*)*)$/.exec(s);
  if (m) {
    const days = m[1].split(/\s*(?:,|and)\s*/).map((d) => EN_DAYS.findIndex((x) => x.startsWith(d.slice(0, 3))));
    return { unit: "week", interval: 1, ...base, weekdays: [...new Set(days)].sort() };
  }
  // 中文
  s = s.replace(/\s/g, "");
  if (s === "工作日" || s === "每个工作日" || s === "每工作日") return { unit: "week", interval: 1, ...base, weekdays: [1, 2, 3, 4, 5] };
  m = /^每(\d+|[一两二三四五六七八九十])?个?(天|日|周|星期|礼拜|月|年)(.*)$/.exec(s);
  if (!m) return null;
  const interval = m[1] ? (ZH_NUM[m[1]] ?? Number(m[1])) : 1;
  const unit: Recurrence["unit"] = m[2] === "天" || m[2] === "日" ? "day" : m[2] === "月" ? "month" : m[2] === "年" ? "year" : "week";
  const rest = m[3];
  if (!rest) return { unit, interval, ...base };
  if (unit === "week") {
    const days = [...rest.replace(/^[的]/, "").replace(/[周星期礼拜、，,和及]/g, "")].map((c) => ZH_DAYS[c]).filter((d) => d !== undefined);
    return days.length ? { unit, interval, ...base, weekdays: [...new Set(days)].sort() } : null;
  }
  if (unit === "month") {
    if (/^(的)?最后一天$/.test(rest)) return { unit, interval, ...base, monthDay: -1 };
    const d = /^(?:的)?(\d{1,2})(?:号|日)$/.exec(rest);
    return d && +d[1] >= 1 && +d[1] <= 31 ? { unit, interval, ...base, monthDay: +d[1] } : null;
  }
  return null;
}

/// 按规则从 from 算下一次的日期（严格晚于 from）
export function nextDate(r: Recurrence, from: string): string {
  if (r.unit === "day") return addDays(from, r.interval);
  if (r.unit === "week") {
    if (!r.weekdays?.length) return addDays(from, 7 * r.interval);
    const wd = weekday(from);
    const mon = (wd + 6) % 7; // 周一 = 0
    const order = (d: number) => (d + 6) % 7;
    const later = r.weekdays.map(order).filter((d) => d > mon).sort((a, b) => a - b)[0];
    if (later !== undefined) return addDays(from, later - mon);
    const first = Math.min(...r.weekdays.map(order));
    return addDays(from, 7 * r.interval - mon + first);
  }
  const y = +from.slice(0, 4), mo = +from.slice(5, 7) - 1, d = +from.slice(8, 10);
  const pad = (n: number) => String(n).padStart(2, "0");
  if (r.unit === "month") {
    const t = mo + r.interval;
    const ny = y + Math.floor(t / 12), nm = ((t % 12) + 12) % 12;
    const want = r.monthDay === -1 ? daysIn(ny, nm) : r.monthDay ?? d;
    // 指定了几号、而且这个月的那天还没到：就在这个月
    if (r.monthDay && r.monthDay !== -1 && r.monthDay > d && r.interval === 1 && r.monthDay <= daysIn(y, mo)) return `${y}-${pad(mo + 1)}-${pad(r.monthDay)}`;
    if (r.monthDay === -1 && d < daysIn(y, mo) && r.interval === 1) return `${y}-${pad(mo + 1)}-${pad(daysIn(y, mo))}`;
    return `${ny}-${pad(nm + 1)}-${pad(Math.min(want, daysIn(ny, nm)))}`;
  }
  const ny = y + r.interval;
  return `${ny}-${pad(mo + 1)}-${pad(Math.min(d, daysIn(ny, mo)))}`;
}

/// 下一次的那一行：状态清空，去掉 ✅ ❌，日期按规则顺延（各日期之间的间隔不变）；规则看不懂返回 null
export function nextOccurrence(t: NoteTask, today: string): string | null {
  const r = t.recurrence ? parseRecurrence(t.recurrence) : null;
  if (!r) return null;
  let line = setTaskDate(setTaskDate(setStatus(t.raw, " "), "done", null), "cancelled", null);
  line = line.replace(BLOCK_RE, ""); // 块 ID 留给原来那一条
  if (t.created) line = setTaskDate(line, "created", today);
  const ref = t.due ?? t.scheduled ?? t.start;
  if (!ref) return line;
  const next = nextDate(r, r.whenDone ? today : ref);
  const shift = (toDay(next) - toDay(ref)) / DAY;
  for (const f of ["due", "scheduled", "start"] as const) {
    const v = t[f];
    if (v) line = setTaskDate(line, f, addDays(v, shift));
  }
  return line;
}

// MARK: 汇总和分组

export type TaskGroup = "overdue" | "today" | "tomorrow" | "week" | "later" | "nodate";
export const GROUP_LABEL: Record<TaskGroup, string> = { overdue: "已过期", today: "今天", tomorrow: "明天", week: "7 天内", later: "以后", nodate: "无日期" };
export const GROUP_ORDER: TaskGroup[] = ["overdue", "today", "tomorrow", "week", "later", "nodate"];

/// 未完成的待办放进哪一组；还没到开始日（🛫）的返回 null（不显示）
export function taskGroup(t: Pick<NoteTask, "done" | "cancelled" | "due" | "scheduled" | "start">, today: string): TaskGroup | null {
  if (t.done || t.cancelled) return null;
  if (t.start && t.start > today && !(t.due && t.due <= today)) return null;
  if (t.due && t.due < today) return "overdue";
  if (t.due === today || (t.scheduled && t.scheduled <= today)) return "today";
  if (!t.due) return "nodate";
  if (t.due === addDays(today, 1)) return "tomorrow";
  if (t.due <= addDays(today, 7)) return "week";
  return "later";
}

/// 排序：到期日早的在前（没有到期日的最后），再按优先级、路径、行号
export function compareTasks<T extends Pick<NoteTask, "due" | "priority" | "line"> & { path?: string }>(a: T, b: T): number {
  if (a.due !== b.due) return !a.due ? 1 : !b.due ? -1 : a.due < b.due ? -1 : 1;
  const pa = PRIORITY_RANK[a.priority ?? "none"], pb = PRIORITY_RANK[b.priority ?? "none"];
  if (pa !== pb) return pa - pb;
  if ((a.path ?? "") !== (b.path ?? "")) return (a.path ?? "") < (b.path ?? "") ? -1 : 1;
  return a.line - b.line;
}

// MARK: 查询块 ```tasks

export interface TaskQuery {
  filters: ((t: NoteTask & { path: string }) => boolean)[];
  limit: number | null;
  sort: ("due" | "priority" | "path" | "scheduled" | "start")[];
  /// 看不懂的行
  errors: string[];
}

const PRIO_NAMES: Record<string, Priority | "none"> = { highest: "highest", high: "high", medium: "medium", none: "none", low: "low", lowest: "lowest" };

function dateWord(w: string, today: string): string | null {
  w = w.trim().toLowerCase();
  if (w === "today" || w === "今天") return today;
  if (w === "tomorrow" || w === "明天") return addDays(today, 1);
  if (w === "yesterday" || w === "昨天") return addDays(today, -1);
  return /^\d{4}-\d{2}-\d{2}$/.test(w) ? w : null;
}

/// 解析查询（每行一个条件，全部满足）。支持：not done / done / due|scheduled|starts [on|before|after|on or before|on or after] 日期，
/// due this week / next week，no due date / has due date，path includes / does not include，tag includes，
/// description includes，priority is high，limit 10，sort by due|priority|path|scheduled|start。日期：today / tomorrow / yesterday / 2026-12-10
export function parseTaskQuery(src: string, today: string): TaskQuery {
  const q: TaskQuery = { filters: [], limit: null, sort: [], errors: [] };
  const field = { due: "due", scheduled: "scheduled", starts: "start", start: "start", done: "doneDate" } as const;
  for (const rawLine of src.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const l = line.toLowerCase();
    let m: RegExpExecArray | null;
    if (l === "not done") { q.filters.push((t) => !t.done && !t.cancelled); continue; }
    if (l === "done") { q.filters.push((t) => t.done); continue; }
    if ((m = /^(no|has) (due|scheduled|start) date$/.exec(l))) {
      const f = m[2] === "start" ? "start" : m[2] as "due" | "scheduled";
      const want = m[1] === "has";
      q.filters.push((t) => !!t[f] === want);
      continue;
    }
    if ((m = /^(due|scheduled|starts|start) (this|next) week$/.exec(l))) {
      const f = field[m[1] as keyof typeof field];
      const mon = addDays(today, -((weekday(today) + 6) % 7) + (m[2] === "next" ? 7 : 0));
      const sun = addDays(mon, 6);
      q.filters.push((t) => { const v = t[f]; return !!v && v >= mon && v <= sun; });
      continue;
    }
    if ((m = /^(due|scheduled|starts|start|done)(?: (on or before|on or after|before|after|on|in))? (.+)$/.exec(l))) {
      const f = field[m[1] as keyof typeof field];
      const d = dateWord(m[3], today);
      if (d) {
        const op = m[2] ?? "on";
        q.filters.push((t) => {
          const v = t[f];
          if (!v) return false;
          return op === "before" ? v < d : op === "after" ? v > d : op === "on or before" ? v <= d : op === "on or after" ? v >= d : v === d;
        });
        continue;
      }
    }
    if ((m = /^path (includes|does not include) (.+)$/.exec(l))) {
      const s = m[2].trim(), not = m[1] !== "includes";
      q.filters.push((t) => t.path.toLowerCase().includes(s) !== not);
      continue;
    }
    if ((m = /^(?:tag|tags) (?:includes?|include) #?(.+)$/.exec(l))) {
      const s = m[1].trim();
      q.filters.push((t) => t.tags.some((x) => x.toLowerCase() === s || x.toLowerCase().startsWith(s + "/")));
      continue;
    }
    if ((m = /^description (includes|does not include) (.+)$/.exec(l))) {
      const s = m[2].trim(), not = m[1] !== "includes";
      q.filters.push((t) => t.text.toLowerCase().includes(s) !== not);
      continue;
    }
    if ((m = /^priority is (above |below )?(highest|high|medium|none|low|lowest)$/.exec(l))) {
      const want = PRIORITY_RANK[PRIO_NAMES[m[2]]];
      const op = m[1]?.trim();
      q.filters.push((t) => { const r = PRIORITY_RANK[t.priority ?? "none"]; return op === "above" ? r < want : op === "below" ? r > want : r === want; });
      continue;
    }
    if ((m = /^limit(?: to)? (\d+)(?: tasks?)?$/.exec(l))) { q.limit = Number(m[1]); continue; }
    if ((m = /^sort by (due|priority|path|scheduled|start)$/.exec(l))) { q.sort.push(m[1] as TaskQuery["sort"][number]); continue; }
    if (/^(group by|hide|show|short mode|explain)\b/.test(l)) continue; // Obsidian 的显示选项：忽略
    q.errors.push(line);
  }
  return q;
}

export function runTaskQuery<T extends NoteTask & { path: string }>(tasks: T[], src: string, today: string): { tasks: T[]; total: number; errors: string[] } {
  const q = parseTaskQuery(src, today);
  let out = tasks.filter((t) => q.filters.every((f) => f(t)));
  const keys = q.sort.length ? q.sort : ["due", "priority", "path"] as const;
  out = [...out].sort((a, b) => {
    for (const k of keys) {
      let c = 0;
      if (k === "priority") c = PRIORITY_RANK[a.priority ?? "none"] - PRIORITY_RANK[b.priority ?? "none"];
      else if (k === "path") c = a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
      else {
        const f = k === "start" ? "start" : k;
        const va = a[f], vb = b[f];
        c = va === vb ? 0 : !va ? 1 : !vb ? -1 : va < vb ? -1 : 1;
      }
      if (c) return c;
    }
    return a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1;
  });
  const total = out.length;
  if (q.limit !== null) out = out.slice(0, q.limit);
  return { tasks: out, total, errors: q.errors };
}

// MARK: 日历订阅（.ics）

const icsText = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

/// 一行超过 75 个字节要折行（RFC 5545）
function fold(line: string): string {
  const bytes = new TextEncoder();
  let out = "", cur = "";
  for (const ch of line) {
    if (bytes.encode(cur + ch).byteLength > (out ? 74 : 75)) { out += (out ? "\r\n " : "") + cur; cur = ""; }
    cur += ch;
  }
  return out + (out ? "\r\n " : "") + cur;
}

/// 有到期日、没完成的待办 → 全天事件。uid 用笔记 ID + 描述，改到期日不会变成新事件
export async function todoCalendar(tasks: (NoteTask & { path: string; noteId: string })[], opt: { name: string; url?: (noteId: string) => string; now?: Date }): Promise<string> {
  const stamp = (opt.now ?? new Date()).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Ardelva//Notes Tasks//ZH", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    `X-WR-CALNAME:${icsText(opt.name)}`, "REFRESH-INTERVAL;VALUE=DURATION:PT15M", "X-PUBLISHED-TTL:PT15M",
  ];
  const seen = new Map<string, number>();
  for (const t of tasks) {
    if (!t.due || t.done || t.cancelled) continue;
    const key = `${t.noteId}\n${t.text}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(key + (n > 1 ? `\n${n}` : ""))))]
      .map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 24);
    const name = t.path.split("/").pop()!.replace(/\.md$/i, "");
    const desc = `笔记：${t.path.replace(/\.md$/i, "")}` + (t.scheduled ? `\n计划：${t.scheduled}` : "") + (t.recurrence ? `\n重复：${t.recurrence}` : "");
    lines.push(
      "BEGIN:VEVENT", `UID:${hash}@ardelva-tasks`, `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${t.due.replace(/-/g, "")}`, `DTEND;VALUE=DATE:${addDays(t.due, 1).replace(/-/g, "")}`,
      `SUMMARY:${icsText(`☐ ${t.text || name}`)}`, `DESCRIPTION:${icsText(desc)}`,
      ...(opt.url ? [`URL:${opt.url(t.noteId)}`] : []),
      "TRANSP:TRANSPARENT", "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}

// MARK: 输入「@明天」时的补全

export interface TodoSuggestion {
  /// 列表里显示的文字，例如「明天」
  label: string;
  /// 右边的说明，例如「12月6日 周日」
  detail: string;
  /// 替换「@…」的内容，例如「📅 2026-12-06」
  insert: string;
}

const WEEK_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
export const shortDate = (d: string, today?: string) => {
  const md = `${+d.slice(5, 7)}月${+d.slice(8, 10)}日`;
  const y = today && d.slice(0, 4) !== today.slice(0, 4) ? `${d.slice(0, 4)}年` : "";
  return `${y}${md} ${WEEK_ZH[weekday(d)]}`;
};

/// 「明天」「周五」「下周一」「3天后」「12-20」「2026-12-20」→ 日期；看不懂返回 null
export function dateFromWord(w: string, today: string): string | null {
  const s = w.trim().toLowerCase().replace(/\s+/g, "");
  if (!s) return null;
  const fixed: Record<string, number> = { 今天: 0, today: 0, 明天: 1, tomorrow: 1, 后天: 2, dayaftertomorrow: 2, 大后天: 3, 昨天: -1, yesterday: -1 };
  if (s in fixed) return addDays(today, fixed[s]);
  const wd = weekday(today);
  // 英文：mon / monday / next mon / next monday / next week / next month / in 3 days / 2 weeks
  let e = /^(next)?(sun|mon|tue|wed|thu|fri|sat)[a-z]*$/.exec(s);
  if (e && EN_DAYS[EN_DAYS.findIndex((x) => x.startsWith(e![2]))].startsWith(s.replace(/^next/, ""))) {
    const target = EN_DAYS.findIndex((x) => x.startsWith(e![2]));
    if (e[1]) return addDays(addDays(today, 7 - ((wd + 6) % 7)), (target + 6) % 7);
    return addDays(today, (target - wd + 7) % 7);
  }
  if (s === "nextweek") return addDays(today, 7 - ((wd + 6) % 7));
  if (s === "nextmonth") return nextDate({ unit: "month", interval: 1, weekdays: null, monthDay: null, whenDone: false }, today);
  e = /^(?:in)?(\d{1,3})(days?|weeks?|months?)(?:later)?$/.exec(s);
  if (e) {
    const n = +e[1];
    if (e[2].startsWith("week")) return addDays(today, 7 * n);
    if (e[2].startsWith("month")) return nextDate({ unit: "month", interval: n, weekdays: null, monthDay: null, whenDone: false }, today);
    return addDays(today, n);
  }
  let m = /^(下)?(?:周|星期|礼拜)([一二三四五六日天])$/.exec(s);
  if (m) {
    const target = ZH_DAYS[m[2]];
    if (m[1]) {
      const mon = addDays(today, 7 - ((wd + 6) % 7)); // 下周一
      return addDays(mon, (target + 6) % 7);
    }
    return addDays(today, (target - wd + 7) % 7);
  }
  if (s === "下周") return addDays(today, 7 - ((wd + 6) % 7));
  if (s === "下个月" || s === "下月") return nextDate({ unit: "month", interval: 1, weekdays: null, monthDay: null, whenDone: false }, today);
  m = /^(\d{1,3})(天|日|d|周|w|个月)后?$/.exec(s);
  if (m) {
    const n = +m[1];
    if (m[2] === "周" || m[2] === "w") return addDays(today, 7 * n);
    if (m[2] === "个月") return nextDate({ unit: "month", interval: n, weekdays: null, monthDay: null, whenDone: false }, today);
    return addDays(today, n);
  }
  m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  const pad = (n: number) => String(n).padStart(2, "0");
  const valid = (y: number, mo: number, d: number) => mo >= 1 && mo <= 12 && d >= 1 && d <= daysIn(y, mo - 1);
  if (m) return valid(+m[1], +m[2], +m[3]) ? `${m[1]}-${pad(+m[2])}-${pad(+m[3])}` : null;
  m = /^(\d{1,2})(?:-|\/|月)(\d{1,2})日?$/.exec(s);
  if (m) {
    let y = +today.slice(0, 4);
    if (!valid(y, +m[1], +m[2])) return null;
    let d = `${y}-${pad(+m[1])}-${pad(+m[2])}`;
    if (d < today) { y++; if (!valid(y, +m[1], +m[2])) return null; d = `${y}-${pad(+m[1])}-${pad(+m[2])}`; } // 已经过了：明年
    return d;
  }
  return null;
}

const EXTRA: { keys: string[]; label: string; insert: string; detail: string }[] = [
  { keys: ["高", "高优先级", "high", "优先级"], label: "高优先级", insert: "⏫", detail: "⏫" },
  { keys: ["最高", "最高优先级", "紧急", "highest"], label: "最高优先级", insert: "🔺", detail: "🔺" },
  { keys: ["中", "中优先级", "medium"], label: "中优先级", insert: "🔼", detail: "🔼" },
  { keys: ["低", "低优先级", "low"], label: "低优先级", insert: "🔽", detail: "🔽" },
  { keys: ["每天", "重复", "daily"], label: "每天重复", insert: "🔁 every day", detail: "🔁 every day" },
  { keys: ["每周", "重复", "weekly"], label: "每周重复", insert: "🔁 every week", detail: "🔁 every week" },
  { keys: ["工作日", "重复"], label: "工作日重复", insert: "🔁 every weekday", detail: "🔁 every weekday" },
  { keys: ["每月", "重复", "monthly"], label: "每月重复", insert: "🔁 every month", detail: "🔁 every month" },
  { keys: ["每年", "重复", "yearly"], label: "每年重复", insert: "🔁 every year", detail: "🔁 every year" },
];
const DATE_WORDS = ["今天", "明天", "后天", "周一", "周二", "周三", "周四", "周五", "周六", "周日", "下周一", "下周五", "下周", "下个月"];
/// 英文账号的「@」补全（标签就是要输入的词；解析两种语言都认）
const EXTRA_EN: typeof EXTRA = [
  { keys: ["high", "priority"], label: "high priority", insert: "⏫", detail: "⏫" },
  { keys: ["highest", "urgent"], label: "highest priority", insert: "🔺", detail: "🔺" },
  { keys: ["medium"], label: "medium priority", insert: "🔼", detail: "🔼" },
  { keys: ["low"], label: "low priority", insert: "🔽", detail: "🔽" },
  { keys: ["daily", "every", "repeat"], label: "every day", insert: "🔁 every day", detail: "🔁 every day" },
  { keys: ["weekly", "every", "repeat"], label: "every week", insert: "🔁 every week", detail: "🔁 every week" },
  { keys: ["weekday", "every", "repeat"], label: "every weekday", insert: "🔁 every weekday", detail: "🔁 every weekday" },
  { keys: ["monthly", "every", "repeat"], label: "every month", insert: "🔁 every month", detail: "🔁 every month" },
  { keys: ["yearly", "every", "repeat"], label: "every year", insert: "🔁 every year", detail: "🔁 every year" },
];
const DATE_WORDS_EN = ["today", "tomorrow", "mon", "tue", "wed", "thu", "fri", "sat", "sun", "next mon", "next fri", "next week", "next month"];
const MONTH_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEK_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/// 英文的短日期：「Sat, Dec 6」，不是今年的加年份「Sat, Dec 6, 2027」
export const shortDateEn = (d: string, today?: string) =>
  `${WEEK_EN[weekday(d)]}, ${MONTH_EN[+d.slice(5, 7) - 1]} ${+d.slice(8, 10)}${today && d.slice(0, 4) !== today.slice(0, 4) ? `, ${d.slice(0, 4)}` : ""}`;

/// 「@」后面输入的内容 → 补全列表（到期日、「计划…」「开始…」、优先级、重复）。
/// lang = en 时给英文的词（today、next mon、scheduled tomorrow、high priority、every week…）
export function todoSuggestions(query: string, today: string, lang: "zh" | "en" = "zh"): TodoSuggestion[] {
  if (lang === "en") return todoSuggestionsEn(query, today);
  const q = query.trim().toLowerCase();
  const out: TodoSuggestion[] = [];
  const add = (label: string, field: "due" | "scheduled" | "start", d: string) => {
    const insert = `${FIELD_SIGN[field]} ${d}`;
    if (!out.some((x) => x.insert === insert)) out.push({ label, detail: `${FIELD_SIGN[field]} ${shortDate(d, today)}`, insert });
  };
  const prefix = /^(计划|开始|到期)/.exec(q)?.[1];
  const field = prefix === "计划" ? "scheduled" : prefix === "开始" ? "start" : "due";
  const word = prefix ? q.slice(prefix.length) : q;
  const exact = dateFromWord(word, today);
  if (exact) add((prefix && prefix !== "到期" ? prefix : "") + word, field, exact);
  for (const w of DATE_WORDS) {
    if (word && !w.startsWith(word)) continue;
    if (!word && !["今天", "明天", "后天", "下周一"].includes(w)) continue;
    add((prefix && prefix !== "到期" ? prefix : "") + w, field, dateFromWord(w, today)!);
  }
  if (!prefix) for (const e of EXTRA) {
    if (q ? e.keys.some((k) => k.startsWith(q)) : ["高优先级", "每周重复"].includes(e.label)) out.push({ label: e.label, detail: e.detail, insert: e.insert });
  }
  return out.slice(0, 12);
}

function todoSuggestionsEn(query: string, today: string): TodoSuggestion[] {
  const q = query.trim().toLowerCase().replace(/\s+/g, " ");
  const out: TodoSuggestion[] = [];
  const add = (label: string, field: "due" | "scheduled" | "start", d: string) => {
    const insert = `${FIELD_SIGN[field]} ${d}`;
    if (!out.some((x) => x.insert === insert)) out.push({ label, detail: `${FIELD_SIGN[field]} ${shortDateEn(d, today)}`, insert });
  };
  const prefix = /^(scheduled|start|due) ?/.exec(q)?.[1];
  const field = prefix === "scheduled" ? "scheduled" : prefix === "start" ? "start" : "due";
  const word = prefix ? q.slice(prefix.length).trim() : q;
  const label = (w: string) => (prefix && prefix !== "due" ? `${prefix} ${w}` : w);
  const exact = word ? dateFromWord(word, today) : null;
  if (exact) add(label(word), field, exact);
  for (const w of DATE_WORDS_EN) {
    if (word && !w.startsWith(word)) continue;
    if (!word && !["today", "tomorrow", "next mon"].includes(w)) continue;
    add(label(w), field, dateFromWord(w, today)!);
  }
  if (!prefix) for (const e of EXTRA_EN) {
    if (q ? e.keys.some((k) => k.startsWith(q)) || e.label.startsWith(q) : ["high priority", "every week"].includes(e.label)) out.push({ label: e.label, detail: e.detail, insert: e.insert });
  }
  return out.slice(0, 12);
}

/// 快速添加：一句话里写了具体的钟点（「下午 3 点」「15:30」「3pm」「十点半」），就当作日程交给助理排；
/// 没写钟点的（「交报价单 @周五」）当作待办。网页和 App（NoteTodo.swift 的 hasClockTime）同一套规则
const CLOCK = /(^|[^\d])\d{1,2}\s*[:：]\s*\d{2}(?!\d)|\d{1,2}\s*(点|點|时|時)|[一二两三四五六七八九十]{1,3}\s*(点|點)|\d{1,2}\s*(am|pm|a\.m\.|p\.m\.)(?![a-z])|\b(noon|midnight)\b|(中午|正午)/i;
export function hasClockTime(text: string): boolean {
  return CLOCK.test(text);
}

/// 句子里自然写的日期（「最晚后天给客户发邮件」「周五前交报价」「12月20号」「next friday」）→ 到期日。
/// 只认不容易误会的写法，取第一个；不改原文。快速添加没写末尾 @词 时用它。iOS NoteTodo.dueInText 同一条规则
const DUE_WORD = /(大后天|后天|明天|明早|今天|下个?月|(?:下)?(?:周|星期|礼拜)[一二三四五六日天末]|下周|\d{1,2}\s*月\s*\d{1,2}\s*[日号]?|\b(?:next\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|\bnext\s+(?:week|month)\b|\btomorrow\b|\btoday\b)/i;
export function dueInText(text: string, today: string): string | null {
  const m = DUE_WORD.exec(text);
  if (!m) return null;
  const w = m[1].replace(/\s+/g, "").replace(/号$/, "日").replace(/^明早$/, "明天").replace(/末$/, "六");
  return dateFromWord(w, today);
}

/// 规则认不出日期、但像是写了时间的句子（「月底前」「两周内」「下下周三」「季度末」「元旦前」「by end of month」）：
/// 云端模式下交给模型判断到期日。没有这些字眼的（「给客户发邮件」）不问模型，回车就加
const TIME_HINT = /[前内底末初旬]|月|周|星期|礼拜|节|元旦|季度|\b(by|before|within|end of|next|this|in \d|weeks?|months?|days?|eow|eom|q[1-4])\b/i;
export function looksTimed(text: string): boolean { return TIME_HINT.test(text); }

export const DUE_SYSTEM = `你判断一条待办的到期日。只输出一个 JSON 对象，不要别的文字：{"due": "YYYY-MM-DD"} 或 {"due": null}。
规则：
- 按给出的「今天」推算：「月底」是这个月最后一天，「下下周三」是下周之后那一周的周三，「两周内」是今天加 14 天，「季度末」是本季度最后一天，节日用今年（已过则明年）的日期。
- 「…前」「最晚…」「…之内」取那个期限当天。
- 句子里没有截止或计划日期（例如「周报模板」「每月账单整理」这类只是提到时间词的）就给 null，不要猜。`;

export function dueUserMessage(text: string, today: string): string {
  const wd = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][weekday(today)];
  return `今天：${today} ${wd}\n\n<待办>\n${text.trim()}\n</待办>`;
}

/// 模型的回答 → 到期日（不合法的、离今天太远的都当没有）
export function parseDueReply(out: string, today: string): string | null {
  const m = /\{[\s\S]*\}/.exec(out);
  try {
    const d = (JSON.parse(m ? m[0] : out) as { due?: unknown }).due;
    if (typeof d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
    if (d < addDays(today, -1) || d > addDays(today, 3 * 366)) return null;
    return Number.isNaN(toDay(d)) ? null : d;
  } catch { return null; }
}
