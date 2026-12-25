// iCalendar（RFC 5545）：解析、重复规则展开、改写后再写回。
// CalDAV 的事件是一个 .ics 资源（主事件 + 若干单次修改），改的时候只动需要的属性，其余原样保留，
// 免得把别的客户端写的东西弄丢。

import { localParts, zonedTime } from "./time";

// MARK: 组件树

export interface Prop { name: string; params: Record<string, string>; value: string }
export interface Component { name: string; props: Prop[]; children: Component[] }

/// 折行还原（CRLF + 空格 / 制表符是续行）
function unfold(text: string): string[] {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n[ \t]/g, "").split("\n").filter((l) => l.length);
}

/// 一行 → 属性：NAME;PARAM=a;PARAM2="b:c":value
export function parseLine(line: string): Prop | null {
  let i = 0, inQuote = false;
  for (; i < line.length; i++) {
    const c = line[i];
    if (c === '"') inQuote = !inQuote;
    else if (c === ":" && !inQuote) break;
  }
  if (i >= line.length) return null;
  const head = line.slice(0, i), value = line.slice(i + 1);
  const parts: string[] = [];
  let cur = "";
  inQuote = false;
  for (const c of head) {
    if (c === '"') { inQuote = !inQuote; cur += c; continue; }
    if (c === ";" && !inQuote) { parts.push(cur); cur = ""; continue; }
    cur += c;
  }
  parts.push(cur);
  const params: Record<string, string> = {};
  for (const p of parts.slice(1)) {
    const eq = p.indexOf("=");
    if (eq < 0) continue;
    params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"(.*)"$/, "$1");
  }
  return { name: parts[0].toUpperCase(), params, value };
}

export function parseICS(text: string): Component | null {
  const stack: Component[] = [];
  let root: Component | null = null;
  for (const line of unfold(text)) {
    const p = parseLine(line);
    if (!p) continue;
    if (p.name === "BEGIN") {
      const c: Component = { name: p.value.trim().toUpperCase(), props: [], children: [] };
      if (stack.length) stack[stack.length - 1].children.push(c); else root = c;
      stack.push(c);
    } else if (p.name === "END") {
      stack.pop();
    } else if (stack.length) {
      stack[stack.length - 1].props.push(p);
    }
  }
  return root;
}

const fold = (line: string): string => {
  const enc = new TextEncoder();
  if (enc.encode(line).byteLength <= 75) return line;
  let out = "", cur = "";
  for (const ch of line) {
    if (enc.encode(cur + ch).byteLength > (out ? 74 : 75)) { out += (out ? "\r\n " : "") + cur; cur = ""; }
    cur += ch;
  }
  return out + "\r\n " + cur;
};

function quoteParam(v: string): string { return /[;:,]/.test(v) ? `"${v}"` : v; }

export function serializeICS(c: Component): string {
  const lines: string[] = [];
  const walk = (x: Component) => {
    lines.push(`BEGIN:${x.name}`);
    for (const p of x.props) {
      const params = Object.entries(p.params).map(([k, v]) => `;${k}=${quoteParam(v)}`).join("");
      lines.push(fold(`${p.name}${params}:${p.value}`));
    }
    for (const ch of x.children) walk(ch);
    lines.push(`END:${x.name}`);
  };
  walk(c);
  return lines.join("\r\n") + "\r\n";
}

export const unescapeText = (s: string) => s.replace(/\\(.)/g, (_, c) => (c === "n" || c === "N" ? "\n" : c));
export const escapeText = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r\n?|\n/g, "\\n");

export const prop = (c: Component, name: string) => c.props.find((p) => p.name === name);
export const props = (c: Component, name: string) => c.props.filter((p) => p.name === name);
export function setProp(c: Component, name: string, value: string | null, params: Record<string, string> = {}) {
  const i = c.props.findIndex((p) => p.name === name);
  if (value === null) { c.props = c.props.filter((p) => p.name !== name); return; }
  const np = { name, params, value };
  if (i >= 0) { c.props[i] = np; c.props = c.props.filter((p, k) => k === i || p.name !== name); } else c.props.push(np);
}

// MARK: 时间

