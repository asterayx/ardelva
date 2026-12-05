// 笔记里的 ```calendar 查询块：显示一段时间的日程（只读，数据实时来自日历）。
// 网页查服务器同步的日历，iPhone 查手机上的日历（EventKit）。iOS 的 NoteCalendarQuery.swift 是同一套规则，
// 用例在 test/fixtures/note-calquery.json。
//
// 每行一个条件（中英文都认），没写时间就是今天：
//   today / 今天、tomorrow / 明天、yesterday / 昨天、后天
//   this week / 本周、next week / 下周、last week / 上周（周一开始）
//   this month / 本月、next month / 下月
//   next 3 days / 未来 3 天（从今天起）
//   2026-12-10、2026-12-10 to 2026-12-14（也可以用 ~ 至 到，含最后一天）
//   calendar includes 工作 / 日历包含 工作（日历名字包含，多行是「或」）
//   title includes 评审 / 标题包含 评审（标题或地点包含，多行是「或」）
//   hide all-day / 不显示全天、hide declined / 不显示已拒绝、limit 10

export interface CalQuery {
  /// 开始日期（含）
  from: string;
  /// 结束日期（不含）
  to: string;
  calendars: string[];
  titles: string[];
  hideAllDay: boolean;
  hideDeclined: boolean;
  limit: number | null;
  errors: string[];
}

export const CAL_QUERY_MAX_DAYS = 62;

const DATE = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;

const toDays = (s: string) => { const m = DATE.exec(s)!; return Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400_000; };
const fromDays = (n: number) => new Date(n * 86400_000).toISOString().slice(0, 10);
export const calAddDays = (s: string, n: number) => fromDays(toDays(s) + n);
const normDate = (s: string): string | null => {
  const m = DATE.exec(s.trim());
  if (!m) return null;
  const d = fromDays(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400_000);
  return d === `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` ? d : null;
};
/// 1 = 周一 … 7 = 周日
const weekday = (s: string) => { const w = new Date(toDays(s) * 86400_000).getUTCDay(); return w === 0 ? 7 : w; };
const monthStart = (s: string, add: number) => {
  const [y, m] = s.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1 + add, 1));
  return t.toISOString().slice(0, 10);
};

/// 一个时间词 → [开始, 结束)；不认识返回 null
function range(word: string, today: string): [string, string] | null {
  const w = word.trim().toLowerCase().replace(/\s+/g, " ");
  const single: Record<string, number> = { today: 0, "今天": 0, tomorrow: 1, "明天": 1, yesterday: -1, "昨天": -1, "后天": 2 };
  if (w in single) { const d = calAddDays(today, single[w]); return [d, calAddDays(d, 1)]; }
  const mon = calAddDays(today, 1 - weekday(today));
  const weeks: Record<string, number> = { "this week": 0, "本周": 0, "这周": 0, "next week": 1, "下周": 1, "last week": -1, "上周": -1 };
  if (w in weeks) { const s = calAddDays(mon, 7 * weeks[w]); return [s, calAddDays(s, 7)]; }
  const months: Record<string, number> = { "this month": 0, "本月": 0, "这个月": 0, "next month": 1, "下月": 1, "下个月": 1 };
  if (w in months) return [monthStart(today, months[w]), monthStart(today, months[w] + 1)];
  let m = /^(?:next (\d{1,2}) days?|未来 ?(\d{1,2}) ?天)$/.exec(w);
  if (m) { const n = Number(m[1] ?? m[2]); return n > 0 ? [today, calAddDays(today, n)] : null; }
  m = /^(?:on )?(\d{4}-\d{1,2}-\d{1,2})$/.exec(w);
  if (m) { const d = normDate(m[1]); return d ? [d, calAddDays(d, 1)] : null; }
  m = /^(?:from )?(\d{4}-\d{1,2}-\d{1,2}) ?(?:to|~|～|至|到|-|–) ?(\d{4}-\d{1,2}-\d{1,2})$/.exec(w);
  if (m) {
    const a = normDate(m[1]), b = normDate(m[2]);
    return a && b && b >= a ? [a, calAddDays(b, 1)] : null;
  }
  return null;
}

export function parseCalQuery(src: string, today: string): CalQuery {
  const q: CalQuery = { from: today, to: calAddDays(today, 1), calendars: [], titles: [], hideAllDay: false, hideDeclined: false, limit: null, errors: [] };
  let ranged = false;
  for (const raw of src.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;
    const r = range(line, today);
    if (r) {
      if (ranged) q.errors.push(`时间只能写一个：${line}`);
      else { [q.from, q.to] = r; ranged = true; }
      continue;
    }
    let m = /^(?:calendar (?:includes|is)|日历 ?(?:包含|是)) ?[:：]? ?(.+)$/i.exec(line);
    if (m) { q.calendars.push(m[1].trim()); continue; }
    m = /^(?:title includes|标题 ?包含) ?[:：]? ?(.+)$/i.exec(line);
    if (m) { q.titles.push(m[1].trim()); continue; }
    if (/^(hide all-?day|no all-?day|不显示全天(事件)?)$/i.test(line)) { q.hideAllDay = true; continue; }
    if (/^(hide declined|不显示已?拒绝(的)?)$/i.test(line)) { q.hideDeclined = true; continue; }
    m = /^(?:limit|最多) ?(\d{1,3}) ?(?:条|个)?$/i.exec(line);
    if (m) { q.limit = Math.max(1, Number(m[1])); continue; }
    q.errors.push(line);
  }
  if (toDays(q.to) - toDays(q.from) > CAL_QUERY_MAX_DAYS) {
    q.to = calAddDays(q.from, CAL_QUERY_MAX_DAYS);
    q.errors.push(`一次最多显示 ${CAL_QUERY_MAX_DAYS} 天`);
  }
  return q;
}

export interface CalQueryEvent {
  title: string;
  location: string;
  /// 日历名字
  calendar: string;
  allDay: boolean;
  /// 自己对邀请的回复（DECLINED 等），不是邀请为 null
  selfStatus: string | null;
}

/// 按条件筛选（时间范围由调用方按 from / to 去取）
export function filterCalEvents<T extends CalQueryEvent>(events: T[], q: CalQuery): T[] {
  const has = (hay: string, needles: string[]) => needles.some((n) => hay.toLowerCase().includes(n.toLowerCase()));
  const out = events.filter((e) =>
    (!q.calendars.length || has(e.calendar, q.calendars))
    && (!q.titles.length || has(`${e.title}\n${e.location}`, q.titles))
    && !(q.hideAllDay && e.allDay)
    && !(q.hideDeclined && e.selfStatus === "DECLINED"));
  return q.limit ? out.slice(0, q.limit) : out;
}
