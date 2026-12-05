// 日历页：服务器同步的各个日历合在一起看（周 / 日），点空白处新建，点事件查看、修改、回复邀请；右上角齿轮进设置。
// 笔记里有到期日、没完成的待办也显示在「全天」一栏（可以直接勾掉，点文字打开所在笔记）。
import { EventMeetingLinks } from "./notes/Meeting";
import { navigate } from "wouter/use-browser-location";
import { useTodoSync, useTodos, type TaskItem } from "../lib/todo";
import { setPendingLine } from "./notes/Templates";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, Plus, RefreshCw, Settings2, Trash2, MapPin, Users, Repeat, Bot, ExternalLink } from "lucide-react";
import {
  CalAPI, type CalAccount, type CalCalendar, type CalEvent, type CalPrefs, type CalSetup, type EventInput, type Scope,
  DAY, addDays, at, fromYmd, hm, layoutDay, startOfDay, startOfWeek, statusName, WEEKDAY, ymd,
} from "../lib/calendar";
import { useStore } from "../lib/store";
import { Modal, TopBar, Toggle, errorText, formatTime, useConfirm } from "./common";

const HOUR = 48;
const narrow = () => window.matchMedia("(max-width: 820px)").matches;
const colorOf = (c?: CalCalendar | null) => c?.color || "#1078C3";

