// 日历页：服务器同步的各个日历合在一起看（周 / 日），点空白处新建，点事件查看、修改、回复邀请；账户和偏好在「设置 → 日历」（web/ui/CalendarSettings.tsx）。
// 笔记里有到期日、没完成的待办也显示在「全天」一栏（可以直接勾掉，点文字打开所在笔记）。
import { EventMeetingLinks } from "./notes/Meeting";
import { navigate } from "wouter/use-browser-location";
import { useTodoSync, useTodos, type TaskItem } from "../lib/todo";
import { setPendingLine } from "./notes/Templates";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, Plus, RefreshCw, Settings2, Trash2, MapPin, Users, Repeat, Bot, ExternalLink, Sparkles } from "lucide-react";
import {
  CalAPI, type CalCalendar, type CalEvent, type CalSetup, type EventDraft, type EventInput, type Scope,
  DAY, addDays, at, fmtDay, fmtHour, fmtMonth, fmtMonthShort, fmtTime, fromYmd, hm, layoutDay, startOfDay, startOfWeek, statusName, WEEKDAY, ymd,
} from "../lib/calendar";
import { t } from "../lib/i18n";
import { useStore } from "../lib/store";
import { Modal, TopBar, errorText, formatTime, useConfirm } from "./common";

const HOUR = 48;
const narrow = () => window.matchMedia("(max-width: 820px)").matches;
const colorOf = (c?: CalCalendar | null) => c?.color || "#1078C3";

