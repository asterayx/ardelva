// 忙闲和找空档：全部用代码算，不让模型自己数时间。

import { localParts, zonedTime } from "./time";

export interface Interval { start: number; end: number }

export interface CalPrefs {
  /// 工作日：1 = 周一 … 7 = 周日
  workDays: number[];
  workStart: string;
  workEnd: string;
  /// 午休，空字符串表示没有
  lunchStart: string;
  lunchEnd: string;
  /// 会议前后留出的分钟数
  buffer: number;
  /// 助理写入的日历（日历 id）；null 用默认（第一个账户的主日历）
  agentCalendar: string | null;
  /// 允许助理写日历（关掉后助理只能看、不能写）
  agentWrite: boolean;
  homeZone?:string;
  secondaryZone?:string;
  planAlerts?:boolean;
}

export const defaultPrefs: CalPrefs = {
  workDays: [1, 2, 3, 4, 5], workStart: "09:00", workEnd: "18:00", lunchStart: "12:00", lunchEnd: "13:30",
  buffer: 10, agentCalendar: null, agentWrite: true,
};

const hm = (s: string): number | null => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  return m && +m[1] <= 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : null;
};

export function normalizePrefs(raw: any): CalPrefs {
  const p = { ...defaultPrefs };
  if (Array.isArray(raw?.workDays)) p.workDays = [...new Set<number>(raw.workDays.map(Number).filter((d: number) => d >= 1 && d <= 7))].sort();
  for (const k of ["workStart", "workEnd", "lunchStart", "lunchEnd"] as const) {
    if (typeof raw?.[k] === "string" && (raw[k] === "" || hm(raw[k]) !== null)) p[k] = raw[k];
  }
  if ((hm(p.workEnd) ?? 0) <= (hm(p.workStart) ?? 0)) { p.workStart = defaultPrefs.workStart; p.workEnd = defaultPrefs.workEnd; }
  if (Number.isFinite(Number(raw?.buffer))) p.buffer = Math.max(0, Math.min(60, Math.round(Number(raw.buffer))));
  if (typeof raw?.agentCalendar === "string" || raw?.agentCalendar === null) p.agentCalendar = raw.agentCalendar || null;
  for(const key of ["homeZone","secondaryZone"] as const)if(typeof raw?.[key]==="string"&&raw[key])p[key]=raw[key];
  if (typeof raw?.planAlerts==="boolean")p.planAlerts=raw.planAlerts;
  if (typeof raw?.agentWrite === "boolean") p.agentWrite = raw.agentWrite;
  return p;
}

/// 合并重叠的时间段
export function merge(list: Interval[]): Interval[] {
  const s = list.filter((x) => x.end > x.start).sort((a, b) => a.start - b.start);
  const out: Interval[] = [];
  for (const x of s) {
    const last = out[out.length - 1];
    if (last && x.start <= last.end) last.end = Math.max(last.end, x.end);
    else out.push({ ...x });
  }
  return out;
}

/// 从 a 里减掉 b
export function subtract(a: Interval[], b: Interval[]): Interval[] {
  let out = merge(a);
  for (const x of merge(b)) {
    const next: Interval[] = [];
    for (const y of out) {
      if (x.end <= y.start || x.start >= y.end) { next.push(y); continue; }
      if (x.start > y.start) next.push({ start: y.start, end: x.start });
      if (x.end < y.end) next.push({ start: x.end, end: y.end });
    }
    out = next;
  }
  return out;
}

export interface Day { date: string; weekday: number; start: number; end: number }

/// from..to 之间的每一个本地日期
export function days(from: number, to: number, tz: string): Day[] {
  const out: Day[] = [];
  const p = localParts(from, tz);
  let cur = Date.UTC(p.y, p.m - 1, p.d);
  for (let i = 0; i < 400; i++) {
    const d = new Date(cur);
    const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1, dd = d.getUTCDate();
    const start = zonedTime(y, m, dd, 0, 0, tz);
    if (start >= to) break;
    const n = new Date(cur + 86400_000);
    const end = zonedTime(n.getUTCFullYear(), n.getUTCMonth() + 1, n.getUTCDate(), 0, 0, tz);
    const wd = d.getUTCDay();
    out.push({ date: d.toISOString().slice(0, 10), weekday: wd === 0 ? 7 : wd, start, end });
    cur += 86400_000;
  }
  return out;
}

