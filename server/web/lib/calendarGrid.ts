import { addDaysStr } from "../../src/calendar/ics";
import { midnight, stamp, wallChoices } from "../../src/calendar/personal";

// A week has a shared wall-clock axis. A single day can show both occurrences
// of a repeated hour separately and therefore uses elapsed time.
export function gridDay(start: number, zone: string, week: boolean) {
  const date = stamp(start, zone).slice(0, 10);
  const end = midnight(addDaysStr(date, 1), zone);
  const civil = week && end - start !== 86400000;
  const minutes = week ? 1440 : (end - start) / 60000;
  function choices(minute: number) {
    if (minute >= minutes) return [end];
    if (minute < 0) return [start];
    if (!civil) return [start + minute * 60000];
    return wallChoices(date, new Date(minute * 60000).toISOString().slice(11, 16), zone);
  }
  function position(ms: number) {
    if (ms >= end) return minutes;
    if (ms <= start) return 0;
    if (!civil) return (ms - start) / 60000;
    const time = stamp(ms, zone);
    return Number(time.slice(11,13)) * 60 + Number(time.slice(14,16)) + Number(time.slice(17,19)) / 60;
  }
  const exceptions: { start: number; length: number; repeated: boolean }[] = [];
  if (civil) {
    for (let i = 0; i < minutes; i += 15) {
      const count = choices(i).length;
      if (count === 1) continue;
      const last = exceptions.at(-1);
      if (last && last.start + last.length === i && last.repeated === (count > 1)) last.length += 15;
      else exceptions.push({ start: i, length: 15, repeated: count > 1 });
    }
  }
  // 回拨周共用墙钟刻度。用实际经过的分钟数给跨回拨事件留出空间，分列也用相同范围。
  function project(from: number, to: number) {
    const top = position(from), bottom = position(to);
    const elapsed = (Math.min(to, end) - Math.max(from, start)) / 60000;
    return { top, bottom: Math.min(minutes, Math.max(bottom, top + elapsed)) };
  }
  return { start, end, minutes, choices, position, exceptions, project };
}