/// 日历上的时间：全天（date）或某一时刻（ms，UTC）。tz 是原文的时区（重复规则按它展开），local 是那个时区里的钟点
export type CalTime =
  | { date: string }
  | { ms: number; tz: string | null; local: { y: number; m: number; d: number; h: number; min: number; s: number } };

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
export const ymd = (y: number, m: number, d: number) => `${pad(y, 4)}-${pad(m)}-${pad(d)}`;
const validTZ = (tz: string) => { try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; } };

/// Windows / 其他客户端常见的非 IANA 时区名
const TZ_ALIAS: Record<string, string> = {
  "China Standard Time": "Asia/Shanghai", "China Time": "Asia/Shanghai", "Asia/Beijing": "Asia/Shanghai",
  "Tokyo Standard Time": "Asia/Tokyo", "Singapore Standard Time": "Asia/Singapore", "Taipei Standard Time": "Asia/Taipei",
  "Pacific Standard Time": "America/Los_Angeles", "Eastern Standard Time": "America/New_York", "Central Standard Time": "America/Chicago",
  "GMT Standard Time": "Europe/London", "W. Europe Standard Time": "Europe/Berlin", "UTC": "UTC", "Coordinated Universal Time": "UTC",
};

/// TZID → 可用的 IANA 时区；认不出时用日历里的 VTIMEZONE 偏移（固定偏移），再不行用默认时区
export function resolveTZ(tzid: string | undefined, fallback: string, vtz?: Map<string, number>): { tz: string } | { offsetMin: number } {
  if (!tzid) return { tz: fallback };
  const t = tzid.replace(/^\//, "");
  if (validTZ(t)) return { tz: t };
  if (TZ_ALIAS[t]) return { tz: TZ_ALIAS[t] };
  const tail = /([A-Za-z]+\/[A-Za-z_]+(?:\/[A-Za-z_]+)?)$/.exec(t)?.[1]; // 例如 /mozilla.org/20050126_1/Asia/Shanghai
  if (tail && validTZ(tail)) return { tz: tail };
  const off = vtz?.get(tzid);
  if (off !== undefined) return { offsetMin: off };
  return { tz: fallback };
}

/// VTIMEZONE → 标准时间的偏移（分钟）。只用来处理认不出名字的时区
export function vtimezoneOffsets(cal: Component): Map<string, number> {
  const out = new Map<string, number>();
  for (const z of cal.children.filter((c) => c.name === "VTIMEZONE")) {
    const id = prop(z, "TZID")?.value;
    const std = z.children.find((c) => c.name === "STANDARD") ?? z.children[0];
    const off = std && prop(std, "TZOFFSETTO")?.value;
    const m = off && /^([+-])(\d{2})(\d{2})/.exec(off);
    if (id && m) out.set(id, (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])));
  }
  return out;
}

/// 本地钟点 → CalTime（ms）
export function zoned(local: { y: number; m: number; d: number; h: number; min: number; s?: number }, z: { tz: string } | { offsetMin: number }): CalTime {
  const s = local.s ?? 0;
  const ms = "tz" in z
    ? zonedTime(local.y, local.m, local.d, local.h, local.min, z.tz) + s * 1000
    : Date.UTC(local.y, local.m - 1, local.d, local.h, local.min, s) - z.offsetMin * 60_000;
  return { ms, tz: "tz" in z ? z.tz : null, local: { ...local, s } };
}

/// DTSTART / DTEND / RECURRENCE-ID / EXDATE 的值
export function parseTime(p: Prop, fallbackTZ: string, vtz?: Map<string, number>): CalTime | null {
  return parseTimeValue(p.value.trim(), p.params, fallbackTZ, vtz);
}

export function parseTimeValue(v: string, params: Record<string, string>, fallbackTZ: string, vtz?: Map<string, number>): CalTime | null {
  let m = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (m || params.VALUE === "DATE") {
    m = m ?? /^(\d{4})(\d{2})(\d{2})/.exec(v);
    return m ? { date: `${m[1]}-${m[2]}-${m[3]}` } : null;
  }
  m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(v);
  if (!m) return null;
  const local = { y: +m[1], m: +m[2], d: +m[3], h: +m[4], min: +m[5], s: +m[6] };
  if (m[7] === "Z") {
    const ms = Date.UTC(local.y, local.m - 1, local.d, local.h, local.min, local.s);
    return { ms, tz: "UTC", local };
  }
  return zoned(local, resolveTZ(params.TZID, fallbackTZ, vtz));
}

