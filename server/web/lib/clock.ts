import { auth } from "./api";
import { locale } from "./i18n";
import { midnight, stamp, wallChoices, zone } from "../../src/calendar/personal";
import { addDaysStr } from "../../src/calendar/ics";
import { zonedTime } from "../../src/calendar/time";

export const deviceZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const storageKey = () => "ardelva.clock." + auth.userId;
export function setAccountZone(value?: string, secondary?: string) {
  if (value && auth.userId && !auth.changed())
    try {
      localStorage.setItem(storageKey() + ".account", zone(value));
      localStorage.setItem(storageKey() + ".secondary", secondary ? zone(secondary) : "");
    } catch {}
}
export function resetClock() {
  localStorage.removeItem(storageKey());
}
export function clock() {
  try {
    const [main, other] = JSON.parse(localStorage.getItem(storageKey()) || "null") ?? [
      localStorage.getItem(storageKey() + ".account"),
      localStorage.getItem(storageKey() + ".secondary"),
    ];
    return { main: main ? zone(main) : deviceZone(), other: other ? zone(other) : "", follow: !main };
  } catch {
    return { main: deviceZone(), other: "", follow: true };
  }
}
export function saveClock(main: string, other: string) {
  localStorage.setItem(storageKey(), JSON.stringify([main && zone(main), other && zone(other)]));
}
export const ymd = (ms: number) => stamp(ms, clock().main).slice(0, 10);
export const hm = (ms: number) => stamp(ms, clock().main).slice(11, 16);
export const fromYmd = (date: string) => midnight(date, clock().main);
export const startOfDay = (ms: number) => fromYmd(ymd(ms));
export const at = (date: string, time: string) => {
  const tz = clock().main;
  return (
    wallChoices(date, time, tz)[0] ??
    zonedTime(+date.slice(0, 4), +date.slice(5, 7), +date.slice(8), +time.slice(0, 2), +time.slice(3), tz)
  );
};
export const addDays = (ms: number, n: number) => at(addDaysStr(ymd(ms), n), hm(ms));
export const civil = (ms: number) => new Date(ymd(ms) + "T12:00Z");
export const startOfWeek = (ms: number) => addDays(startOfDay(ms), -((civil(ms).getUTCDay() + 6) % 7));
export const addMonths = (ms: number, n: number) => {
  const d = civil(ms);
  d.setUTCMonth(d.getUTCMonth() + n, 1);
  return fromYmd(d.toISOString().slice(0, 10));
};
export const fmtDay = (ms: number) =>
  new Date(ms).toLocaleDateString(locale, { month: "short", day: "numeric", weekday: "short", timeZone: clock().main });
export const fmtMonth = (ms: number) =>
  new Date(ms).toLocaleDateString(locale, { month: "long", year: "numeric", timeZone: clock().main });
export const fmtMonthShort = (ms: number) =>
  new Date(ms).toLocaleDateString(locale, { month: "short", timeZone: clock().main });
export const fmtTime = (ms: number) =>
  new Date(ms).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit", timeZone: clock().main });
export function intervalText(start: number, end: number, z: string) {
  const fmt = new Intl.DateTimeFormat(locale, {
    timeZone: z,
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "shortOffset",
  });
  return z + " · " + fmt.format(start) + " – " + fmt.format(end);
}
