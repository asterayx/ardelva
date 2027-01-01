import { cities } from "./cities";
import { zone, stamp, PlanError, wallChoices } from "./personal";
import { addDaysStr } from "./ics";
import { days, merge, subtract, type Interval } from "./slots";
import { stageOf, details } from "../notes/gtd";
import type { NoteTask } from "../notes/todo";
import type { PageEntry } from "../notes/pages";

export interface Person {
  id: string;
  name: string;
  tz: string;
  hours?: string;
  week?: number[];
  lunch?: string;
  busy?: Interval[];
  burden?: number;
  holidays?: string[];
}
const DAY_CODES: Record<string, number> = {
  mon: 1, mo: 1, monday: 1, 周一: 1, 星期一: 1,
  tue: 2, tu: 2, tuesday: 2, 周二: 2, 星期二: 2,
  wed: 3, we: 3, wednesday: 3, 周三: 3, 星期三: 3,
  thu: 4, th: 4, thursday: 4, 周四: 4, 星期四: 4,
  fri: 5, fr: 5, friday: 5, 周五: 5, 星期五: 5,
  sat: 6, sa: 6, saturday: 6, 周六: 6, 星期六: 6,
  sun: 7, su: 7, sunday: 7, 周日: 7, 周天: 7, 星期日: 7,
};
export function people(pages: PageEntry[], exclude: string[] = []): Person[] {
  const excluded = exclude.map((d) => d.replace(/^\/+|\/+$/g, "").toLowerCase()).filter(Boolean);
  return pages
    .filter((p) => {
      if (p.type !== "人" && p.type !== "Person" && p.type !== "People") return false;
      const low = p.path.toLowerCase();
      if (excluded.some((d) => low === d || low.startsWith(d + "/"))) return false;
      const rawName = String(p.props.name || p.title || "").trim();
      return !!rawName && !/^\{\{[^{}]+\}\}$/.test(rawName);
    })
    .map((p) => {
      const v = p.props,
        week = Array.isArray(v.working_days)
          ? v.working_days
              .map((w) => Number(w) || DAY_CODES[String(w).trim().toLowerCase()] || 0)
              .filter((x) => x >= 1 && x <= 7)
          : undefined;
      return {
        id: p.id,
        name: String(v.name || p.title),
        tz: String(v.timezone || ""),
        hours: String(v.working_hours || ""),
        week,
      };
    });
}
export function reference(text: string, base: string, contacts: () => Person[]) {
  const iana = text.match(/(?:^|\s)([A-Za-z_]+\/[A-Za-z_]+(?:\/[A-Za-z_]+)?)(?=\s|时间|$)/)?.[1];
  if (iana) return zone(iana);
  const named = Object.entries(cities).filter(([city]) => text.toLowerCase().includes(city.toLowerCase()));
  if (named.length) {
    const explicit = named.filter(([name]) =>
      new RegExp(name + "\\s*(?:当地时间|时间|(?:local\\s+)?time\\b)", "i").test(text),
    );
    const zones = new Set((explicit.length ? explicit : named).map(([, z]) => z));
    if (zones.size !== 1) throw new PlanError("请确认按哪个城市的时间");
    return [...zones][0];
  }
  if (/\b(CST|IST|PST|EST|BST)\b/.test(text)) throw new PlanError("时区有歧义，请指定城市");
  if (/那边|当地时间|their time|local time/i.test(text)) {
    const matches = contacts().filter((p) => p.name && text.toLowerCase().includes(p.name.toLowerCase()));
    if (matches.length !== 1 || !matches[0].tz) throw new PlanError("请确认对方所在城市");
    return zone(matches[0].tz);
  }
  return base;
}
const minute = 60000;
const validHours = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/;
function windows(p: Person, from: number, to: number) {
  zone(p.tz);
  if (!p.hours || !validHours.test(p.hours) || !p.week?.length) return null;
  const intervals = (hours: string) =>
    days(from - 2 * 86400000, to, p.tz).flatMap((day) => {
      if (!p.week!.includes(day.weekday) || p.holidays?.includes(day.date)) return [];
      const [a, b] = hours.split("-");
      const start = wallChoices(day.date, a, p.tz)[0],
        end = wallChoices(b <= a ? addDaysStr(day.date, 1) : day.date, b, p.tz).at(-1);
      return start && end ? [{ start, end }] : [];
    });
  return subtract(intervals(p.hours), p.lunch && validHours.test(p.lunch) ? intervals(p.lunch) : []);
}
export function recommend(group: Person[], from: number, to: number, duration: number, soft = false, buffer = 0) {
  if (
    !group.length ||
    group.length > 30 ||
    !(to > from && to - from <= 32 * 86400000) ||
    !Number.isInteger(duration) ||
    duration < 5 ||
    duration > 1440
  )
    throw new PlanError("请检查排期范围");
  const available = group.map((p) => windows(p, from, to));
  const busy = merge(
    group.flatMap((p) => p.busy ?? []).map((b) => ({ start: b.start - buffer * minute, end: b.end + buffer * minute })),
  );
  const candidates: { start: number; end: number; outside: number[]; score: number[] }[] = [];
  const len = duration * minute;
  for (let start = Math.ceil(from / (15 * minute)) * 15 * minute; start + len <= to; start += 15 * minute) {
    const end = start + len;
    if (busy.some((b) => b.start < end && b.end > start)) continue;
    const outside = available.map((w) =>
      !w
        ? -1
        : duration - w.reduce((sum, v) => sum + Math.max(0, Math.min(v.end, end) - Math.max(v.start, start)) / minute, 0),
    );
    const count = outside.filter((v) => v > 0).length;
    if (!soft && outside.some((v) => v !== 0)) continue;
    const cost = outside.map((v) => Math.max(0, v));
    candidates.push({
      start,
      end,
      outside,
      score: [
        count,
        Math.max(...cost),
        cost.reduce((a, b) => a + b, 0),
        cost.reduce((sum, v, i) => sum + v * (group[i].burden ?? 0), 0),
        start,
      ],
    });
  }
  candidates.sort((a, b) => {
    for (let i = 0; i < a.score.length; i++) if (a.score[i] !== b.score[i]) return a.score[i] - b.score[i];
    return 0;
  });
  const best: typeof candidates = [];
  for (const c of candidates) {
    if (best.every((x) => x.end <= c.start || x.start >= c.end)) best.push(c);
    if (best.length === 3) break;
  }
  return best;
}
export function review<T extends NoteTask & { noteId: string }>(
  tasks: T[],
  events: (Interval & { id: string })[],
  from: number,
  to: number,
  tz: string,
  now: number,
) {
  const today = stamp(now, tz).slice(0, 10),
    first = stamp(from, tz).slice(0, 10),
    last = stamp(to - 1, tz).slice(0, 10);
  const unique = [...new Map(tasks.map((x) => [x.noteId + ":" + (x.blockId ?? x.line), x])).values()];
  const open = unique.filter((x) => !x.cancelled && !x.done);
  const actions = open.filter((x) => stageOf(x.raw) === "next" && (!x.start || x.start <= today));
  const completed = unique.filter((x) => x.done && x.doneDate && x.doneDate >= first && x.doneDate <= last);
  const waiting = open.filter(
    (x) => stageOf(x.raw) === "waiting" && (!details(x.raw).follow || details(x.raw).follow <= today),
  );
  const inbox = open.filter((x) => stageOf(x.raw) === "inbox"),
    later = open.filter((x) => stageOf(x.raw) === "someday");
  const minutes = merge(
    events.map((x) => ({ start: Math.max(from, x.start), end: Math.min(to, x.end) })).filter((x) => x.start < x.end),
  ).reduce((n, x) => n + (x.end - x.start) / minute, 0);
  return { actions, completed, waiting, inbox, later, minutes };
}

// Only replace our own delimited snapshot. Never reinterpret task text as live checkboxes.
export function reviewNote(md: string, date: string, tz: string, sections: [string, string[]][]) {
  const start = "<!-- ardelva-review " + date + " -->",
    end = "<!-- /ardelva-review -->";
  const render = (text: string) => text.replace(/[\r\n]+/g, " ").replace(/[\\`*_{}[\]()<>#!|~]/g, "\\$&");
  const block = [
    start,
    "## " + date + " · " + tz,
    ...sections.flatMap(([name, lines]) => [
      "",
      "### " + render(name) + (lines.length ? " · " + lines.length : ""),
      ...lines.map((line) => "• " + render(line) + "  "),
    ]),
    end,
  ].join("\n");
  const a = md.indexOf(start),
    b = md.indexOf(end);
  if (!md) return block + "\n";
  if (a < 0 || b < a || a !== md.lastIndexOf(start) || b !== md.lastIndexOf(end))
    throw new PlanError("回顾标记已变化，请检查笔记");
  return md.slice(0, a) + block + md.slice(b + end.length);
}
