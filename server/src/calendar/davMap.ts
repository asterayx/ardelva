// Ardelva 日程 ↔ iCalendar（CalDAV 资源）。
// 笔记里的日程是唯一的数据来源：系统日历通过 CalDAV 读写时，读出来的 .ics 每次由笔记现算，
// 写进来的 .ics 换成笔记的属性后保存。只支持笔记能表达的那部分；表达不了的规则直接拒绝，不偷偷丢掉。

import {
  addDaysStr,
  escapeText,
  parseICS,
  parseTime,
  prop,
  props,
  readEvent,
  serializeICS,
  setProp,
  utcStamp,
  vtimezoneOffsets,
  type CalTime,
  type Component,
} from "./ics";
import { instances, midnight, PlanError, readEntry, stamp, writeEntry, type Entry } from "./personal";

const local = (ms: number, tz: string) => stamp(ms, tz).slice(0, 19).replace(/[-:]/g, "");
const offset = (ms: number, tz: string) => {
  const s = stamp(ms, tz).slice(-6);
  return (s[0] === "-" ? -1 : 1) * (Number(s.slice(1, 3)) * 60 + Number(s.slice(4, 6)));
};
const offsetText = (min: number) =>
  (min < 0 ? "-" : "+") +
  String(Math.floor(Math.abs(min) / 60)).padStart(2, "0") +
  String(Math.abs(min) % 60).padStart(2, "0");

function time(c: Component, name: string, ms: number, tz: string, date: string | null) {
  if (date) setProp(c, name, date.replace(/-/g, ""), { VALUE: "DATE" });
  else if (tz === "UTC") setProp(c, name, utcStamp(ms));
  else setProp(c, name, local(ms, tz), { TZID: tz });
}
/// 原来那一次的键（Entry.exceptions / excluded）写成 RECURRENCE-ID / EXDATE 的值
const keyDate = (key: number) => new Date(key).toISOString().slice(0, 10);

/// 时区说明：只写开始那一年的偏移和切换点。日历 App 认得 TZID（IANA 名称）时用自己的时区库
function vtimezone(tz: string, around: number): Component {
  const year = new Date(around).getUTCFullYear();
  const z: Component = { name: "VTIMEZONE", props: [{ name: "TZID", params: {}, value: tz }], children: [] };
  const begin = Date.UTC(year, 0, 1),
    end = Date.UTC(year + 1, 0, 1);
  const changes: number[] = [];
  for (let t = begin, last = offset(begin, tz); t < end; t += 86400000) {
    const next = offset(t + 86400000, tz);
    if (next === last) continue;
    let lo = t,
      hi = t + 86400000;
    while (hi - lo > 60000) {
      const mid = lo + Math.floor((hi - lo) / 120000) * 60000;
      if (offset(mid, tz) === last) lo = mid;
      else hi = mid;
    }
    changes.push(hi);
    last = next;
  }
  const part = (name: string, at: number, from: number, to: number) => ({
    name,
    props: [
      { name: "DTSTART", params: {}, value: local(at + from * 60000, "UTC") },
      { name: "TZOFFSETFROM", params: {}, value: offsetText(from) },
      { name: "TZOFFSETTO", params: {}, value: offsetText(to) },
    ],
    children: [],
  });
  if (!changes.length) {
    const o = offset(begin, tz);
    z.children.push(part("STANDARD", Date.UTC(1970, 0, 1) - o * 60000, o, o));
    return z;
  }
  for (const at of changes) {
    const from = offset(at - 60000, tz),
      to = offset(at, tz);
    // 切换点用切换前的当地时间写（RFC 5545 3.6.5）
    z.children.push(part(to > from ? "DAYLIGHT" : "STANDARD", at, from, to));
  }
  return z;
}

function alarm(minutes: number): Component {
  return {
    name: "VALARM",
    props: [
      { name: "ACTION", params: {}, value: "DISPLAY" },
      { name: "DESCRIPTION", params: {}, value: "Reminder" },
      { name: "TRIGGER", params: {}, value: minutes ? `-PT${minutes}M` : "PT0S" },
    ],
    children: [],
  };
}