export function CalendarPage({ menu }: { menu: ReactNode }) {
  const version = useStore((s) => s.calendarVersion);
  const [view, setView] = useState<"week" | "day">(() => (narrow() ? "day" : "week"));
  // 从笔记里的日程块点进来：/calendar?date=2026-12-10
  const [anchor, setAnchor] = useState(() => {
    const d = new URLSearchParams(location.search).get("date");
    return d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? fromYmd(d) : startOfDay(Date.now());
  });
  const [setup, setSetup] = useState<CalSetup | null>(null);
  const [events, setEvents] = useState<CalEvent[]>([]);
  const [syncedAt, setSyncedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [settings, setSettings] = useState(false);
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

  // Google 授权回来：/calendar?google=ok 或错误信息
  useEffect(() => {
    const q = new URLSearchParams(location.search);
    const g = q.get("google");
    if (q.has("date")) history.replaceState(null, "", location.pathname);
    if (g === null) return;
    if (g === "ok") setNotice("已连接 Google 日历"); else setError(`连接 Google 失败：${g}`);
    history.replaceState(null, "", location.pathname);
    setSettings(true);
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
    ? (() => { const a = new Date(from), b = new Date(addDays(to, -1)); return a.getMonth() === b.getMonth() ? `${a.getFullYear()} 年 ${a.getMonth() + 1} 月` : `${a.getMonth() + 1} 月 – ${b.getMonth() + 1} 月`; })()
    : (() => { const a = new Date(from); return `${a.getMonth() + 1} 月 ${a.getDate()} 日 ${WEEKDAY[a.getDay()]}`; })();
  const step = (n: number) => setAnchor(addDays(anchor, n * days));
  const writable = calendars.filter((c) => c.writable && c.enabled);
  const accountErrors = accounts.filter((a) => a.error);

  return (
    <>
      <TopBar menu={menu} title="" />
      <div className="cal-page">
        <div className="cal-head">
          <h1 className="cal-title">{title}</h1>
          <div className="cal-nav">
            <button className="icon-btn" onClick={() => step(-1)} aria-label="上一段"><ChevronLeft size={18} /></button>
            <button className="btn sm" onClick={() => setAnchor(startOfDay(Date.now()))}>今天</button>
            <button className="icon-btn" onClick={() => step(1)} aria-label="下一段"><ChevronRight size={18} /></button>
          </div>
          <div className="spacer" />
          <div className="segmented">
            <button className={view === "day" ? "on" : ""} onClick={() => setView("day")}>日</button>
            <button className={view === "week" ? "on" : ""} onClick={() => setView("week")}>周</button>
          </div>
          <button className="icon-btn" title={syncedAt ? `上次同步 ${formatTime(syncedAt)}` : "同步"} onClick={sync} disabled={syncing || !accounts.length}>
            <RefreshCw size={16} className={syncing ? "spin" : ""} />
          </button>
          <button className="icon-btn" title="日历设置" onClick={() => setSettings(true)}><Settings2 size={17} /></button>
          {writable.length > 0 && (
            <button className="btn sm primary" onClick={() => { const s = Math.ceil(Date.now() / 1800_000) * 1800_000; setOpen({ new: true, start: view === "day" && anchor !== startOfDay(Date.now()) ? at(ymd(anchor), "09:00") : s, end: 0 }); }}>
              <Plus size={14} />新建
            </button>
          )}
        </div>
        {error && <p className="error-text cal-msg">{error}</p>}
        {notice && <p className="cal-msg cal-notice" onClick={() => setNotice(null)}>{notice}</p>}
        {accountErrors.map((a) => <p key={a.id} className="error-text cal-msg">「{a.name}」同步出错：{a.error}</p>)}
        {setup && !accounts.length && (
          <div className="cal-empty">
            <p>还没有连接日历。连接 iCloud、飞书或 Google 日历后，可以在这里统一查看和修改，助理也能帮你查空档、安排日程。</p>
            <button className="btn primary" onClick={() => setSettings(true)}>连接日历</button>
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
      {settings && <CalendarSettings onClose={() => { setSettings(false); loadSetup(); loadEvents(); }} />}
    </>
  );
}

// MARK: 周 / 日网格

/// 打开待办所在的笔记，光标放到那一行
function openTask(t: TaskItem) {
  setPendingLine(t.noteId, t.line);
  navigate(`/notes/${t.noteId}`);
}

function DueChip({ t, today }: { t: TaskItem; today: string }) {
  const toggle = useTodos((s) => s.toggle);
  const text = t.text.replace(/!?\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2").replace(/!?\[\[([^\]]+)\]\]/g, "$1") || "（空）";
  return (
    <div className={`cal-chip cal-todo ${t.due! < today ? "late" : ""}`} title={`待办：${text}\n${t.path}`}>
      <input type="checkbox" className="cm-task" checked={t.done} aria-label="完成" onChange={() => void toggle(t).catch(() => undefined)} />
      <button onClick={() => openTask(t)}>{text}</button>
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
        <div className="cal-gutter">全天</div>
        {cols.map((d) => {
          const list = allDay.filter((e) => e.start < addDays(d, 1) && e.end > d);
          const day = ymd(d);
          return (
            <div key={d} className="cal-allday-cell" onDoubleClick={(ev) => ev.target === ev.currentTarget && onCreate(d, addDays(d, 1), true)}>
              {list.map((e) => (
                <button key={e.id} className={`cal-chip ${e.selfStatus === "DECLINED" ? "declined" : ""}`} style={{ "--c": colorOf(calById.get(e.calendar)) } as React.CSSProperties}
                  onClick={() => onOpen(e)} title={e.title}>{e.title || "（无标题）"}</button>
              ))}
              {dues.filter((t) => t.due === day).map((t) => <DueChip key={`${t.noteId}:${t.line}`} t={t} today={todayStr} />)}
            </div>
          );
        })}
      </div>
      <div className="cal-scroll" ref={scroller}>
        <div className="cal-row cal-body" style={{ height: HOUR * 24 }}>
          <div className="cal-gutter cal-hours">
            {Array.from({ length: 24 }, (_, h) => <span key={h} style={{ top: h * HOUR }}>{h ? `${h}:00` : ""}</span>)}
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
                      <span className="t">{e.title || "（无标题）"}</span>
                      <span className="m">{hm(events.find((x) => x.id === e.id)!.start)}{e.location ? ` · ${e.location}` : ""}</span>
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
  if (!d.title.trim()) return "请填写标题";
  if (d.allDay) {
    if (d.endDate < d.date) return "结束日期要不早于开始日期";
    return { title: d.title.trim(), allDay: true, startDate: d.date, endDate: ymd(addDays(fromYmd(d.endDate), 1)), location: d.location, description: d.description };
  }
  const start = at(d.date, d.start);
  let end = at(d.date, d.end);
  if (end <= start) end = addDays(end, 1);
  return { title: d.title.trim(), start, end, location: d.location, description: d.description };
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
    if (await confirm.ask(`删除「${ev!.title || "无标题"}」？`, { body: `会从「${cal?.name ?? ""}」里删除。`, confirm: "删除", danger: true })) void run(() => CalAPI.remove(ev!.id, "single", false));
  };

  const when = ev && (ev.allDay
    ? `${ev.startDate}${ev.endDate && ev.endDate !== ymd(addDays(fromYmd(ev.startDate!), 1)) ? ` – ${ymd(addDays(fromYmd(ev.endDate), -1))}` : ""}（全天）`
    : `${new Date(ev.start).getMonth() + 1} 月 ${new Date(ev.start).getDate()} 日 ${WEEKDAY[new Date(ev.start).getDay()]} ${hm(ev.start)} – ${hm(ev.end)}`);

  if (ask && ev) {
    const series = (s: Scope) => ask.kind === "save" ? CalAPI.update(ev.id, ask.input!, s, notify) : CalAPI.remove(ev.id, s, notify);
    return (
      <Modal title={ask.kind === "save" ? "保存修改" : "删除事件"} onClose={() => setAsk(null)} actions={<>
        <button className="btn ghost" onClick={() => setAsk(null)} disabled={busy}>取消</button>
        {ev.recurring && !(ask.kind === "save" && timeChanged) && (
          <button className={`btn ${ask.kind === "delete" ? "danger" : ""}`} disabled={busy} onClick={() => run(() => series("series"))}>{ask.kind === "save" ? "整个系列" : "删除整个系列"}</button>
        )}
        <button className={`btn primary ${ask.kind === "delete" ? "danger" : ""}`} disabled={busy} onClick={() => run(() => series("single"))}>
          {ev.recurring ? (ask.kind === "save" ? "只改这一次" : "只删这一次") : ask.kind === "save" ? "保存" : "删除"}
        </button>
      </>}>
        {ev.recurring && <p className="cal-hint">这是重复事件。{ask.kind === "save" && timeChanged ? "改时间只能改这一次；要改整个系列的时间，请在原来的日历 App 里改。" : "要改哪些？"}</p>}
        {hasGuests && account?.kind === "google" && (
          <label className="cal-check"><input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} />通知参与者（{ev.attendees.length - 1} 人）</label>
        )}
        {error && <p className="error-text">{error}</p>}
      </Modal>
    );
  }

  if (!editing && ev) {
    return (
      <Modal title={ev.title || "（无标题）"} onClose={onClose} actions={<>
        {cal?.writable && <button className="btn ghost danger" disabled={busy} onClick={del}><Trash2 size={14} />删除</button>}
        <span className="spacer" />
        {ev.url && /^https?:/.test(ev.url) && <a className="btn ghost" href={ev.url} target="_blank" rel="noreferrer"><ExternalLink size={14} />原日历</a>}
        {canEdit && <button className="btn primary" onClick={() => setEditing(true)}>编辑</button>}
      </>}>
        <div className="cal-detail">
          <div className="cal-when">{when}</div>
          <div className="cal-meta"><i style={{ background: colorOf(cal) }} />{cal?.name}{account ? ` · ${account.name}` : ""}</div>
          {ev.location && <div className="cal-meta"><MapPin size={14} />{ev.location}</div>}
          <EventMeetingLinks event={ev} calendar={cal} />
          {ev.recurring && <div className="cal-meta"><Repeat size={14} />重复事件</div>}
          {ev.agent && <div className="cal-meta"><Bot size={14} />助理建的</div>}
          {ev.attendees.length > 0 && (
            <div className="cal-meta top"><Users size={14} />
              <div>{ev.organizer && <div className="cal-person">组织者：{ev.attendees.find((a) => a.email === ev.organizer)?.name ?? ev.organizer}</div>}
                {ev.attendees.filter((a) => a.email !== ev.organizer).map((a) => <div key={a.email} className="cal-person">{a.name ?? a.email}<span>{statusName(a.status)}</span></div>)}
              </div>
            </div>
          )}
          {ev.description && <div className="cal-desc">{ev.description}</div>}
          {isInvite && cal?.writable && (
            <div className="cal-rsvp">
              <span>回复：</span>
              {(["ACCEPTED", "TENTATIVE", "DECLINED"] as const).map((s) => (
                <button key={s} className={`btn sm ${ev.selfStatus === s ? "primary" : ""}`} disabled={busy} onClick={() => run(() => CalAPI.rsvp(ev.id, s), `已回复：${statusName(s)}`)}>{statusName(s)}</button>
              ))}
            </div>
          )}
          {isInvite && <p className="cal-hint">这是别人发来的邀请，只能回复，不能改时间或内容。</p>}
          {!cal?.writable && <p className="cal-hint">这个日历是只读的。</p>}
          {error && <p className="error-text">{error}</p>}
        </div>
        {confirm.node}
      </Modal>
    );
  }

  return (
    <Modal title={isNew ? "新建事件" : "编辑事件"} onClose={onClose} actions={<>
      <button className="btn ghost" onClick={isNew ? onClose : () => setEditing(false)} disabled={busy}>取消</button>
      <button className="btn primary" onClick={save} disabled={busy}>{busy ? "保存中…" : "保存"}</button>
    </>}>
      <label className="field"><span>标题</span><input className="input" autoFocus value={draft.title} onChange={(e) => set({ title: e.target.value })} onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && save()} /></label>
      <label className="cal-check"><input type="checkbox" checked={draft.allDay} onChange={(e) => set({ allDay: e.target.checked })} />全天</label>
      {draft.allDay ? (
        <div className="cal-times">
          <label className="field"><span>开始日期</span><input className="input" type="date" value={draft.date} onChange={(e) => set({ date: e.target.value, endDate: e.target.value > draft.endDate ? e.target.value : draft.endDate })} /></label>
          <label className="field"><span>结束日期</span><input className="input" type="date" value={draft.endDate} min={draft.date} onChange={(e) => set({ endDate: e.target.value })} /></label>
        </div>
      ) : (
        <div className="cal-times">
          <label className="field"><span>日期</span><input className="input" type="date" value={draft.date} onChange={(e) => set({ date: e.target.value })} /></label>
          <label className="field"><span>开始</span><input className="input" type="time" step={300} value={draft.start} onChange={(e) => {
            // 挪开始时保持时长
            const old = at(draft.date, draft.start), oldEnd = at(draft.date, draft.end), dur = oldEnd > old ? oldEnd - old : 3600_000;
            const ns = at(draft.date, e.target.value || "00:00");
            set({ start: e.target.value, end: hm(ns + dur) });
          }} /></label>
          <label className="field"><span>结束</span><input className="input" type="time" step={300} value={draft.end} onChange={(e) => set({ end: e.target.value })} /></label>
        </div>
      )}
      {ev?.recurring && timeChanged && <p className="cal-hint">改时间只会改这一次。</p>}
      <label className="field"><span>地点</span><input className="input" value={draft.location} onChange={(e) => set({ location: e.target.value })} /></label>
      <label className="field"><span>备注</span><textarea className="textarea" rows={3} value={draft.description} onChange={(e) => set({ description: e.target.value })} /></label>
      {isNew && (
        <label className="field"><span>日历</span>
          <select className="select" value={draft.calendar} onChange={(e) => set({ calendar: e.target.value })}>
            {writable.map((c) => <option key={c.id} value={c.id}>{c.name}（{setup.accounts.find((a) => a.id === c.account)?.name}）</option>)}
          </select>
        </label>
      )}
      {error && <p className="error-text">{error}</p>}
    </Modal>
  );
}

// MARK: 设置

const PRESETS: Record<string, { label: string; hint: ReactNode; url?: string; user: string; pass: string }> = {
  icloud: {
    label: "iCloud",
    hint: <>用 Apple ID 和 <a href="https://account.apple.com/account/manage" target="_blank" rel="noreferrer">App 专用密码</a>（在 Apple 账户的「登录与安全 → App 专用密码」里生成，不是 Apple ID 密码）。</>,
    user: "Apple ID（邮箱）", pass: "App 专用密码",
  },
  feishu: {
    label: "飞书",
    hint: <>在飞书「设置 → 日历 → CalDAV 同步」里生成，把那里给出的服务器地址、用户名和密码填到这里。</>,
    url: "https://caldav.feishu.cn", user: "用户名", pass: "密码",
  },
  other: { label: "其他 CalDAV", hint: <>填 CalDAV 服务器地址（例如 https://dav.example.com/），能自动找到日历。</>, url: "", user: "用户名", pass: "密码" },
};

function CalendarSettings({ onClose }: { onClose: () => void }) {
  const [s, setS] = useState<CalSetup | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const confirm = useConfirm();
  const load = useCallback(() => { CalAPI.setup().then(setS).catch((e) => setError(errorText(e))); }, []);
  useEffect(load, [load]);
  const act = async (f: () => Promise<unknown>) => { setError(null); try { await f(); load(); } catch (e) { setError(errorText(e)); } };
  const setPrefs = (p: Partial<CalPrefs>) => { if (s) setS({ ...s, prefs: { ...s.prefs, ...p } }); void act(() => CalAPI.setPrefs(p)); };

  const google = async () => {
    try { const { url } = await CalAPI.googleStart(); location.href = url; } catch (e) { setError(errorText(e)); }
  };

  return (
    <Modal title="日历设置" onClose={onClose} actions={<button className="btn primary" onClick={onClose}>完成</button>}>
      {error && <p className="error-text">{error}</p>}
      {!s ? <p className="cal-hint">正在加载…</p> : adding ? (
        <AddAccount preset={adding} onCancel={() => setAdding(null)} onAdded={() => { setAdding(null); load(); }} />
      ) : (
        <div className="cal-settings">
          <h4>账户</h4>
          {s.accounts.length === 0 && <p className="cal-hint">还没有连接日历。</p>}
          {s.accounts.map((a) => (
            <AccountRow key={a.id} a={a} calendars={s.calendars.filter((c) => c.account === a.id)}
              onRemove={async () => { if (await confirm.ask(`断开「${a.name}」？`, { body: "只是不再同步到这里，原日历里的事件不受影响。", confirm: "断开", danger: true })) void act(() => CalAPI.removeAccount(a.id)); }}
              onCalendar={(id, p) => act(() => CalAPI.setCalendar(id, p))} />
          ))}
          <div className="cal-add">
            <button className="btn sm" onClick={() => setAdding("icloud")}>+ iCloud</button>
            <button className="btn sm" onClick={() => setAdding("feishu")}>+ 飞书</button>
            <button className="btn sm" onClick={google} disabled={!s.google} title={s.google ? "" : "服务器还没有配置 Google 应用（GOOGLE_CLIENT_ID、GOOGLE_CLIENT_SECRET）"}>+ Google</button>
            <button className="btn sm" onClick={() => setAdding("other")}>+ 其他 CalDAV</button>
          </div>

          {s.accounts.length > 0 && <>
            <h4>助理</h4>
            <div className="cal-pref-row">
              <span>允许助理写日历<small>每次新建、修改、删除都要你确认；只能改它自己建的事件</small></span>
              <Toggle checked={s.prefs.agentWrite} onChange={(v) => setPrefs({ agentWrite: v })} />
            </div>
            <div className="cal-pref-row">
              <span>助理写入的日历</span>
              <select className="select" value={s.prefs.agentCalendar ?? ""} onChange={(e) => setPrefs({ agentCalendar: e.target.value || null })}>
                <option value="">默认（{s.calendars.find((c) => c.id === s.agentCalendar)?.name ?? "主日历"}）</option>
                {s.calendars.filter((c) => c.writable).map((c) => <option key={c.id} value={c.id}>{c.name}（{s.accounts.find((a) => a.id === c.account)?.name}）</option>)}
              </select>
            </div>

            <h4>工作时间</h4>
            <p className="cal-hint">助理找空档时只在工作时间里找，避开午休，会议前后留出间隔。</p>
            <div className="cal-pref-row">
              <span>工作日</span>
              <div className="cal-days-pick">
                {[1, 2, 3, 4, 5, 6, 7].map((d) => (
                  <button key={d} className={s.prefs.workDays.includes(d) ? "on" : ""}
                    onClick={() => setPrefs({ workDays: s.prefs.workDays.includes(d) ? s.prefs.workDays.filter((x) => x !== d) : [...s.prefs.workDays, d].sort() })}>
                    {"一二三四五六日"[d - 1]}
                  </button>
                ))}
              </div>
            </div>
            <div className="cal-pref-row">
              <span>工作时间</span>
              <div className="cal-range">
                <input className="input" type="time" value={s.prefs.workStart} onChange={(e) => e.target.value && setPrefs({ workStart: e.target.value })} />–
                <input className="input" type="time" value={s.prefs.workEnd} onChange={(e) => e.target.value && setPrefs({ workEnd: e.target.value })} />
              </div>
            </div>
            <div className="cal-pref-row">
              <span>午休</span>
              <div className="cal-range">
                <input className="input" type="time" value={s.prefs.lunchStart} onChange={(e) => setPrefs({ lunchStart: e.target.value })} />–
                <input className="input" type="time" value={s.prefs.lunchEnd} onChange={(e) => setPrefs({ lunchEnd: e.target.value })} />
              </div>
            </div>
            <div className="cal-pref-row">
              <span>会议前后留出</span>
              <select className="select" value={s.prefs.buffer} onChange={(e) => setPrefs({ buffer: Number(e.target.value) })}>
                {[0, 5, 10, 15, 30].map((m) => <option key={m} value={m}>{m ? `${m} 分钟` : "不留"}</option>)}
              </select>
            </div>

            {s.logs.length > 0 && <>
              <h4>最近的修改</h4>
              <div className="cal-log">
                {s.logs.map((l) => (
                  <div key={l.id}><span className={l.who === "助理" ? "agent" : ""}>{l.who}</span>{l.action}「{l.title}」{l.detail && <small>{l.detail}</small>}<time>{formatTime(l.ts)}</time></div>
                ))}
              </div>
            </>}
          </>}
        </div>
      )}
      {confirm.node}
    </Modal>
  );
}

function AccountRow({ a, calendars, onRemove, onCalendar }: {
  a: CalAccount; calendars: CalCalendar[]; onRemove: () => void; onCalendar: (id: string, p: { enabled?: boolean; busy?: boolean }) => void;
}) {
  return (
    <div className="cal-account">
      <div className="cal-account-head">
        <div>
          <div className="name">{a.name}</div>
          <div className="sub">{a.username ?? a.emails[0] ?? ""}{a.syncedAt ? ` · ${formatTime(a.syncedAt)} 同步` : ""}</div>
          {a.error && <div className="error-text">{a.error}</div>}
        </div>
        <button className="icon-btn" title="断开" onClick={onRemove}><Trash2 size={15} /></button>
      </div>
      {calendars.map((c) => (
        <div key={c.id} className="cal-cal">
          <i style={{ background: colorOf(c) }} />
          <span className="n">{c.name}{!c.writable && <small>只读</small>}</span>
          <label title="在日历里显示，并同步"><input type="checkbox" checked={c.enabled} onChange={(e) => onCalendar(c.id, { enabled: e.target.checked })} />显示</label>
          <label title="助理找空档时把这个日历里的事件算作忙"><input type="checkbox" checked={c.busy} disabled={!c.enabled} onChange={(e) => onCalendar(c.id, { busy: e.target.checked })} />算忙</label>
        </div>
      ))}
    </div>
  );
}

function AddAccount({ preset, onCancel, onAdded }: { preset: string; onCancel: () => void; onAdded: () => void }) {
  const p = PRESETS[preset];
  const [url, setURL] = useState(p.url ?? "");
  const [username, setUser] = useState("");
  const [password, setPass] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true); setError(null);
    try { await CalAPI.addCalDAV({ preset, url: preset === "icloud" ? undefined : url, username, password }); onAdded(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <div>
      <h4>连接{p.label}</h4>
      <p className="cal-hint">{p.hint}</p>
      {preset !== "icloud" && <label className="field"><span>服务器地址</span><input className="input" value={url} onChange={(e) => setURL(e.target.value)} placeholder="https://" /></label>}
      <label className="field"><span>{p.user}</span><input className="input" autoFocus value={username} onChange={(e) => setUser(e.target.value)} autoComplete="off" /></label>
      <label className="field"><span>{p.pass}</span><input className="input" type="password" value={password} onChange={(e) => setPass(e.target.value)} autoComplete="new-password" onKeyDown={(e) => e.key === "Enter" && submit()} /></label>
      <p className="cal-hint">密码加密保存在服务器上，只用来同步和写入你的日历。</p>
      {error && <p className="error-text">{error}</p>}
      <div className="modal-actions">
        <button className="btn ghost" onClick={onCancel} disabled={busy}>返回</button>
        <button className="btn primary" onClick={submit} disabled={busy || !username || !password}>{busy ? "正在连接…" : "连接"}</button>
      </div>
    </div>
  );
}