/// 时间 → 写回 .ics 的值和参数（跟原来的写法一致：全天用 DATE，有时区的按对应 TZID 写本地钟点，否则 UTC）
export function formatTime(
  t: CalTime,
  like?: { params: Record<string, string> },
  vtz?: Map<string, number>,
): { value: string; params: Record<string, string> } {
  if ("date" in t) return { value: t.date.replace(/-/g, ""), params: { VALUE: "DATE" } };
  const sec = ((Math.floor(t.ms / 1000) % 60) + 60) % 60;
  const tzid = like?.params.TZID;
  if (tzid) {
    const resolved = resolveTZ(tzid, "", vtz);
    if ("tz" in resolved && resolved.tz) {
      if (resolved.tz === "UTC") return { value: utcStamp(t.ms), params: {} };
      const p = localParts(t.ms, resolved.tz);
      return { value: `${pad(p.y, 4)}${pad(p.m)}${pad(p.d)}T${pad(p.h)}${pad(p.min)}${pad(sec)}`, params: { TZID: tzid } };
    }
    if ("offsetMin" in resolved) {
      const d = new Date(t.ms + resolved.offsetMin * 60_000);
      return {
        value: `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`,
        params: { TZID: tzid },
      };
    }
    if (t.tz && t.tz !== "UTC" && validTZ(t.tz)) {
      const p = localParts(t.ms, t.tz);
      return { value: `${pad(p.y, 4)}${pad(p.m)}${pad(p.d)}T${pad(p.h)}${pad(p.min)}${pad(sec)}`, params: { TZID: t.tz } };
    }
  }
  return { value: utcStamp(t.ms), params: {} };
}

export const utcStamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");

/// 时刻 → 毫秒；全天按某个时区的 0 点
export function timeMs(t: CalTime, tz: string): number {
  if ("ms" in t) return t.ms;
  const [y, m, d] = t.date.split("-").map(Number);
  return zonedTime(y, m, d, 0, 0, tz);
}

export function addDaysStr(date: string, n: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/// DURATION（P1D、PT1H30M、-PT15M）→ 毫秒
export function parseDuration(v: string): number {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v.trim());
  if (!m) return 0;
  const ms = ((+(m[2] ?? 0) * 7 + +(m[3] ?? 0)) * 86400 + +(m[4] ?? 0) * 3600 + +(m[5] ?? 0) * 60 + +(m[6] ?? 0)) * 1000;
  return m[1] === "-" ? -ms : ms;
}

/// 单次修改、EXDATE 用来对上某一次的键：全天 YYYYMMDD，否则 UTC 时间戳
export const recurrenceKey = (t: CalTime) => ("date" in t ? t.date.replace(/-/g, "") : utcStamp(t.ms));

// MARK: 事件

export interface Attendee { email: string; name: string | null; status: string; role: string | null; self?: boolean }

export interface VEvent {
  uid: string;
  /// 单次修改：原来那一次的键
  recurrenceId: string | null;
  start: CalTime;
  end: CalTime;
  title: string;
  description: string;
  location: string;
  status: string;
  transparent: boolean;
  rrule: string | null;
  exdates: Set<string>;
  rdates: CalTime[];
  organizer: string | null;
  attendees: Attendee[];
  url: string | null;
  /// 助理建的（X-ARDELVA-AGENT）
  agent: boolean;
}

const mailto = (v: string) => v.replace(/^mailto:/i, "").trim().toLowerCase();