function component(e: Entry, recurrence: number | null, master: Entry): Component {
  const c: Component = { name: "VEVENT", props: [], children: [] };
  setProp(c, "UID", e.uid);
  setProp(c, "DTSTAMP", utcStamp(Date.now()));
  if (recurrence != null) time(c, "RECURRENCE-ID", recurrence, master.tzid, master.allDay ? keyDate(recurrence) : null);
  time(c, "DTSTART", e.start, e.tzid, e.allDay ? e.startDate : null);
  time(c, "DTEND", e.end, e.endTzid, e.allDay ? e.endDate : null);
  setProp(c, "SUMMARY", escapeText(e.title));
  if (e.location) setProp(c, "LOCATION", escapeText(e.location));
  if (e.description) setProp(c, "DESCRIPTION", escapeText(e.description));
  setProp(c, "STATUS", e.status);
  setProp(c, "TRANSP", e.transparent ? "TRANSPARENT" : "OPAQUE");
  if (e.reminder != null) c.children.push(alarm(e.reminder));
  return c;
}

export function entryToICS(e: Entry): string {
  const cal: Component = {
    name: "VCALENDAR",
    props: [
      { name: "VERSION", params: {}, value: "2.0" },
      { name: "PRODID", params: {}, value: "-//Ardelva//Calendar//EN" },
    ],
    children: [],
  };
  const master = component(e, null, e);
  const events = [master];
  if (e.rrule) {
    setProp(master, "RRULE", e.rrule);
    const removed = [...(e.excluded ?? [])];
    for (const raw of e.exceptions) {
      const [key, md] = JSON.parse(raw) as [number, string | null];
      const edited = md ? readEntry(md, e.tzid) : null;
      if (edited) events.push(component(edited, key, e));
      else removed.push(key);
    }
    for (const key of [...new Set(removed)].sort((a, b) => a - b)) {
      if (e.allDay) master.props.push({ name: "EXDATE", params: { VALUE: "DATE" }, value: keyDate(key).replace(/-/g, "") });
      else if (e.tzid === "UTC") master.props.push({ name: "EXDATE", params: {}, value: utcStamp(key) });
      else master.props.push({ name: "EXDATE", params: { TZID: e.tzid }, value: local(key, e.tzid) });
    }
  }
  const zones = new Set<string>();
  if (!e.allDay) for (const x of [e, ...e.exceptions.map((s) => JSON.parse(s)[1]).filter(Boolean).map((md) => readEntry(md, e.tzid)!)])
    for (const z of [x.tzid, x.endTzid]) if (z !== "UTC") zones.add(z);
  for (const z of zones) cal.children.push(vtimezone(z, e.start));
  cal.children.push(...events);
  return serializeICS(cal);
}

// MARK: 写进来

/// 笔记支持的重复规则：FREQ 在前，去掉不影响结果的 WKST（每周且只有一个星期几时）
function rule(raw: string | null) {
  if (!raw) return "";
  const parts = raw
    .toUpperCase()
    .split(";")
    .filter((p) => p && !/^WKST=/.test(p));
  const freq = parts.find((p) => p.startsWith("FREQ="));
  const rest = parts.filter((p) => p !== freq && p !== "INTERVAL=1");
  if (!freq) throw new PlanError("不支持的重复规则", 403);
  return [freq, ...rest].join(";");
}

/// 第一个相对开始时间、在开始之前（或正好开始时）的提醒，换成「提前几分钟」
function reminderOf(c: Component): number | null {
  for (const a of c.children.filter((x) => x.name === "VALARM")) {
    const action = (prop(a, "ACTION")?.value ?? "").toUpperCase();
    const t = prop(a, "TRIGGER");
    if (!t || !["DISPLAY", "AUDIO"].includes(action) || t.params.VALUE === "DATE-TIME") continue;
    if ((t.params.RELATED ?? "START").toUpperCase() !== "START") continue;
    const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(t.value.trim());
    if (!m) continue;
    const minutes = ((+(m[2] ?? 0) * 7 + +(m[3] ?? 0)) * 24 + +(m[4] ?? 0)) * 60 + +(m[5] ?? 0) + Math.ceil(+(m[6] ?? 0) / 60);
    if (m[1] !== "-" && minutes) continue;
    if (minutes <= 10080) return minutes;
  }
  return null;
}

/// RECURRENCE-ID / EXDATE → 原来那一次的键
function keyOf(t: CalTime, allDay: boolean) {
  if ("date" in t) return Date.parse(t.date);
  return allDay ? Date.parse(t.local.y + "-" + String(t.local.m).padStart(2, "0") + "-" + String(t.local.d).padStart(2, "0")) : t.ms;
}

