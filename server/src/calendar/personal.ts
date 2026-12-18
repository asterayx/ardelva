import { localParts, zonedTime } from "./time";
import { addDaysStr, expandRRule, parseRRule, timeMs } from "./ics";
import { parseProperties, setFrontmatter, splitFrontmatterBlock, type Prop } from "../notes/properties";

export const INTERNAL = "internal";
export class PlanError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}
export const pad = (v: number) => String(v).padStart(2, "0");
export function zone(value: string) {
  if (typeof value === "string" && /^(UTC|[A-Za-z_]+\/[A-Za-z_0-9+\-/]+)$/.test(value)) {
    try {
      localParts(0, value);
      return value;
    } catch {}
  }
  throw new PlanError("请选择有效的城市时区");
}
export function stamp(ms: number, tz: string) {
  const { y, m, d, h, min } = localParts(ms, tz);
  const off = Date.UTC(y, m - 1, d, h, min) / 60000 - Math.floor(ms / 60000);
  return `${y}-${pad(m)}-${pad(d)}T${pad(h)}:${pad(min)}:${pad(new Date(ms).getUTCSeconds())}${off < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}
export function wallChoices(date: string, clock: string, tz: string) {
  zone(tz);
  const base = Date.parse(date + "T" + clock + ":00Z");
  if (!Number.isFinite(base)) return [];
  const times = new Set<number>();
  for (const side of [-1, 1]) {
    const off = stamp(base + side * 86400000, tz).slice(-6);
    const t = Date.parse(date + "T" + clock + off);
    if (stamp(t, tz).slice(0, 16) === date + "T" + clock) times.add(t);
  }
  return [...times].sort((a, b) => a - b);
}
export function wall(date: string, clock: string, tz: string, choice?: number) {
  const times = wallChoices(date, clock, tz);
  if (!times.length) throw new PlanError("当地时间不存在，请重新选择");
  if (times.length > 1 && !times.includes(choice!)) throw new PlanError("当地时间重复，请选择偏移量");
  return times.length > 1 ? choice! : times[0];
}
export function midnight(day: string, tz: string) {
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || !isFinite(Date.parse(day)) || addDaysStr(day, 0) !== day)
    throw new PlanError("无效日期");
  return zonedTime(+day.slice(0, 4), +day.slice(5, 7), +day.slice(8), 0, 0, tz);
}
export interface PlanFields {
  tzid?: string;
  endTzid?: string;
  rrule?: string;
  reminder?: number | null;
  taskRef?: string;
  requestId?: string;
}
export interface Entry extends PlanFields {
  title: string;
  location: string;
  description: string;
  allDay: boolean;
  start: number;
  end: number;
  startDate: string | null;
  endDate: string | null;
  tzid: string;
  endTzid: string;
  uid: string;
  status: string;
  transparent: boolean;
  exceptions: string[];
  excluded?: number[];
}
export const isEventType = (v: unknown) => typeof v === "string" && /^(event|日程)$/i.test(v.trim());
export function props(md: string) {
  const fm = splitFrontmatterBlock(md);
  return fm ? parseProperties(fm.fm) : null;
}
function checkedStamp(s: string, tz: string) {
  const t = Date.parse(s);
  if (!Number.isFinite(t) || stamp(t, tz) !== s.replace(/Z$/, "+00:00").replace(/(T\d\d:\d\d)([+-])/, "$1:00$2"))
    throw new PlanError("日期、偏移量与时区不一致");
  return t;
}
export function readEntry(md: string, display: string): Entry | null {
  const list = props(md);
  if (!list) return null;
  const p = Object.fromEntries(list.map((x) => [x.key, x.value]));
  if (!isEventType(p.type)) return null;
  const str = (k: string) => (typeof p[k] === "string" ? (p[k] as string) : "");
  const uid = str("uid"),
    title = str("title").trim(),
    allDay = p.all_day === true;
  if (!uid || !title || Object.keys(p).length !== list.length) throw new PlanError("请检查日程标识、标题和属性");
  const tzid = allDay ? display : zone(str("tzid")),
    endTzid = allDay ? display : zone(str("end_tzid") || tzid);
  const a = str("start"),
    b = str("end");
  const start = allDay ? midnight(a, display) : checkedStamp(a, tzid);
  const end = allDay ? midnight(b, display) : checkedStamp(b, endTzid);
  if (end <= start) throw new PlanError("结束时间要晚于开始时间");
  const rrule = str("rrule");
  if (
    rrule &&
    (!/^FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)(;(COUNT=[1-9]\d{0,3}|INTERVAL=[1-9]\d{0,2}|UNTIL=\d{8}(T\d{6}Z)?|BYDAY=(MO|TU|WE|TH|FR|SA|SU)(,(MO|TU|WE|TH|FR|SA|SU))*))*$/.test(
      rrule,
    ) ||
      !parseRRule(rrule, tzid))
  )
    throw new PlanError("不支持的重复规则");
  // EXDATE is keyed by the original occurrence, even after an override moved it.
  const excluded: number[] = [];
  for (const field of list.filter((x) => /^exdates?$/i.test(x.key))) {
    if (!rrule) throw new PlanError("排除日期需要重复规则");
    const values = Array.isArray(field.value) ? field.value : [field.value];
    for (const value of values) {
      if (typeof value !== "string" && !(allDay && typeof value === "number" && /^\d{8}$/.test(String(value))))
        throw new PlanError("无效的排除日期");
      for (const part of String(value).split(",")) {
        const date = part
          .trim()
          .replace(
            /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/,
            (_, y, m, d, h, min, sec, z) =>
              y + "-" + m + "-" + d + (h ? "T" + h + ":" + min + ":" + sec + (z || "") : ""),
          );
        let key: number;
        if (allDay) key = midnight(date, "UTC");
        else if (/^\d{4}-\d\d-\d\dT\d\d:\d\d(:00)?$/.test(date))
          key = wall(date.slice(0, 10), date.slice(11, 16), tzid);
        else key = checkedStamp(date, date.endsWith("Z") ? "UTC" : tzid);
        excluded.push(key);
        if (excluded.length > 2000) throw new PlanError("排除日期过多");
      }
    }
  }
  const reminder = p.reminder;
  if (
    reminder != null &&
    (typeof reminder !== "number" || !Number.isInteger(reminder) || reminder < 0 || reminder > 10080)
  )
    throw new PlanError("请检查提醒时间");
  return {
    uid,
    title,
    start,
    end,
    allDay,
    startDate: allDay ? a : null,
    endDate: allDay ? b : null,
    tzid,
    endTzid,
    rrule,
    location: str("location"),
    description: str("description"),
    status: str("status").toUpperCase() || "CONFIRMED",
    transparent: p.busy === false,
    taskRef: str("task_ref"),
    reminder: reminder ?? null,
    ...(excluded.length ? { excluded: [...new Set(excluded)] } : {}),
    exceptions: Array.isArray(p.exceptions) ? p.exceptions : [],
  };
}
export function writeEntry(md: string, e: Entry) {
  const fields: Record<string, Prop["value"]> = {
    type: "event",
    uid: e.uid,
    title: e.title,
    start: e.allDay ? e.startDate : stamp(e.start, e.tzid),
    end: e.allDay ? e.endDate : stamp(e.end, e.endTzid),
    tzid: e.allDay ? null : e.tzid,
    end_tzid: e.allDay || e.endTzid === e.tzid ? null : e.endTzid,
    all_day: e.allDay,
    status: e.status.toLowerCase(),
    busy: !e.transparent,
    location: e.location || null,
    description: e.description || null,
    rrule: e.rrule || null,
    task_ref: e.taskRef || null,
    reminder: e.reminder ?? null,
    exdate: e.excluded?.length
      ? e.excluded.map((k) => (e.allDay ? new Date(k).toISOString().slice(0, 10) : stamp(k, e.tzid)))
      : null,
    exceptions: e.exceptions.length ? e.exceptions : null,
  };
  const keep = (props(md) ?? []).filter((x) => !Object.hasOwn(fields, x.key) && !/^exdates?$/i.test(x.key));
  for (const [key, value] of Object.entries(fields)) {
    if (value == null) continue;
    if (typeof value === "string" && /[\r\n]/.test(value))
      keep.push({ key, value, type: "text", raw: key + ": " + JSON.stringify(value) });
    else
      keep.push({
        key,
        value,
        type: Array.isArray(value)
          ? "list"
          : typeof value === "boolean"
            ? "checkbox"
            : typeof value === "number"
              ? "number"
              : "text",
      });
  }
  return setFrontmatter(md, keep);
}
export function instances(e: Entry, from: number, to: number) {
  const result = new Map<number, Entry>();
  function include(key: number, x: Entry) {
    if (x.start < to && x.end > from && x.status !== "CANCELLED") result.set(key, x);
  }
  if (e.status === "CANCELLED") return result;
  if (!e.rrule) {
    include(originalKey(e), e);
    return result;
  }
  const duration = e.end - e.start;
  const days = e.allDay ? (Date.parse(e.endDate!) - Date.parse(e.startDate!)) / 86400000 : 0;
  const first = e.allDay
    ? { date: e.startDate! }
    : { ms: e.start, tz: e.tzid, local: { ...localParts(e.start, e.tzid), s: new Date(e.start).getUTCSeconds() } };
  for (const t of expandRRule(first, parseRRule(e.rrule, e.tzid)!, to, e.tzid, from - duration - 86400000, () => {
    throw new PlanError("重复日程展开达到上限，请缩小查询范围");
  })) {
    const start = timeMs(t, e.tzid),
      startDate = "date" in t ? t.date : null,
      endDate = startDate ? addDaysStr(startDate, days) : null;
    include(startDate ? Date.parse(startDate) : start, {
      ...e,
      start,
      startDate,
      endDate,
      end: endDate ? midnight(endDate, e.tzid) : start + duration,
    });
  }
  // Overrides may move into the window from an arbitrary original date.
  for (const raw of e.exceptions) {
    const [key, override] = JSON.parse(raw);
    if (!Number.isSafeInteger(key)) throw new PlanError("无效的重复例外");
    result.delete(key);
    if (override) {
      const edited = readEntry(override, e.tzid);
      if (!edited || edited.uid !== e.uid || edited.rrule) throw new PlanError("无效的重复例外");
      include(key, { ...edited, rrule: e.rrule });
    }
  }
  for (const key of e.excluded ?? []) result.delete(key);
  return result;
}

// DATE instances have a stable civil key even when the viewer crosses midnight.
export function originalKey(e: Entry) {
  return e.allDay ? Date.parse(e.startDate!) : e.start;
}
export function instanceAt(entry: Entry, key: number) {
  if (!Number.isSafeInteger(key) || Math.abs(key) > 8640000000000000) return null;
  if (entry.excluded?.includes(key)) return null;
  const moved = entry.exceptions.map((s) => JSON.parse(s)).find(([k]) => k === key);
  if (moved) return moved[1] ? readEntry(moved[1], entry.tzid) : null;
  const from = entry.allDay ? midnight(new Date(key).toISOString().slice(0, 10), entry.tzid) : key;
  return instances(entry, from, from + 1).get(key);
}
