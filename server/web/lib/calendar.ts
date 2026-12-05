// 日历接口（/api/calendar/*）：服务器同步的 iCloud、飞书、Google 等日历
import { api } from "./api";

export interface CalAccount {
  id: string;
  kind: "caldav" | "google";
  preset: string;
  name: string;
  url: string | null;
  username: string | null;
  emails: string[];
  error: string | null;
  syncedAt: number | null;
}

export interface CalCalendar {
  id: string;
  account: string;
  remoteId: string;
  name: string;
  color: string | null;
  writable: boolean;
  enabled: boolean;
  busy: boolean;
  primary: boolean;
}

export interface CalEvent {
  id: string;
  calendar: string;
  start: number;
  end: number;
  allDay: boolean;
  startDate: string | null;
  endDate: string | null;
  title: string;
  location: string;
  description: string;
  status: string;
  transparent: boolean;
  organizer: string | null;
  isOrganizer: boolean;
  selfStatus: string | null;
  attendees: { email: string; name: string | null; status: string }[];
  recurring: boolean;
  agent: boolean;
  url: string | null;
}

export interface CalPrefs {
  workDays: number[];
  workStart: string;
  workEnd: string;
  lunchStart: string;
  lunchEnd: string;
  buffer: number;
  agentCalendar: string | null;
  agentWrite: boolean;
}

export interface CalLog { id: number; ts: number; who: string; action: string; calendar: string | null; title: string; detail: string }

export interface CalSetup {
  accounts: CalAccount[];
  calendars: CalCalendar[];
  prefs: CalPrefs;
  agentCalendar: string | null;
  google: boolean;
  logs: CalLog[];
}

export interface EventInput {
  title?: string;
  start?: number;
  end?: number;
  allDay?: boolean;
  startDate?: string;
  endDate?: string;
  location?: string;
  description?: string;
}

export type Scope = "single" | "series";

export const CalAPI = {
  setup: () => api<CalSetup>("GET", "/calendar/accounts"),
  addCalDAV: (b: { preset: string; url?: string; username: string; password: string; name?: string }) => api<{ account: CalAccount }>("POST", "/calendar/accounts", b),
  removeAccount: (id: string) => api("DELETE", `/calendar/accounts?id=${encodeURIComponent(id)}`),
  /// 连 Google 日历：返回授权地址；mail 顺便连同一个账号的 Gmail
  googleStart: (mail: boolean) => api<{ url: string }>("POST", "/calendar/google", { mail }),
  setCalendar: (id: string, patch: { enabled?: boolean; busy?: boolean }) => api<{ calendars: CalCalendar[] }>("PATCH", "/calendar/calendars", { id, ...patch }),
  setPrefs: (p: Partial<CalPrefs>) => api<{ prefs: CalPrefs; agentCalendar: string | null }>("PUT", "/calendar/prefs", p),
  sync: () => api<{ accounts: CalAccount[] }>("POST", "/calendar/sync"),
  events: (from: number, to: number) => api<{ events: CalEvent[]; calendars: CalCalendar[]; syncedAt: number | null }>("GET", `/calendar/events?from=${from}&to=${to}`),
  create: (calendar: string, e: EventInput) => api<{ event: CalEvent | null }>("POST", "/calendar/events", { calendar, ...e }),
  update: (id: string, e: EventInput, scope: Scope, notify: boolean) => api("PATCH", "/calendar/events", { id, ...e, scope, notify }),
  remove: (id: string, scope: Scope, notify: boolean) => api("DELETE", `/calendar/events?id=${encodeURIComponent(id)}&scope=${scope}&notify=${notify ? 1 : 0}`),
  rsvp: (id: string, status: "ACCEPTED" | "DECLINED" | "TENTATIVE") => api("POST", "/calendar/rsvp", { id, status }),
};

// MARK: 日期工具（网页按浏览器的本地时间显示）

export const DAY = 86400_000;
export const startOfDay = (t: number | Date) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
export const addDays = (t: number, n: number) => { const d = new Date(t); d.setDate(d.getDate() + n); return d.getTime(); };
/// 周一
export const startOfWeek = (t: number) => { const d = new Date(startOfDay(t)); const wd = (d.getDay() + 6) % 7; return addDays(d.getTime(), -wd); };
const p2 = (n: number) => String(n).padStart(2, "0");
export const ymd = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`; };
export const hm = (t: number) => { const d = new Date(t); return `${p2(d.getHours())}:${p2(d.getMinutes())}`; };
export const fromYmd = (s: string) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d).getTime(); };
export const at = (date: string, time: string) => { const [h, m] = time.split(":").map(Number); const d = new Date(fromYmd(date)); d.setHours(h, m, 0, 0); return d.getTime(); };
export const WEEKDAY = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
export const statusName = (s: string | null) => (s === "ACCEPTED" ? "已接受" : s === "DECLINED" ? "已拒绝" : s === "TENTATIVE" ? "待定" : "未回复");

/// 同一天里重叠的事件分列：返回每个事件的列号和这一组的列数
export function layoutDay<T extends { start: number; end: number }>(list: T[]): { item: T; col: number; cols: number }[] {
  const sorted = [...list].sort((a, b) => a.start - b.start || b.end - a.end);
  const out: { item: T; col: number; cols: number }[] = [];
  let group: { item: T; col: number; cols: number }[] = [];
  let groupEnd = -Infinity;
  const flush = () => { const n = Math.max(0, ...group.map((g) => g.col + 1)); for (const g of group) g.cols = n; out.push(...group); group = []; };
  for (const item of sorted) {
    // 最短按 20 分钟算，免得很短的事件挤在一起
    const end = Math.max(item.end, item.start + 20 * 60_000);
    if (item.start >= groupEnd) { flush(); groupEnd = -Infinity; }
    const used = new Set(group.filter((g) => Math.max(g.item.end, g.item.start + 20 * 60_000) > item.start).map((g) => g.col));
    let col = 0;
    while (used.has(col)) col++;
    group.push({ item, col, cols: 1 });
    groupEnd = Math.max(groupEnd, end);
  }
  flush();
  return out;
}