export function readEvent(c: Component, fallbackTZ: string, vtz?: Map<string, number>): VEvent | null {
  const ds = prop(c, "DTSTART");
  const start = ds && parseTime(ds, fallbackTZ, vtz);
  if (!start) return null;
  let end: CalTime | null = null;
  const de = prop(c, "DTEND");
  if (de) end = parseTime(de, fallbackTZ, vtz);
  if (!end) {
    const dur = prop(c, "DURATION");
    if ("date" in start) end = { date: addDaysStr(start.date, dur ? Math.max(1, Math.round(parseDuration(dur.value) / 86400_000)) : 1) };
    else end = { ms: start.ms + (dur ? parseDuration(dur.value) : 0), tz: start.tz, local: start.local };
  }
  const rid = prop(c, "RECURRENCE-ID");
  const ridT = rid ? parseTime(rid, fallbackTZ, vtz) : null;
  const exdates = new Set<string>();
  for (const p of props(c, "EXDATE")) {
    for (const v of p.value.split(",")) {
      const t = parseTimeValue(v.trim(), p.params, fallbackTZ, vtz);
      if (t) exdates.add(recurrenceKey(t));
    }
  }
  const rdates: CalTime[] = [];
  for (const p of props(c, "RDATE")) {
    if (p.params.VALUE === "PERIOD") continue;
    for (const v of p.value.split(",")) { const t = parseTimeValue(v.trim(), p.params, fallbackTZ, vtz); if (t) rdates.push(t); }
  }
  const org = prop(c, "ORGANIZER");
  return {
    uid: prop(c, "UID")?.value ?? "",
    recurrenceId: ridT ? recurrenceKey(ridT) : null,
    start, end,
    title: unescapeText(prop(c, "SUMMARY")?.value ?? ""),
    description: unescapeText(prop(c, "DESCRIPTION")?.value ?? ""),
    location: unescapeText(prop(c, "LOCATION")?.value ?? ""),
    status: (prop(c, "STATUS")?.value ?? "CONFIRMED").toUpperCase(),
    transparent: (prop(c, "TRANSP")?.value ?? "").toUpperCase() === "TRANSPARENT",
    rrule: prop(c, "RRULE")?.value ?? null,
    exdates, rdates,
    organizer: org ? mailto(org.value) : null,
    attendees: props(c, "ATTENDEE").map((p) => ({
      email: mailto(p.value), name: p.params.CN ?? null, status: (p.params.PARTSTAT ?? "NEEDS-ACTION").toUpperCase(), role: p.params.ROLE ?? null,
    })),
    url: prop(c, "URL")?.value ?? null,
    agent: !!prop(c, "X-ARDELVA-AGENT"),
  };
}

// MARK: 重复规则（RRULE）

export interface RRule {
  freq: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
  interval: number;
  count: number | null;
  until: CalTime | null;
  byDay: { n: number; wd: number }[]; // wd: 0 = 周日
  byMonthDay: number[];
  byMonth: number[];
  bySetPos: number[];
}

const WD: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

export function parseRRule(s: string, fallbackTZ: string): RRule | null {
  const kv: Record<string, string> = {};
  for (const part of s.split(";")) { const [k, v] = part.split("="); if (k && v) kv[k.toUpperCase()] = v.toUpperCase(); }
  const freq = kv.FREQ as RRule["freq"];
  if (!["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(freq)) return null;
  const nums = (v?: string) => (v ? v.split(",").map(Number).filter((n) => Number.isFinite(n) && n !== 0) : []);
  return {
    freq,
    interval: Math.max(1, Number(kv.INTERVAL ?? 1) || 1),
    count: kv.COUNT ? Number(kv.COUNT) : null,
    until: kv.UNTIL ? parseTimeValue(kv.UNTIL, {}, fallbackTZ) : null,
    byDay: (kv.BYDAY ?? "").split(",").filter(Boolean).map((x) => {
      const m = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(x);
      return m ? { n: m[1] ? Number(m[1]) : 0, wd: WD[m[2]] } : null;
    }).filter((x): x is { n: number; wd: number } => !!x),
    byMonthDay: nums(kv.BYMONTHDAY),
    byMonth: nums(kv.BYMONTH),
    bySetPos: nums(kv.BYSETPOS),
  };
}

const dim = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m 从 1 开始
const dow = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d)).getUTCDay();
type YMD = { y: number; m: number; d: number };
const dayNum = (x: YMD) => Date.UTC(x.y, x.m - 1, x.d) / 86400_000;
const fromDayNum = (n: number): YMD => { const t = new Date(n * 86400_000); return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() }; };

/// 一个月里符合 BYMONTHDAY / BYDAY 的日子（都没有时用默认的那一天）
function daysInMonth(y: number, m: number, r: RRule, defaultDay: number): number[] {
  const n = dim(y, m);
  let days: number[];
  if (r.byMonthDay.length) {
    days = r.byMonthDay.map((d) => (d > 0 ? d : n + d + 1)).filter((d) => d >= 1 && d <= n);
  } else if (r.byDay.length) {
    days = [];
    for (const b of r.byDay) {
      const all: number[] = [];
      for (let d = 1; d <= n; d++) if (dow(y, m, d) === b.wd) all.push(d);
      if (!b.n) days.push(...all);
      else { const pick = b.n > 0 ? all[b.n - 1] : all[all.length + b.n]; if (pick) days.push(pick); }
    }
  } else {
    days = defaultDay <= n ? [defaultDay] : [];
  }
  if (r.byMonthDay.length && r.byDay.length) days = days.filter((d) => r.byDay.some((b) => b.wd === dow(y, m, d)));
  days = [...new Set(days)].sort((a, b) => a - b);
  if (r.bySetPos.length) days = r.bySetPos.map((p) => (p > 0 ? days[p - 1] : days[days.length + p])).filter((d): d is number => d !== undefined).sort((a, b) => a - b);
  return days;
}