function fields(c: Component, tz: string, vtz: Map<string, number>, untitled: string, fallbackZone: string) {
  const v = readEvent(c, tz, vtz);
  if (!v) throw new PlanError("请检查日程时间", 400);
  const allDay = "date" in v.start;
  const zoneOf = (t: CalTime) => ("ms" in t && t.tz ? t.tz : fallbackZone);
  const start = "date" in v.start ? midnight(v.start.date, tz) : v.start.ms;
  const startDate = "date" in v.start ? v.start.date : null;
  let endDate = "date" in v.end ? v.end.date : null;
  if (allDay && (!endDate || endDate <= startDate!)) endDate = addDaysStr(startDate!, 1);
  const end = allDay ? midnight(endDate!, tz) : "ms" in v.end ? v.end.ms : start;
  return {
    v,
    entry: {
      uid: v.uid,
      title: v.title.trim() || untitled,
      location: v.location,
      description: v.description,
      allDay,
      start,
      end: allDay ? end : Math.max(end, start + 60000),
      startDate,
      endDate: allDay ? endDate : null,
      tzid: allDay ? tz : zoneOf(v.start),
      endTzid: allDay ? tz : zoneOf("ms" in v.end ? v.end : v.start),
      status: ["TENTATIVE", "CANCELLED"].includes(v.status) ? v.status : "CONFIRMED",
      transparent: v.transparent,
      reminder: reminderOf(c),
      exceptions: [],
    } as Entry,
  };
}

/// .ics → 日程。old 是笔记里原来的日程：保留 .ics 里没有的东西（关联的待办、单次修改笔记里的其他属性）
export function icsToEntry(ics: string, opt: { tz: string; uid: string; untitled: string; old?: Entry }): Entry {
  const cal = parseICS(ics);
  if (!cal || cal.name !== "VCALENDAR") throw new PlanError("不是有效的日历数据", 400);
  const events = cal.children.filter((c) => c.name === "VEVENT");
  if (!events.length || cal.children.some((c) => ["VTODO", "VJOURNAL"].includes(c.name)))
    throw new PlanError("这个日历只保存日程", 403);
  if (events.some((c) => prop(c, "UID")?.value !== opt.uid)) throw new PlanError("日程标识与地址不一致", 400);
  const masters = events.filter((c) => !prop(c, "RECURRENCE-ID"));
  if (masters.length !== 1) throw new PlanError("不是有效的日历数据", 400);
  const vtz = vtimezoneOffsets(cal),
    old = opt.old;
  const { v, entry } = fields(masters[0], opt.tz, vtz, opt.untitled, old?.tzid ?? opt.tz);
  entry.rrule = rule(v.rrule);
  entry.taskRef = old?.taskRef;
  if (props(masters[0], "RDATE").length) throw new PlanError("不支持的重复规则", 403);
  if (entry.rrule) {
    const before = new Map((old?.exceptions ?? []).map((s) => JSON.parse(s) as [number, string | null]));
    const excluded = new Set<number>();
    for (const p of props(masters[0], "EXDATE"))
      for (const value of p.value.split(",")) {
        const t = parseTime({ ...p, value: value.trim() }, entry.tzid, vtz);
        if (t) excluded.add(keyOf(t, entry.allDay));
      }
    const exceptions: string[] = [];
    for (const c of events.filter((x) => prop(x, "RECURRENCE-ID"))) {
      const t = parseTime(prop(c, "RECURRENCE-ID")!, entry.tzid, vtz);
      if (!t) throw new PlanError("无效的重复例外", 400);
      const key = keyOf(t, entry.allDay);
      const once = fields(c, opt.tz, vtz, opt.untitled, entry.tzid).entry;
      excluded.delete(key);
      if (once.status === "CANCELLED") {
        exceptions.push(JSON.stringify([key, null]));
        continue;
      }
      once.taskRef = entry.taskRef;
      exceptions.push(JSON.stringify([key, writeEntry(before.get(key) ?? "", { ...once, rrule: "" })]));
    }
    // 笔记里原来就是「删掉这一次」的，保持原样，免得每次同步都改写
    for (const key of excluded)
      if (before.has(key) && before.get(key) === null) {
        excluded.delete(key);
        exceptions.push(JSON.stringify([key, null]));
      }
    entry.exceptions = exceptions.sort();
    if (excluded.size) entry.excluded = [...excluded].sort((a, b) => a - b);
  }
  const checked = readEntry(writeEntry("", entry), opt.tz);
  if (!checked) throw new PlanError("不是有效的日历数据", 400);
  if (checked.exceptions.length) instances(checked, checked.start, checked.start + 1);
  return checked;
}
