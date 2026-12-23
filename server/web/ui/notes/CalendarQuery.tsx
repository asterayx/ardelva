// 笔记里的 ```calendar 查询块：显示一段时间的日程（来自服务器同步的日历，只读；点一条打开日历页的那一天）
import { useEffect, useMemo, useState } from "react";
import { navigate } from "wouter/use-browser-location";
import { CalendarDays } from "lucide-react";
import { filterCalEvents, parseCalQuery } from "../../../src/notes/calquery";
import { CalAPI, WEEKDAY, addDays, fromYmd, hm, statusName, ymd, type CalCalendar, type CalEvent } from "../../lib/calendar";
import { useStore } from "../../lib/store";
import { errorText } from "../common";
import { lang, locale, t as tr, tx } from "../../lib/i18n";

const dayLabel = (d: string) => {
  const t = new Date(fromYmd(d));
  return lang === "zh" ? `${t.getMonth() + 1}月${t.getDate()}日 ${WEEKDAY[t.getDay()]}` : t.toLocaleDateString(locale, { weekday: "short", month: "short", day: "numeric" });
};

export function CalendarQueryView({ query }: { query: string }) {
  const version = useStore((s) => s.calendarVersion);
  const today = ymd(Date.now());
  const isTemplate = /\{\{[^{}]+\}\}/.test(query);
  const q = useMemo(() => (isTemplate ? null : parseCalQuery(query, today)), [query, today, isTemplate]);
  const [data, setData] = useState<{ events: CalEvent[]; calendars: CalCalendar[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!q) return;
    let live = true;
    CalAPI.events(fromYmd(q.from), fromYmd(q.to))
      .then((r) => { if (live) { setData(r); setError(null); } })
      .catch((e) => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [q?.from, q?.to, version]);

  const cal = useMemo(() => new Map((data?.calendars ?? []).map((c) => [c.id, c])), [data]);
  const list = useMemo(() => {
    if (!data || !q) return [];
    const evs = data.events
      .filter((e) => e.status !== "CANCELLED" && cal.get(e.calendar)?.enabled !== false)
      .map((e) => ({ ...e, calendarName: cal.get(e.calendar)?.name ?? "" }));
    return filterCalEvents(evs.map((e) => ({ ...e, calendar: e.calendarName, calendarId: e.calendar })), q);
  }, [data, cal, q]);

  if (isTemplate || !q) {
    return (
      <div className="todo-query cal-query">
        <div className="todo-query-head"><CalendarDays size={13} />{tr("日程")}</div>
        <div className="muted">{tr("模板占位查询，按此模板新建页面后将自动填入实际日期并显示日程")}</div>
      </div>
    );
  }

  // 按天分组（跨天的事件在每一天都出现）
  const days: { date: string; items: typeof list }[] = [];
  for (let d = q.from; d < q.to; d = ymd(addDays(fromYmd(d), 1))) {
    const s = fromYmd(d), e = addDays(s, 1);
    const items = list.filter((x) => (x.allDay ? (x.startDate ?? "") <= d && d < (x.endDate ?? "") : x.start < e && x.end > s));
    if (items.length) days.push({ date: d, items });
  }
  const single = ymd(addDays(fromYmd(q.from), 1)) === q.to;
  const title = single ? dayLabel(q.from) : `${dayLabel(q.from)} – ${dayLabel(ymd(addDays(fromYmd(q.to), -1)))}`;
  const open = (d: string) => navigate(`/plan/calendar?date=${d}`);

  return (
    <div className="todo-query cal-query">
      <div className="todo-query-head">
        <CalendarDays size={13} />{tr("日程")}<small>{title}</small>
        <span className="spacer" />
        <a href={`/plan/calendar?date=${q.from}`} onClick={(e) => { e.preventDefault(); open(q.from); }}>{tr("打开日历")}</a>
      </div>
      {error ? <div className="todo-err">{error}</div>
        : !data ? <div className="muted">{tr("正在载入…")}</div>
        : data.calendars.length === 0 ? <div className="muted">{tx("还没有连接日历，{link}。", { link: <a href="/settings#calendar" onClick={(e) => { e.preventDefault(); navigate("/settings#calendar"); }}>{tr("到设置里连接")}</a> })}</div>
        : days.length === 0 ? <div className="muted">{tr("没有日程")}</div>
        : days.map((g) => (
          <div key={g.date}>
            {!single && <div className="cal-q-day">{dayLabel(g.date)}{g.date === today ? ` · ${tr("今天")}` : ""}</div>}
            {g.items.map((e) => {
              const c = cal.get(e.calendarId);
              const declined = e.selfStatus === "DECLINED";
              const s = fromYmd(g.date), end = addDays(s, 1);
              const when = e.allDay ? tr("全天") : `${e.start < s ? "…" : hm(e.start)}–${e.end > end ? "…" : hm(e.end)}`;
              return (
                <button key={`${g.date}:${e.id}`} className={`cal-q-row ${declined ? "declined" : ""}`} onClick={() => open(g.date)} title={e.calendar}>
                  <span className="when">{when}</span>
                  <i style={{ background: c?.color || "var(--accent)" }} />
                  <span className="what">{e.title || tr("（无标题）")}{e.location && <small> · {e.location}</small>}</span>
                  {e.selfStatus && <span className={`tag ${e.selfStatus === "NEEDS-ACTION" ? "warn" : ""}`}>{tr(statusName(e.selfStatus))}</span>}
                </button>
              );
            })}
          </div>
        ))}
      {q.errors.length > 0 && <div className="todo-err">{tr("看不懂的条件（已忽略）：{list}", { list: q.errors.join(tr("；")) })}</div>}
    </div>
  );
}