/// 展开重复事件：返回每一次的开始（和 start 同一种类型），只到 windowEnd 为止，最多 2000 次
/// 展开重复规则到 windowEnd 为止。给了 windowStart 时只返回这之后的（没有 COUNT 的规则直接跳到窗口附近开始算，
/// 很多年前开始的每天重复的事件也能展开到今天）
export function expandRRule(start: CalTime, rule: RRule, windowEnd: number, tz: string, windowStart = -Infinity, truncated?: () => void): CalTime[] {
  const out: CalTime[] = [];
  const base: YMD = "date" in start
    ? { y: +start.date.slice(0, 4), m: +start.date.slice(5, 7), d: +start.date.slice(8, 10) }
    : { y: start.local.y, m: start.local.m, d: start.local.d };
  const fixedOffsetMin = !("date" in start) && !start.tz
    ? Math.round((Date.UTC(start.local.y, start.local.m - 1, start.local.d, start.local.h, start.local.min, start.local.s) - start.ms) / 60_000)
    : 0;
  const make = (x: YMD): CalTime => "date" in start
    ? { date: ymd(x.y, x.m, x.d) }
    : zoned({ ...x, h: start.local.h, min: start.local.min, s: start.local.s }, start.tz && start.tz !== "UTC" ? { tz: start.tz } : { offsetMin: fixedOffsetMin });
  const untilMs = rule.until ? timeMs(rule.until, tz) + ("date" in rule.until ? 86400_000 - 1 : 0) : Infinity;
  const startMs = timeMs(start, tz);
  let count = 0;
  const emit = (x: YMD): boolean => {
    const t = x.y === base.y && x.m === base.m && x.d === base.d ? start : make(x);
    const ms = timeMs(t, tz);
    if (ms < startMs) return true;
    if (ms > untilMs || ms > windowEnd) return false;
    // RFC 5545 §3.3.10: a generated wall time in a DST gap does not consume COUNT.
    if ("ms" in t && t.tz) {
      const actual = localParts(ms,t.tz);
      if (actual.h !== t.local.h || actual.min !== t.local.min || actual.d !== t.local.d) return true;
    }
    if (rule.count !== null && count >= rule.count) return false;
    count++;
    if (ms < windowStart) return true;
    if (out.length >= 2000) { truncated?.(); return false; }
    out.push(t);
    return true;
  };
  const monthOK = (m: number) => !rule.byMonth.length || rule.byMonth.includes(m);
  // 没有 COUNT 时前面的次数不影响结果：从窗口前一个周期开始
  let i0 = 0;
  if (rule.count === null && Number.isFinite(windowStart)) {
    const ws = fromDayNum(Math.floor(windowStart / 86400_000));
    const periods = rule.freq === "DAILY" ? dayNum(ws) - dayNum(base)
      : rule.freq === "WEEKLY" ? (dayNum(ws) - dayNum(base)) / 7
      : rule.freq === "MONTHLY" ? (ws.y * 12 + ws.m) - (base.y * 12 + base.m)
      : ws.y - base.y;
    i0 = Math.max(0, Math.floor(periods / rule.interval) - 1);
  }
  let guard = 0;
  for (let i = i0; guard < 5000; i++, guard++) {
    let cands: YMD[] = [];
    if (rule.freq === "DAILY") {
      const x = fromDayNum(dayNum(base) + i * rule.interval);
      const okDay = !rule.byDay.length || rule.byDay.some((b) => b.wd === dow(x.y, x.m, x.d));
      const okMD = !rule.byMonthDay.length || rule.byMonthDay.some((d) => (d > 0 ? d : dim(x.y, x.m) + d + 1) === x.d);
      if (monthOK(x.m) && okDay && okMD) cands = [x];
      if (dayNum(x) * 86400_000 > windowEnd + 86400_000) break;
    } else if (rule.freq === "WEEKLY") {
      const monday = dayNum(base) - ((dow(base.y, base.m, base.d) + 6) % 7) + i * 7 * rule.interval;
      const wds = rule.byDay.length ? rule.byDay.map((b) => b.wd) : [dow(base.y, base.m, base.d)];
      cands = [...new Set(wds)].map((wd) => fromDayNum(monday + ((wd + 6) % 7))).filter((x) => monthOK(x.m)).sort((a, b) => dayNum(a) - dayNum(b));
      if (monday * 86400_000 > windowEnd + 86400_000) break;
    } else if (rule.freq === "MONTHLY") {
      const t = base.m - 1 + i * rule.interval;
      const y = base.y + Math.floor(t / 12), m = (t % 12) + 1;
      if (Date.UTC(y, m - 1, 1) > windowEnd + 86400_000) break;
      if (monthOK(m)) cands = daysInMonth(y, m, rule, base.d).map((d) => ({ y, m, d }));
    } else {
      const y = base.y + i * rule.interval;
      if (Date.UTC(y, 0, 1) > windowEnd + 86400_000) break;
      const months = rule.byMonth.length ? rule.byMonth : [base.m];
      for (const m of months) cands.push(...daysInMonth(y, m, { ...rule, bySetPos: [] }, base.d).map((d) => ({ y, m, d })));
      if (rule.bySetPos.length) cands = rule.bySetPos.map((p) => (p > 0 ? cands[p - 1] : cands[cands.length + p])).filter((x): x is YMD => !!x);
    }
    let stop = false;
    for (const x of cands) if (!emit(x)) { stop = true; break; }
    if (stop) break;
  }
  if (guard === 5000 && count !== rule.count) truncated?.();
  return out;
}

