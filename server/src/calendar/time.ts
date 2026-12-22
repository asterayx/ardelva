// MARK: 时区换算（不依赖第三方库，用 Intl 计算偏移）

interface LocalParts { y: number; m: number; d: number; h: number; min: number }

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    fmtCache.set(tz, f);
  }
  return f;
}

export function localParts(ms: number, tz: string): LocalParts {
  const p: Record<string, number> = {};
  for (const x of formatter(tz).formatToParts(new Date(ms))) if (x.type !== "literal") p[x.type] = Number(x.value);
  return { y: p.year, m: p.month, d: p.day, h: p.hour % 24, min: p.minute };
}

/// 某个时区里的本地时间 → UTC 毫秒（夏令时跳过的时间会顺延）
export function zonedTime(y: number, m: number, d: number, h: number, min: number, tz: string): number {
  const guess = Date.UTC(y, m - 1, d, h, min);
  const offset = (ms: number) => {
    const p = localParts(ms, tz);
    return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min) - Math.floor(ms / 60_000) * 60_000;
  };
  // 用前后一天的偏移各算一次：本地时间对得上的就是答案（秋天回拨时两个都对得上，取前一个）；
  // 都对不上说明落在春天跳过的那一段，用跳之前的偏移算，结果就是顺延后的时间（2:30 → 3:30）
  const before = guess - offset(guess - 86400_000);
  const after = guess - offset(guess + 86400_000);
  const ok = (t: number) => { const p = localParts(t, tz); return p.y === y && p.m === m && p.d === d && p.h === h && p.min === min; };
  if (ok(before) && ok(after)) return Math.min(before, after);
  if (ok(before)) return before;
  if (ok(after)) return after;
  return before;
}

/** 账号时区的最近 n 个自然日，包含今天。跨月先在 UTC 日历上归一化。 */
export function statsPeriod(n: number, tz: string, now = Date.now()) {
  const today = localParts(now, tz);
  const dates = Array.from({ length: n }, (_, i) =>
    new Date(Date.UTC(today.y, today.m - 1, today.d - n + 1 + i)).toISOString().slice(0, 10));
  const [y, m, d] = dates[0].split("-").map(Number);
  return { dates, since: zonedTime(y, m, d, 0, 0, tz) };
}