const at = (day: Day, minutes: number, tz: string) => {
  const [y, m, d] = day.date.split("-").map(Number);
  return zonedTime(y, m, d, Math.floor(minutes / 60), minutes % 60, tz);
};

/// 某一天可以安排的时间（工作时间减午休）；anyTime 时是 8:00–22:00，不看工作日
export function workWindows(day: Day, prefs: CalPrefs, tz: string, anyTime = false): Interval[] {
  if (!anyTime && !prefs.workDays.includes(day.weekday)) return [];
  const s = anyTime ? 8 * 60 : hm(prefs.workStart) ?? 540;
  const e = anyTime ? 22 * 60 : hm(prefs.workEnd) ?? 1080;
  let w: Interval[] = [{ start: at(day, s, tz), end: at(day, e, tz) }];
  const ls = hm(prefs.lunchStart), le = hm(prefs.lunchEnd);
  if (!anyTime && ls !== null && le !== null && le > ls) w = subtract(w, [{ start: at(day, ls, tz), end: at(day, le, tz) }]);
  return w;
}

export interface SlotQuery {
  from: number;
  to: number;
  /// 分钟
  duration: number;
  /// 不限工作时间（8:00–22:00，包括周末）
  anyTime?: boolean;
  /// 每天最早 / 最晚（"14:00"），在工作时间里再缩小
  earliest?: string;
  latest?: string;
  /// 每天最多给几个
  perDay?: number;
  limit?: number;
  now?: number;
}

/// 找能放下 duration 分钟的空档：开始时间对齐到整 15 分钟，前后留出 buffer
export function findSlots(busy: Interval[], q: SlotQuery, prefs: CalPrefs, tz: string): Interval[] {
  const now = q.now ?? Date.now();
  const len = Math.max(5, q.duration) * 60_000;
  const pad = prefs.buffer * 60_000;
  const blocked = merge(busy.map((b) => ({ start: b.start - pad, end: b.end + pad })));
  const out: Interval[] = [];
  const perDay = q.perDay ?? 3, limit = q.limit ?? 12;
  const step = 15 * 60_000;
  for (const day of days(q.from, q.to, tz)) {
    let windows = workWindows(day, prefs, tz, q.anyTime);
    const e1 = q.earliest ? hm(q.earliest) : null, l1 = q.latest ? hm(q.latest) : null;
    if (e1 !== null || l1 !== null) {
      windows = subtract(windows, [
        ...(e1 !== null ? [{ start: day.start, end: at(day, e1, tz) }] : []),
        ...(l1 !== null ? [{ start: at(day, l1, tz), end: day.end }] : []),
      ]);
    }
    windows = subtract(windows, [{ start: day.start, end: Math.max(now, q.from) }, { start: q.to, end: day.end }]);
    let n = 0;
    for (const w of subtract(windows, blocked)) {
      let s = Math.ceil(w.start / step) * step;
      // 同一个空档里给开头的一个；空档很长时（≥ 两倍时长 + 1 小时）再给一个下午的
      if (s + len <= w.end) { out.push({ start: s, end: s + len }); n++; }
      if (n < perDay && w.end - w.start >= 2 * len + 3600_000) {
        s = Math.floor((w.end - len) / step) * step;
        if (s >= w.start && !out.some((x) => x.start === s)) { out.push({ start: s, end: s + len }); n++; }
      }
      if (n >= perDay || out.length >= limit) break;
    }
    if (out.length >= limit) break;
  }
  return out.slice(0, limit);
}

/// 每天的忙闲：忙的时间段，和工作时间里空着的时间段
export function freeBusy(busy: Interval[], from: number, to: number, prefs: CalPrefs, tz: string): { date: string; weekday: number; busy: Interval[]; free: Interval[] }[] {
  const merged = merge(busy);
  return days(from, to, tz).map((d) => {
    const dayBusy = merged.filter((b) => b.start < d.end && b.end > d.start).map((b) => ({ start: Math.max(b.start, d.start), end: Math.min(b.end, d.end) }));
    return { date: d.date, weekday: d.weekday, busy: dayBusy, free: subtract(workWindows(d, prefs, tz), dayBusy) };
  });
}