// MARK: 一个资源（.ics）→ 某段时间里的每一次

export interface Occurrence {
  /// 这一次的键（主事件展开的用原始开始时间；不重复的为 ""）
  key: string;
  event: VEvent;
  start: CalTime;
  end: CalTime;
  recurring: boolean;
}

/// 展开一个 .ics 里的全部事件（主事件 + 单次修改），只保留和 [from, to) 有交集的
export function occurrences(cal: Component, from: number, to: number, tz: string): Occurrence[] {
  const vtz = vtimezoneOffsets(cal);
  const evs = cal.children.filter((c) => c.name === "VEVENT").map((c) => readEvent(c, tz, vtz)).filter((e): e is VEvent => !!e);
  const out: Occurrence[] = [];
  const overlaps = (s: CalTime, e: CalTime) => timeMs(s, tz) < to && timeMs(e, tz) > from;
  const byUid = new Map<string, VEvent[]>();
  for (const e of evs) byUid.set(e.uid, [...(byUid.get(e.uid) ?? []), e]);
  for (const list of byUid.values()) {
    const master = list.find((e) => !e.recurrenceId);
    const overrides = new Map(list.filter((e) => e.recurrenceId).map((e) => [e.recurrenceId!, e]));
    if (master && (master.rrule || master.rdates.length)) {
      const rule = master.rrule ? parseRRule(master.rrule, tz) : null;
      // 往前多留一段：开始在窗口之前、但还没结束的那一次也要算进来
      const len0 = timeMs(master.end, tz) - timeMs(master.start, tz);
      const starts = rule ? expandRRule(master.start, rule, to, tz, from - Math.max(0, len0) - 2 * 86400_000) : [master.start];
      for (const r of master.rdates) if (!starts.some((s) => recurrenceKey(s) === recurrenceKey(r))) starts.push(r);
      const len = timeMs(master.end, tz) - timeMs(master.start, tz);
      for (const s of starts) {
        const key = recurrenceKey(s);
        if (master.exdates.has(key)) continue;
        const ov = overrides.get(key);
        if (ov) { overrides.delete(key); if (overlaps(ov.start, ov.end)) out.push({ key, event: ov, start: ov.start, end: ov.end, recurring: true }); continue; }
        const e: CalTime = "date" in s
          ? { date: addDaysStr(s.date, Math.max(1, Math.round(len / 86400_000))) }
          : { ms: s.ms + len, tz: s.tz, local: s.local };
        if (overlaps(s, e)) out.push({ key, event: master, start: s, end: e, recurring: true });
      }
      // 挪到了别处、原来那一次不在展开结果里的单次修改
      for (const [key, ov] of overrides) if (!master.exdates.has(key) && overlaps(ov.start, ov.end)) out.push({ key, event: ov, start: ov.start, end: ov.end, recurring: true });
    } else {
      for (const e of list) if (overlaps(e.start, e.end)) out.push({ key: e.recurrenceId ?? "", event: e, start: e.start, end: e.end, recurring: !!e.recurrenceId });
    }
  }
  return out;
}