/// top：放在「计划」里时由计划页给出顶栏（带 今天 / 日历 / 待办 切换）
export function CalendarPage({ menu, top }: { menu: ReactNode; top?: ReactNode }) {
  const version = useStore((s) => s.calendarVersion);
  const [view, setView] = useState<"week" | "day">(() => (narrow() ? "day" : "week"));
  // 从笔记里的日程块点进来：/plan/calendar?date=2026-12-10
  const [anchor, setAnchor] = useState(() => {
    const d = new URLSearchParams(location.search).get("date");
    return d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? fromYmd(d) : startOfDay(Date.now());
  });
  const [setup, setSetup] = useState<CalSetup | null>(null);
  const [events, setEvents] = useState<CalEvent[]>([]);
  const [syncedAt, setSyncedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [open, setOpen] = useState<CalEvent | { new: true; start: number; end: number; allDay?: boolean } | null>(null);
  const [syncing, setSyncing] = useState(false);

  const from = view === "week" ? startOfWeek(anchor) : anchor;
  const days = view === "week" ? 7 : 1;
  const to = addDays(from, days);

  const loadSetup = useCallback(() => { CalAPI.setup().then(setSetup).catch((e) => setError(errorText(e))); }, []);
  const loadEvents = useCallback(() => {
    CalAPI.events(from, to).then((r) => { setEvents(r.events); setSyncedAt(r.syncedAt); setSetup((s) => (s ? { ...s, calendars: r.calendars } : s)); setError(null); })
      .catch((e) => setError(errorText(e)));
  }, [from, to]);
  useEffect(loadSetup, [loadSetup, version]);
  useEffect(loadEvents, [loadEvents, version]);

  useEffect(() => {
    if (new URLSearchParams(location.search).has("date")) history.replaceState(null, "", location.pathname);
  }, []);

  const calendars = setup?.calendars ?? [];
  const calById = useMemo(() => new Map(calendars.map((c) => [c.id, c])), [calendars]);
  const accounts = setup?.accounts ?? [];
  const shown = events.filter((e) => calById.get(e.calendar)?.enabled !== false && e.status !== "CANCELLED");
  const { tasks, today: todayStr } = useTodoSync();
  const fromStr = ymd(from), toStr = ymd(to);
  const dues = useMemo(() => tasks.filter((t) => t.due && !t.done && !t.cancelled && t.due >= fromStr && t.due < toStr), [tasks, fromStr, toStr]);

  const sync = async () => {
    setSyncing(true);
    try { await CalAPI.sync(); loadSetup(); loadEvents(); } catch (e) { setError(errorText(e)); } finally { setSyncing(false); }
  };

  const title = view === "week"
    ? (() => { const last = addDays(to, -1); return new Date(from).getMonth() === new Date(last).getMonth() ? fmtMonth(from) : `${fmtMonthShort(from)} – ${fmtMonthShort(last)}`; })()
    : fmtDay(from);
  const step = (n: number) => setAnchor(addDays(anchor, n * days));
  const writable = calendars.filter((c) => c.writable && c.enabled);
  const accountErrors = accounts.filter((a) => a.error);

  return (
    <>
      {top ?? <TopBar menu={menu} title="" />}
      <div className="cal-page">
        <div className="cal-head">
          <h1 className="cal-title">{title}</h1>
          <div className="cal-nav">
            <button className="icon-btn" onClick={() => step(-1)} aria-label={t("上一段")}><ChevronLeft size={18} /></button>
            <button className="btn sm" onClick={() => setAnchor(startOfDay(Date.now()))}>{t("今天")}</button>
            <button className="icon-btn" onClick={() => step(1)} aria-label={t("下一段")}><ChevronRight size={18} /></button>
          </div>
          <div className="spacer" />
          <div className="segmented">
            <button className={view === "day" ? "on" : ""} onClick={() => setView("day")}>{t("日")}</button>
            <button className={view === "week" ? "on" : ""} onClick={() => setView("week")}>{t("周")}</button>
          </div>
          <button className="icon-btn" title={syncedAt ? t("上次同步 {time}", { time: formatTime(syncedAt) }) : t("同步")} onClick={sync} disabled={syncing || !accounts.length}>
            <RefreshCw size={16} className={syncing ? "spin" : ""} />
          </button>
          <button className="icon-btn" title={t("日历设置")} onClick={() => navigate("/settings#calendar")}><Settings2 size={17} /></button>
          {writable.length > 0 && (
            <button className="btn sm primary" onClick={() => { const s = Math.ceil(Date.now() / 1800_000) * 1800_000; setOpen({ new: true, start: view === "day" && anchor !== startOfDay(Date.now()) ? at(ymd(anchor), "09:00") : s, end: 0 }); }}>
              <Plus size={14} />{t("新建")}
            </button>
          )}
        </div>
        {error && <p className="error-text cal-msg">{error}</p>}
        {notice && <p className="cal-msg cal-notice" onClick={() => setNotice(null)}>{notice}</p>}
        {accountErrors.map((a) => <p key={a.id} className="error-text cal-msg">{t("「{name}」同步出错：{error}", { name: a.name, error: a.error ?? "" })}</p>)}
        {setup && !accounts.length && (
          <div className="cal-empty">
            <p>{t("还没有连接日历。连接 iCloud、飞书或 Google 日历后，可以在这里统一查看和修改，助理也能帮你查空档、安排日程。")}</p>
            <button className="btn primary" onClick={() => navigate("/settings#calendar")}>{t("到设置里连接")}</button>
          </div>
        )}
        {(!setup || accounts.length > 0 || dues.length > 0) && (
          <Grid from={from} days={days} events={shown} calById={calById} dues={dues} today={todayStr}
            onOpen={(e) => setOpen(e)}
            onCreate={(start, end, allDay) => writable.length && setOpen({ new: true, start, end, allDay })} />
        )}
      </div>
      {open && setup && (
        <EventDialog value={open} setup={setup} onClose={() => setOpen(null)}
          onDone={(msg) => { setOpen(null); if (msg) setNotice(msg); loadEvents(); loadSetup(); }} />
      )}
    </>
  );
}

// MARK: 周 / 日网格

/// 打开待办所在的笔记，光标放到那一行
function openTask(t: TaskItem) {
  setPendingLine(t.noteId, t.line);
  navigate(`/notes/${t.noteId}`);
}

function DueChip({ t: task, today }: { t: TaskItem; today: string }) {
  const toggle = useTodos((s) => s.toggle);
  const text = task.text.replace(/!?\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2").replace(/!?\[\[([^\]]+)\]\]/g, "$1") || t("（空）");
  return (
    <div className={`cal-chip cal-todo ${task.due! < today ? "late" : ""}`} title={`${t("待办：{text}", { text })}\n${task.path}`}>
      <input type="checkbox" className="cm-task" checked={task.done} aria-label={t("完成")} onChange={() => void toggle(task).catch(() => undefined)} />
      <button onClick={() => openTask(task)}>{text}</button>
    </div>
  );
}

function Grid({ from, days, events, calById, dues, today: todayStr, onOpen, onCreate }: {
  from: number; days: number; events: CalEvent[]; calById: Map<string, CalCalendar>; dues: TaskItem[]; today: string;
  onOpen: (e: CalEvent) => void; onCreate: (start: number, end: number, allDay?: boolean) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(t); }, []);
  const cols = Array.from({ length: days }, (_, i) => addDays(from, i));
  const allDay = events.filter((e) => e.allDay || e.end - e.start >= DAY);
  const timed = events.filter((e) => !(e.allDay || e.end - e.start >= DAY));
  // 换了日期范围时滚到 7:30，有更早的事件就滚到它前面一点
  const end = addDays(from, days);
  const earliest = Math.min(7.5, ...timed.filter((e) => e.start >= from && e.start < end).map((e) => { const d = new Date(e.start); return d.getHours() + d.getMinutes() / 60 - 0.5; }));
  const scrolledFor = useRef<string | null>(null);
  useLayoutEffect(() => {
    const el = scroller.current, key = `${from}/${days}`;
    if (!el || (scrolledFor.current === key && !events.length)) return;
    if (scrolledFor.current === `${key}+`) return;
    el.scrollTop = Math.max(0, earliest) * HOUR;
    // 事件到了之后再调整一次，之后不再动（免得打断用户滚动）
    scrolledFor.current = events.length ? `${key}+` : key;
  }, [from, days, earliest, events.length]);

  const today = startOfDay(now);

  const click = (day: number, ev: React.MouseEvent<HTMLDivElement>) => {
    if (ev.target !== ev.currentTarget) return;
    const y = ev.nativeEvent.offsetY;
    const mins = Math.floor((y / HOUR) * 2) * 30;
    // 用 Date 加分钟（跨夏令时的日子也对）
    const d = new Date(day); d.setMinutes(mins);
    onCreate(d.getTime(), d.getTime() + 3600_000);
  };

  return (
    <div className={`cal-grid ${days === 1 ? "day" : "week"}`}>
      <div className="cal-row cal-days">
        <div className="cal-gutter" />
        {cols.map((d) => {
          const dt = new Date(d);
          return (
            <div key={d} className={`cal-dayhead ${d === today ? "today" : ""}`}>
              <span className="wd">{WEEKDAY[dt.getDay()]}</span><span className="dn">{dt.getDate()}</span>
            </div>
          );
        })}
      </div>
      <div className="cal-row cal-allday">
        <div className="cal-gutter">{t("全天")}</div>
        {cols.map((d) => {
          const list = allDay.filter((e) => e.start < addDays(d, 1) && e.end > d);
          const day = ymd(d);
          return (
            <div key={d} className="cal-allday-cell" onDoubleClick={(ev) => ev.target === ev.currentTarget && onCreate(d, addDays(d, 1), true)}>
              {list.map((e) => (
                <button key={e.id} className={`cal-chip ${e.selfStatus === "DECLINED" ? "declined" : ""}`} style={{ "--c": colorOf(calById.get(e.calendar)) } as React.CSSProperties}
                  onClick={() => onOpen(e)} title={e.title}>{e.title || t("（无标题）")}</button>
              ))}
              {dues.filter((t) => t.due === day).map((t) => <DueChip key={`${t.noteId}:${t.line}`} t={t} today={todayStr} />)}
            </div>
          );
        })}
      </div>
      <div className="cal-scroll" ref={scroller}>
        <div className="cal-row cal-body" style={{ height: HOUR * 24 }}>
          <div className="cal-gutter cal-hours">
            {Array.from({ length: 24 }, (_, h) => <span key={h} style={{ top: h * HOUR }}>{h ? fmtHour(h) : ""}</span>)}
          </div>
          {cols.map((d) => {
            const next = addDays(d, 1);
            const list = timed.filter((e) => e.start < next && e.end > d);
            const laid = layoutDay(list.map((e) => ({ ...e, start: Math.max(e.start, d), end: Math.min(e.end, next) })));
            const y = (t: number) => ((t - d) / 3600_000) * HOUR;
            return (
              <div key={d} className={`cal-col ${d === today ? "today" : ""}`} onClick={(ev) => click(d, ev)}>
                {laid.map(({ item: e, col, cols: n }) => {
                  const top = y(e.start), h = Math.max(y(e.end) - top, 18);
                  const cal = calById.get(e.calendar);
                  const cls = ["cal-ev", e.selfStatus === "DECLINED" ? "declined" : "", e.selfStatus === "NEEDS-ACTION" ? "pending" : "", e.transparent ? "free" : "", h < 34 ? "short" : ""].join(" ");
                  return (
                    <button key={e.id} className={cls} onClick={() => onOpen(events.find((x) => x.id === e.id)!)}
                      style={{ top, height: h - 2, left: `calc(${(col / n) * 100}% + 1px)`, width: `calc(${100 / n}% - 3px)`, "--c": colorOf(cal) } as React.CSSProperties}>
                      <span className="t">{e.title || t("（无标题）")}</span>
                      <span className="m">{fmtTime(events.find((x) => x.id === e.id)!.start)}{e.location ? ` · ${e.location}` : ""}</span>
                    </button>
                  );
                })}
                {d === today && <div className="cal-now" style={{ top: y(now) }} />}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// MARK: 事件：查看、新建、修改

type Draft = { title: string; allDay: boolean; date: string; endDate: string; start: string; end: string; location: string; description: string; calendar: string };

function draftOf(v: CalEvent | { new: true; start: number; end: number; allDay?: boolean }, defCal: string): Draft {
  if ("new" in v) {
    const end = v.end > v.start ? v.end : v.start + 3600_000;
    return { title: "", allDay: !!v.allDay, date: ymd(v.start), endDate: ymd(v.allDay ? addDays(end, -1) : end), start: hm(v.start), end: hm(end), location: "", description: "", calendar: defCal };
  }
  const lastDay = v.allDay && v.endDate ? addDays(fromYmd(v.endDate), -1) : v.end;
  return {
    title: v.title, allDay: v.allDay, date: v.startDate ?? ymd(v.start), endDate: ymd(lastDay), start: hm(v.start), end: hm(v.end),
    location: v.location, description: v.description, calendar: v.calendar,
  };
}

function inputOf(d: Draft): EventInput | string {
  if (!d.title.trim()) return t("请填写标题");
  if (d.allDay) {
    if (d.endDate < d.date) return t("结束日期要不早于开始日期");
    return { title: d.title.trim(), allDay: true, startDate: d.date, endDate: ymd(addDays(fromYmd(d.endDate), 1)), location: d.location, description: d.description };
  }
  const start = at(d.date, d.start);
  let end = at(d.date, d.end);
  if (end <= start) end = addDays(end, 1);
  return { title: d.title.trim(), start, end, location: d.location, description: d.description };
}

/// 把助理的结果填进表单（参与人写进备注，这里没有邀请字段）
function applyDraft(d: Draft, x: EventDraft): Draft {
  const people = x.attendees.length ? t("参与人：{names}", { names: x.attendees.join("、") }) : "";
  const description = [x.description.trim(), people].filter(Boolean).join("\n");
  const base = { ...d, title: x.title || d.title, location: x.location || d.location, description: description || d.description };
  if (x.allDay && x.startDate && x.endDate) {
    return { ...base, allDay: true, date: x.startDate, endDate: ymd(addDays(fromYmd(x.endDate), -1)) };
  }
  if (x.start != null && x.end != null) return { ...base, allDay: false, date: ymd(x.start), endDate: ymd(x.end), start: hm(x.start), end: hm(x.end) };
  return base;
}

/// 新建时顶部的「让助理填写」：一句话描述 → 填好下面的表单
function AssistFill({ onFill }: { onFill: (x: EventDraft) => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ error: boolean; text: string } | null>(null);
  const go = async () => {
    if (!text.trim() || busy) return;
    setBusy(true); setMsg(null);
    try {
      const { draft } = await CalAPI.draft(text.trim());
      onFill(draft);
      setMsg({ error: false, text: draft.note || t("已按描述填好，检查后保存") });
    } catch (e) { setMsg({ error: true, text: errorText(e) }); } finally { setBusy(false); }
  };
  return (
    <div className="cal-assist">
      <div className="cal-assist-row">
        <input className="input" autoFocus value={text} disabled={busy} placeholder={t("让助理填写：例如「下周二下午三点和张三评审方案，一小时，3 楼会议室」")}
          onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && void go()} />
        <button className="btn" onClick={() => void go()} disabled={busy || !text.trim()}><Sparkles size={15} />{busy ? t("填写中…") : t("助理填写")}</button>
      </div>
      {msg && <p className={msg.error ? "error-text" : "cal-hint"}>{msg.text}</p>}
    </div>
  );
}

function EventDialog({ value, setup, onClose, onDone }: {
  value: CalEvent | { new: true; start: number; end: number; allDay?: boolean };
  setup: CalSetup; onClose: () => void; onDone: (msg?: string) => void;
}) {
  const isNew = "new" in value;
  const ev = isNew ? null : value;
  const writable = setup.calendars.filter((c) => c.writable && c.enabled);
  const defCal = setup.agentCalendar && writable.some((c) => c.id === setup.agentCalendar) ? setup.agentCalendar : writable[0]?.id ?? "";
  const [draft, setDraft] = useState(() => draftOf(value, defCal));
  const [editing, setEditing] = useState(isNew);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ask, setAsk] = useState<null | { kind: "save" | "delete"; input?: EventInput }>(null);
  const [notify, setNotify] = useState(true);
  const confirm = useConfirm();

  const cal = setup.calendars.find((c) => c.id === (ev?.calendar ?? draft.calendar));
  const account = setup.accounts.find((a) => a.id === cal?.account);
  const isInvite = !!ev && !ev.isOrganizer && ev.selfStatus !== null;
  const hasGuests = !!ev && ev.isOrganizer && ev.attendees.length > 1;
  const canEdit = !!cal?.writable && !isInvite;
  const timeChanged = !!ev && (() => { const o = draftOf(ev, ""); return o.allDay !== draft.allDay || o.date !== draft.date || o.endDate !== draft.endDate || (!draft.allDay && (o.start !== draft.start || o.end !== draft.end)); })();
  const set = (p: Partial<Draft>) => setDraft((d) => ({ ...d, ...p }));

  const run = async (f: () => Promise<unknown>, msg?: string) => {
    setBusy(true); setError(null);
    try { await f(); onDone(msg); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };

  const save = () => {
    const input = inputOf(draft);
    if (typeof input === "string") { setError(input); return; }
    if (isNew) { void run(() => CalAPI.create(draft.calendar, input)); return; }
    // 时间没变就只发其他字段（避免把这一次挪成例外）
    const send: EventInput = timeChanged ? input : { title: input.title, location: input.location, description: input.description };
    if (ev!.recurring || (hasGuests && account?.kind === "google")) { setAsk({ kind: "save", input: send }); return; }
    void run(() => CalAPI.update(ev!.id, send, "single", false));
  };

  const del = async () => {
    if (ev!.recurring || (hasGuests && account?.kind === "google")) { setAsk({ kind: "delete" }); return; }
    if (await confirm.ask(t("删除「{title}」？", { title: ev!.title || t("无标题") }), { body: t("会从「{calendar}」里删除。", { calendar: cal?.name ?? "" }), confirm: t("删除"), danger: true })) void run(() => CalAPI.remove(ev!.id, "single", false));
  };

  const when = ev && (ev.allDay
    ? t("{date}（全天）", { date: `${fmtDay(fromYmd(ev.startDate!))}${ev.endDate && ev.endDate !== ymd(addDays(fromYmd(ev.startDate!), 1)) ? ` – ${fmtDay(addDays(fromYmd(ev.endDate), -1))}` : ""}` })
    : `${fmtDay(ev.start)} ${fmtTime(ev.start)} – ${fmtTime(ev.end)}`);

  if (ask && ev) {
    const series = (s: Scope) => ask.kind === "save" ? CalAPI.update(ev.id, ask.input!, s, notify) : CalAPI.remove(ev.id, s, notify);
    return (
      <Modal title={ask.kind === "save" ? t("保存修改") : t("删除事件")} onClose={() => setAsk(null)} actions={<>
        <button className="btn ghost" onClick={() => setAsk(null)} disabled={busy}>{t("取消")}</button>
        {ev.recurring && !(ask.kind === "save" && timeChanged) && (
          <button className={`btn ${ask.kind === "delete" ? "danger" : ""}`} disabled={busy} onClick={() => run(() => series("series"))}>{ask.kind === "save" ? t("整个系列") : t("删除整个系列")}</button>
        )}
        <button className={`btn primary ${ask.kind === "delete" ? "danger" : ""}`} disabled={busy} onClick={() => run(() => series("single"))}>
          {ev.recurring ? (ask.kind === "save" ? t("只改这一次") : t("只删这一次")) : ask.kind === "save" ? t("保存") : t("删除")}
        </button>
      </>}>
        {ev.recurring && <p className="cal-hint">{ask.kind === "save" && timeChanged ? t("这是重复事件。改时间只能改这一次；要改整个系列的时间，请在原来的日历 App 里改。") : t("这是重复事件。要改哪些？")}</p>}
        {hasGuests && account?.kind === "google" && (
          <label className="cal-check"><input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} />{t("通知参与者（{n} 人）", { n: ev.attendees.length - 1 })}</label>
        )}
        {error && <p className="error-text">{error}</p>}
      </Modal>
    );
  }

  if (!editing && ev) {
    return (
      <Modal title={ev.title || t("（无标题）")} onClose={onClose} actions={<>
        {cal?.writable && <button className="btn ghost danger" disabled={busy} onClick={del}><Trash2 size={14} />{t("删除")}</button>}
        <span className="spacer" />
        {ev.url && /^https?:/.test(ev.url) && <a className="btn ghost" href={ev.url} target="_blank" rel="noreferrer"><ExternalLink size={14} />{t("原日历")}</a>}
        {canEdit && <button className="btn primary" onClick={() => setEditing(true)}>{t("编辑")}</button>}
      </>}>
        <div className="cal-detail">
          <div className="cal-when">{when}</div>
          <div className="cal-meta"><i style={{ background: colorOf(cal) }} />{cal?.name}{account ? ` · ${account.name}` : ""}</div>
          {ev.location && <div className="cal-meta"><MapPin size={14} />{ev.location}</div>}
          <EventMeetingLinks event={ev} calendar={cal} />
          {ev.recurring && <div className="cal-meta"><Repeat size={14} />{t("重复事件")}</div>}
          {ev.agent && <div className="cal-meta"><Bot size={14} />{t("助理建的")}</div>}
          {ev.attendees.length > 0 && (
            <div className="cal-meta top"><Users size={14} />
              <div>{ev.organizer && <div className="cal-person">{t("组织者：{name}", { name: ev.attendees.find((a) => a.email === ev.organizer)?.name ?? ev.organizer })}</div>}
                {ev.attendees.filter((a) => a.email !== ev.organizer).map((a) => <div key={a.email} className="cal-person">{a.name ?? a.email}<span>{statusName(a.status)}</span></div>)}
              </div>
            </div>
          )}
          {ev.description && <div className="cal-desc">{ev.description}</div>}
          {isInvite && cal?.writable && (
            <div className="cal-rsvp">
              <span>{t("回复：")}</span>
              {(["ACCEPTED", "TENTATIVE", "DECLINED"] as const).map((s) => (
                <button key={s} className={`btn sm ${ev.selfStatus === s ? "primary" : ""}`} disabled={busy} onClick={() => run(() => CalAPI.rsvp(ev.id, s), t("已回复：{status}", { status: statusName(s) }))}>{statusName(s)}</button>
              ))}
            </div>
          )}
          {isInvite && <p className="cal-hint">{t("这是别人发来的邀请，只能回复，不能改时间或内容。")}</p>}
          {!cal?.writable && <p className="cal-hint">{t("这个日历是只读的。")}</p>}
          {error && <p className="error-text">{error}</p>}
        </div>
        {confirm.node}
      </Modal>
    );
  }

  return (
    <Modal title={isNew ? t("新建事件") : t("编辑事件")} onClose={onClose} actions={<>
      <button className="btn ghost" onClick={isNew ? onClose : () => setEditing(false)} disabled={busy}>{t("取消")}</button>
      <button className="btn primary" onClick={save} disabled={busy}>{busy ? t("保存中…") : t("保存")}</button>
    </>}>
      {isNew && <AssistFill onFill={(x) => setDraft((d) => applyDraft(d, x))} />}
      <label className="field"><span>{t("标题")}</span><input className="input" autoFocus={!isNew} value={draft.title} onChange={(e) => set({ title: e.target.value })} onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && save()} /></label>
      <label className="cal-check"><input type="checkbox" checked={draft.allDay} onChange={(e) => set({ allDay: e.target.checked })} />{t("全天")}</label>
      {draft.allDay ? (
        <div className="cal-times">
          <label className="field"><span>{t("开始日期")}</span><input className="input" type="date" value={draft.date} onChange={(e) => set({ date: e.target.value, endDate: e.target.value > draft.endDate ? e.target.value : draft.endDate })} /></label>
          <label className="field"><span>{t("结束日期")}</span><input className="input" type="date" value={draft.endDate} min={draft.date} onChange={(e) => set({ endDate: e.target.value })} /></label>
        </div>
      ) : (
        <div className="cal-times">
          <label className="field"><span>{t("日期")}</span><input className="input" type="date" value={draft.date} onChange={(e) => set({ date: e.target.value })} /></label>
          <label className="field"><span>{t("开始")}</span><input className="input" type="time" step={300} value={draft.start} onChange={(e) => {
            // 挪开始时保持时长
            const old = at(draft.date, draft.start), oldEnd = at(draft.date, draft.end), dur = oldEnd > old ? oldEnd - old : 3600_000;
            const ns = at(draft.date, e.target.value || "00:00");
            set({ start: e.target.value, end: hm(ns + dur) });
          }} /></label>
          <label className="field"><span>{t("结束")}</span><input className="input" type="time" step={300} value={draft.end} onChange={(e) => set({ end: e.target.value })} /></label>
        </div>
      )}
      {ev?.recurring && timeChanged && <p className="cal-hint">{t("改时间只会改这一次。")}</p>}
      <label className="field"><span>{t("地点")}</span><input className="input" value={draft.location} onChange={(e) => set({ location: e.target.value })} /></label>
      <label className="field"><span>{t("备注")}</span><textarea className="textarea" rows={3} value={draft.description} onChange={(e) => set({ description: e.target.value })} /></label>
      {isNew && (
        <label className="field"><span>{t("日历")}</span>
          <select className="select" value={draft.calendar} onChange={(e) => set({ calendar: e.target.value })}>
            {writable.map((c) => <option key={c.id} value={c.id}>{t("{calendar}（{account}）", { calendar: c.name, account: setup.accounts.find((a) => a.id === c.account)?.name ?? "" })}</option>)}
          </select>
        </label>
      )}
      {error && <p className="error-text">{error}</p>}
    </Modal>
  );
}