// MARK: 改写

export interface EventFields {
  title?: string;
  start?: CalTime;
  end?: CalTime;
  location?: string;
  description?: string;
}

function touch(c: Component) {
  const seq = Number(prop(c, "SEQUENCE")?.value ?? 0) || 0;
  setProp(c, "SEQUENCE", String(seq + 1));
  const now = utcStamp(Date.now());
  setProp(c, "DTSTAMP", now);
  setProp(c, "LAST-MODIFIED", now);
}

function applyFields(c: Component, f: EventFields, vtz?: Map<string, number>) {
  if (f.title !== undefined) setProp(c, "SUMMARY", escapeText(f.title));
  if (f.location !== undefined) setProp(c, "LOCATION", f.location ? escapeText(f.location) : null);
  if (f.description !== undefined) setProp(c, "DESCRIPTION", f.description ? escapeText(f.description) : null);
  if (f.start) {
    const t = formatTime(f.start, prop(c, "DTSTART"), vtz);
    setProp(c, "DTSTART", t.value, t.params);
  }
  if (f.end) {
    const t = formatTime(f.end, prop(c, "DTEND") ?? prop(c, "DTSTART"), vtz);
    setProp(c, "DTEND", t.value, t.params);
    setProp(c, "DURATION", null);
  }
  touch(c);
}

const masterOf = (cal: Component, uid?: string) => cal.children.find((c) => c.name === "VEVENT" && !prop(c, "RECURRENCE-ID") && (!uid || prop(c, "UID")?.value === uid));
const overrideOf = (cal: Component, key: string, tz: string) => {
  const vtz = vtimezoneOffsets(cal);
  return cal.children.find((c) => {
    const r = c.name === "VEVENT" ? prop(c, "RECURRENCE-ID") : undefined;
    const t = r && parseTime(r, tz, vtz);
    return !!t && recurrenceKey(t) === key;
  });
};

/// 新建一个事件的 .ics。时刻用 UTC 写，全天用 DATE
type NewEventFields = Required<Pick<EventFields, "title" | "start" | "end">> & EventFields;

export function newEventICS(uid: string, f: NewEventFields, agent: boolean): string {
  return eventsICS([{uid, ...f}], agent);
}

function eventComponent(uid: string, f: NewEventFields, agent: boolean): Component {
  const ev: Component = { name: "VEVENT", props: [], children: [] };
  setProp(ev, "UID", uid);
  setProp(ev, "DTSTAMP", utcStamp(Date.now()));
  setProp(ev, "CREATED", utcStamp(Date.now()));
  const s = formatTime(f.start), e = formatTime(f.end);
  setProp(ev, "DTSTART", s.value, s.params);
  setProp(ev, "DTEND", e.value, e.params);
  setProp(ev, "SUMMARY", escapeText(f.title));
  if (f.location) setProp(ev, "LOCATION", escapeText(f.location));
  if (f.description) setProp(ev, "DESCRIPTION", escapeText(f.description));
  if ("date" in f.start) setProp(ev, "TRANSP", "TRANSPARENT");
  if (agent) setProp(ev, "X-ARDELVA-AGENT", "1");
  return ev;
}

export function eventsICS(events: (NewEventFields & {uid: string})[], agent = false): string {
  const cal: Component = { name: "VCALENDAR", props: [
    { name: "VERSION", params: {}, value: "2.0" }, { name: "PRODID", params: {}, value: "-//Ardelva//Calendar//ZH" },
  ], children: events.map(e => eventComponent(e.uid, e, agent)) };
  return serializeICS(cal);
}

/// 改整个事件（不重复的事件，或者重复事件的整个系列——这时不能改时间）
export function editWhole(ics: string, uid: string, f: EventFields): string | null {
  const cal = parseICS(ics);
  const m = cal && masterOf(cal, uid);
  if (!cal || !m) return null;
  applyFields(m, f, vtimezoneOffsets(cal));
  return serializeICS(cal);
}

/// 只改重复事件的某一次：有单次修改就改它，没有就从主事件复制一份
export function editOccurrence(ics: string, uid: string, key: string, f: EventFields, tz: string): string | null {
  const cal = parseICS(ics);
  const m = cal && masterOf(cal, uid);
  if (!cal || !m) return null;
  const vtz = vtimezoneOffsets(cal);
  let ov = overrideOf(cal, key, tz);
  if (!ov) {
    const master = readEvent(m, tz, vtz);
    if (!master) return null;
    // 原来那一次的开始、结束
    const rule = master.rrule ? parseRRule(master.rrule, tz) : null;
    const len = timeMs(master.end, tz) - timeMs(master.start, tz);
    // 只需要展开 key 那一天前后
    const km = Date.UTC(+key.slice(0, 4), +key.slice(4, 6) - 1, +key.slice(6, 8));
    const all = rule ? (Number.isFinite(km) ? expandRRule(master.start, rule, km + 3 * 86400_000, tz, km - 3 * 86400_000) : expandRRule(master.start, rule, Date.UTC(2200, 0, 1), tz)) : [];
    const orig = all.find((s) => recurrenceKey(s) === key) ?? master.rdates.find((s) => recurrenceKey(s) === key);
    if (!orig) return null;
    const origEnd: CalTime = "date" in orig ? { date: addDaysStr(orig.date, Math.max(1, Math.round(len / 86400_000))) } : { ms: orig.ms + len, tz: orig.tz, local: orig.local };
    ov = { name: "VEVENT", props: m.props.filter((p) => !["RRULE", "EXDATE", "RDATE", "EXRULE", "DTSTART", "DTEND", "DURATION", "SEQUENCE"].includes(p.name)), children: [] };
    const ds = prop(m, "DTSTART")!;
    const rid = formatTime(orig, ds, vtz);
    ov.props.push({ name: "RECURRENCE-ID", params: rid.params, value: rid.value });
    const s = formatTime(orig, ds, vtz), e = formatTime(origEnd, prop(m, "DTEND") ?? ds, vtz);
    ov.props.push({ name: "DTSTART", params: s.params, value: s.value }, { name: "DTEND", params: e.params, value: e.value });
    ov.props.push({ name: "SEQUENCE", params: {}, value: prop(m, "SEQUENCE")?.value ?? "0" });
    cal.children.push(ov);
  }
  applyFields(ov, f, vtz);
  return serializeICS(cal);
}

/// 删除重复事件的某一次：主事件加 EXDATE，去掉这一次的单次修改
export function deleteOccurrence(ics: string, uid: string, key: string, tz: string): string | null {
  const cal = parseICS(ics);
  const m = cal && masterOf(cal, uid);
  if (!cal || !m) return null;
  const ov = overrideOf(cal, key, tz);
  if (ov) cal.children = cal.children.filter((c) => c !== ov);
  const ds = prop(m, "DTSTART")!;
  const vtz = vtimezoneOffsets(cal);
  const st = parseTime(ds, tz, vtz);
  if (!st) return null;
  // 键 → 时间：全天直接是日期；否则是 UTC，按主事件的写法写回
  let t: CalTime;
  if ("date" in st) t = { date: `${key.slice(0, 4)}-${key.slice(4, 6)}-${key.slice(6, 8)}` };
  else {
    const p = parseTimeValue(key, {}, tz)!;
    t = { ...p, tz: st.tz } as CalTime;
  }
  const v = formatTime(t, ds, vtz);
  m.props.push({ name: "EXDATE", params: v.params, value: v.value });
  touch(m);
  return serializeICS(cal);
}

/// 回复邀请：把自己（emails 里任意一个）的 PARTSTAT 改掉。所有 VEVENT（主事件和单次修改）都改
export function setPartstat(ics: string, emails: string[], status: "ACCEPTED" | "DECLINED" | "TENTATIVE"): string | null {
  const cal = parseICS(ics);
  if (!cal) return null;
  const mine = new Set(emails.map((e) => e.toLowerCase()));
  let hit = false;
  for (const c of cal.children.filter((x) => x.name === "VEVENT")) {
    for (const p of c.props) {
      if (p.name === "ATTENDEE" && mine.has(mailto(p.value))) {
        p.params.PARTSTAT = status;
        delete p.params.RSVP;
        hit = true;
      }
    }
    if (hit) touch(c);
  }
  return hit ? serializeICS(cal) : null;
}
