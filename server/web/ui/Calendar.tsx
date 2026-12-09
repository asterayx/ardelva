// 日历页：服务器同步的各个日历合在一起看（日 / 周 / 月），账户和偏好在「设置 → 日历」（web/ui/CalendarSettings.tsx）。
// 照 Google 日历、Notion Calendar：在空白处按住拖一段新建（点一下是一小时），拖日程改时间、拖底边改时长（改完可以撤销），
// 右键日程打开菜单（加入会议、记笔记、回复邀请、删除）；宽屏时详情在右边一栏打开，不挡日历。
// 快捷键：D / W / M 切换日、周、月，T 今天，J / K（← / →）前后，C 新建，? 看全部快捷键，Esc 关闭。
// 笔记里有到期日、没完成的待办显示在「全天」一栏和月历格子里（可以直接勾掉，点文字打开所在笔记）；
// 把待办拖到时间格里按它新建日程（排时间），拖到「全天」一栏或月历格子里改到期日。
import { EventMeetingLinks, openEventNote } from "./notes/Meeting";
import { navigate } from "wouter/use-browser-location";
import { TASK_MIME, plainTask, rescheduleTask, toggleTask, useTodoSync, useTodos, type TaskItem } from "../lib/todo";
import { setPendingLine } from "./notes/Templates";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, ChevronLeft, ChevronRight, Copy, ExternalLink, HelpCircle, Info, MapPin, NotebookPen, Plus, RefreshCw, Repeat, Settings2, Sparkles, Trash2, Users, Bot, Video, X } from "lucide-react";
import {
  CalAPI, type CalCalendar, type CalEvent, type CalSetup, type EventDraft, type EventInput, type Scope,
  DAY, addDays, at, fmtDay, fmtHour, fmtMonth, fmtMonthShort, fmtTime, fromYmd, hm, layoutDay, startOfDay, startOfWeek, statusName, WEEKDAY, ymd,
} from "../lib/calendar";
import { t } from "../lib/i18n";
import { useStore } from "../lib/store";
import { Modal, TopBar, errorText, formatTime, toast, typingTarget, useConfirm, useContextMenu, type MenuItem } from "./common";

const HOUR = 48;
const narrow = () => window.matchMedia("(max-width: 820px)").matches;
const colorOf = (c?: CalCalendar | null) => c?.color || "#1078C3";
type View = "day" | "week" | "month";
type NewEvent = { new: true; start: number; end: number; allDay?: boolean; title?: string };
const startOfMonth = (t: number) => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), 1).getTime(); };
const addMonths = (t: number, n: number) => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth() + n, 1).getTime(); };
/// 按 15 分钟取整（用 Date 加分钟，跨夏令时的日子也对）
const atMinutes = (day: number, mins: number) => { const d = new Date(day); d.setMinutes(Math.max(0, Math.min(24 * 60, mins))); return d.getTime(); };
const snap = (y: number) => Math.round((y / HOUR) * 4) * 15;

/// 日程里的视频会议链接（Zoom、Google Meet、Teams、腾讯会议、飞书、Webex），右键「加入会议」用
const MEETING_URL = /https?:\/\/[^\s<>"']*(zoom\.us|zoom\.com\.cn|meet\.google\.com|teams\.microsoft\.com|teams\.live\.com|meeting\.tencent\.com|voovmeeting\.com|vc\.feishu\.cn|larksuite\.com|webex\.com)[^\s<>"']*/i;
export function meetingUrl(e: CalEvent): string | null {
  for (const s of [e.url ?? "", e.location, e.description]) { const m = MEETING_URL.exec(s ?? ""); if (m) return m[0].replace(/[.,;)>\]]+$/, ""); }
  return null;
}

/// 能直接拖动改时间的日程：可写的日历，自己建的（不是别人的邀请），没有别的参与人（有参与人时改时间要问是否通知，打开详情改）
const canDrag = (e: CalEvent, cal?: CalCalendar) => !!cal?.writable && !e.allDay && (e.isOrganizer || e.selfStatus === null) && e.attendees.length <= 1;

/// top：放在「计划」里时由计划页给出顶栏（带 今天 / 日历 / 待办 切换）。
/// compact：「计划 → 今天」左边那一栏：只看今天的时间网格，没有切换和快捷键
export function CalendarPage({ menu, top, compact }: { menu: ReactNode; top?: ReactNode; compact?: boolean }) {
  const version = useStore((s) => s.calendarVersion);
  const [view, setViewRaw] = useState<View>(() => compact ? "day" : narrow() ? "day" : ((localStorage.getItem("ardelva.calView") as View | null) ?? "week"));
  const setView = (v: View) => { setViewRaw(v); if (!compact) localStorage.setItem("ardelva.calView", v); };
  // 从笔记里的日程块点进来：/plan/calendar?date=2026-12-10
  const [anchor, setAnchor] = useState(() => {
    const d = compact ? null : new URLSearchParams(location.search).get("date");
    return d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? fromYmd(d) : startOfDay(Date.now());
  });
  const [setup, setSetup] = useState<CalSetup | null>(null);
  const [events, setEvents] = useState<CalEvent[]>([]);
  const [syncedAt, setSyncedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<CalEvent | NewEvent | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [help, setHelp] = useState(false);
  const ctx = useContextMenu();
  const confirm = useConfirm();

  // 月视图：从这个月第一天所在的周一，到最后一天所在的周日
  const from = view === "month" ? startOfWeek(startOfMonth(anchor)) : view === "week" ? startOfWeek(anchor) : anchor;
  const to = view === "month" ? addDays(startOfWeek(addDays(addMonths(anchor, 1), -1)), 7) : addDays(from, view === "week" ? 7 : 1);
  const days = Math.round((to - from) / DAY);

  const loadSetup = useCallback(() => { CalAPI.setup().then(setSetup).catch((e) => setError(errorText(e))); }, []);
  const loadEvents = useCallback(() => {
    CalAPI.events(from, to).then((r) => { setEvents(r.events); setSyncedAt(r.syncedAt); setSetup((s) => (s ? { ...s, calendars: r.calendars } : s)); setError(null); })
      .catch((e) => setError(errorText(e)));
  }, [from, to]);
  useEffect(loadSetup, [loadSetup, version]);
  useEffect(loadEvents, [loadEvents, version]);

  useEffect(() => {
    if (!compact && new URLSearchParams(location.search).has("date")) history.replaceState(null, "", location.pathname);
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

  const title = view === "month" ? fmtMonth(anchor)
    : view === "week"
      ? (() => { const last = addDays(to, -1); return new Date(from).getMonth() === new Date(last).getMonth() ? fmtMonth(from) : `${fmtMonthShort(from)} – ${fmtMonthShort(last)}`; })()
      : fmtDay(from);
  const step = (n: number) => setAnchor(view === "month" ? addMonths(anchor, n) : addDays(anchor, n * (view === "week" ? 7 : 1)));
  const writable = calendars.filter((c) => c.writable && c.enabled);
  const accountErrors = accounts.filter((a) => a.error);
  const createNow = () => {
    if (!writable.length) return;
    const s = Math.ceil(Date.now() / 1800_000) * 1800_000;
    const start = view !== "month" && anchor !== startOfDay(Date.now()) ? at(ymd(anchor), "09:00") : s;
    setOpen({ new: true, start, end: 0 });
  };
  const openDay = (d: number) => { setAnchor(d); setView("day"); };

  // 拖动改时间 / 时长：先在界面上挪，再等服务器；底部提示里可以撤销
  const move = async (e: CalEvent, start: number, end: number) => {
    if (start === e.start && end === e.end) return;
    setEvents((list) => list.map((x) => (x.id === e.id ? { ...x, start, end } : x)));
    try {
      await CalAPI.update(e.id, { start, end }, "single", false);
      toast(t("已改到 {time}", { time: `${fmtDay(start)} ${fmtTime(start)}–${fmtTime(end)}` }), () => {
        void CalAPI.update(e.id, { start: e.start, end: e.end }, "single", false).then(loadEvents, (x) => toast(errorText(x)));
      });
    } catch (x) { toast(errorText(x)); }
    loadEvents();
  };

  const remove = async (e: CalEvent) => {
    const cal = calById.get(e.calendar);
    const account = accounts.find((a) => a.id === cal?.account);
    // 重复的、有参与人的：在详情里问删哪些、要不要通知
    if (e.recurring || (e.isOrganizer && e.attendees.length > 1 && account?.kind === "google")) { setOpen(e); return; }
    if (!(await confirm.ask(t("删除「{title}」？", { title: e.title || t("无标题") }), { body: t("会从「{calendar}」里删除。", { calendar: cal?.name ?? "" }), confirm: t("删除"), danger: true }))) return;
    try { await CalAPI.remove(e.id, "single", false); toast(t("已删除「{title}」", { title: e.title || t("无标题") })); if (open && !("new" in open) && open.id === e.id) setOpen(null); }
    catch (x) { toast(errorText(x)); }
    loadEvents();
  };

  const eventMenu = (ev: React.MouseEvent | HTMLElement, e: CalEvent) => {
    const cal = calById.get(e.calendar);
    const url = meetingUrl(e);
    const invite = !e.isOrganizer && e.selfStatus !== null && !!cal?.writable;
    const items: MenuItem[] = [
      { label: t("打开"), icon: Info, run: () => setOpen(e) },
      ...(url ? [{ label: t("加入会议"), icon: Video, run: () => window.open(url, "_blank", "noopener") } as MenuItem] : []),
      { label: t("记笔记"), icon: NotebookPen, run: () => void openEventNote(e, cal).catch((x) => toast(errorText(x))) },
      ...(invite ? ["-" as const, { heading: t("回复：") }, ...(["ACCEPTED", "TENTATIVE", "DECLINED"] as const).map((s): MenuItem => ({
        label: statusName(s), icon: e.selfStatus === s ? Check : undefined, disabled: e.selfStatus === s,
        run: () => void CalAPI.rsvp(e.id, s).then(() => { toast(t("已回复：{status}", { status: statusName(s) })); loadEvents(); }, (x) => toast(errorText(x))),
      }))] : []),
      "-",
      { label: t("拷贝标题"), icon: Copy, run: () => void navigator.clipboard?.writeText(e.title) },
      ...(cal?.writable && !invite ? [{ label: t("删除"), icon: Trash2, danger: true, run: () => void remove(e) } as MenuItem] : []),
    ];
    ctx.open(ev instanceof HTMLElement ? ev : ev, items);
  };

  /// 待办拖进时间格：按它新建一小时的日程（打开新建界面确认）
  const dropTask = (start: number, text: string) => {
    if (!writable.length) { toast(t("没有可以写的日历：到「设置 → 日历」连接一个")); return; }
    setOpen({ new: true, start, end: start + 3600_000, title: text });
  };
  /// 待办拖进「全天」一栏或月历格子：改到期日
  const dropDue = (day: number, raw: string) => {
    let ref: { noteId: string; line: number } | null = null;
    try { ref = JSON.parse(raw); } catch { return; }
    const task = useTodos.getState().tasks.find((x) => x.noteId === ref!.noteId && x.line === ref!.line);
    if (task) void rescheduleTask(task, ymd(day), toast).catch((x) => toast(errorText(x)));
  };

  // 快捷键（同 Google 日历）
  useEffect(() => {
    if (compact) return;
    const k = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || typingTarget(e) || document.querySelector(".modal-scrim, .ctx-menu")) return;
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      if (key === "d") setView("day");
      else if (key === "w") setView("week");
      else if (key === "m") setView("month");
      else if (key === "t") setAnchor(startOfDay(Date.now()));
      else if (key === "j" || key === "n" || key === "ArrowRight") step(1);
      else if (key === "k" || key === "p" || key === "ArrowLeft") step(-1);
      else if (key === "c") createNow();
      else if (key === "?") setHelp(true);
      else if (key === "Escape" && open) setOpen(null);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  });

  const side = !narrow();
  const panel = open && setup && (
    <EventDialog key={"new" in open ? `new-${open.start}-${open.title ?? ""}` : open.id} value={open} setup={setup} panel={side} onClose={() => setOpen(null)}
      onDone={(msg) => { setOpen(null); if (msg) toast(msg); loadEvents(); loadSetup(); }} />
  );
  const selectedId = open && !("new" in open) ? open.id : null;

  return (
    <>
      {!compact && (top ?? <TopBar menu={menu} title="" />)}
      <div className={`cal-wrap ${compact ? "compact" : ""}`}>
        <div className="cal-page">
          <div className="cal-head">
            <h1 className="cal-title">{compact ? t("今天 · {date}", { date: fmtDay(from) }) : title}</h1>
            {!compact && (
              <div className="cal-nav">
                <button className="icon-btn" onClick={() => step(-1)} aria-label={t("上一段")} title={t("上一段（K）")}><ChevronLeft size={18} /></button>
                <button className="btn sm" onClick={() => setAnchor(startOfDay(Date.now()))} title={t("今天（T）")}>{t("今天")}</button>
                <button className="icon-btn" onClick={() => step(1)} aria-label={t("下一段")} title={t("下一段（J）")}><ChevronRight size={18} /></button>
              </div>
            )}
            <div className="spacer" />
            {!compact && (
              <div className="segmented" role="tablist">
                <button className={view === "day" ? "on" : ""} onClick={() => setView("day")} title={t("日（D）")}>{t("日")}</button>
                <button className={view === "week" ? "on" : ""} onClick={() => setView("week")} title={t("周（W）")}>{t("周")}</button>
                <button className={view === "month" ? "on" : ""} onClick={() => setView("month")} title={t("月（M）")}>{t("月")}</button>
              </div>
            )}
            {!compact && (
              <>
                <button className="icon-btn" title={syncedAt ? t("上次同步 {time}", { time: formatTime(syncedAt) }) : t("同步")} onClick={sync} disabled={syncing || !accounts.length}>
                  <RefreshCw size={16} className={syncing ? "spin" : ""} />
                </button>
                <button className="icon-btn" title={t("日历设置")} onClick={() => navigate("/settings#calendar")}><Settings2 size={17} /></button>
                <button className="icon-btn desktop-only" title={t("快捷键（?）")} onClick={() => setHelp(true)}><HelpCircle size={17} /></button>
              </>
            )}
            {writable.length > 0 && (
              <button className="btn sm primary" onClick={createNow} title={compact ? undefined : t("新建（C）")}><Plus size={14} />{t("新建")}</button>
            )}
          </div>
          {error && <p className="error-text cal-msg">{error}</p>}
          {accountErrors.map((a) => <p key={a.id} className="error-text cal-msg">{t("「{name}」同步出错：{error}", { name: a.name, error: a.error ?? "" })}</p>)}
          {setup && !accounts.length && !compact && (
            <div className="cal-empty">
              <p>{t("还没有连接日历。连接 iCloud、飞书或 Google 日历后，可以在这里统一查看和修改，助理也能帮你查空档、安排日程。")}</p>
              <button className="btn primary" onClick={() => navigate("/settings#calendar")}>{t("到设置里连接")}</button>
            </div>
          )}
          {(!setup || accounts.length > 0 || dues.length > 0 || compact) && (view === "month"
            ? <MonthBoard from={from} days={days} month={new Date(anchor).getMonth()} events={shown} calById={calById} dues={dues} today={todayStr} selected={selectedId}
                onOpen={setOpen} onMenu={eventMenu} onDay={openDay} onDropDue={dropDue}
                onCreate={(d) => writable.length && setOpen({ new: true, start: at(ymd(d), "09:00"), end: at(ymd(d), "10:00") })} />
            : <Grid from={from} days={days} events={shown} calById={calById} dues={dues} today={todayStr} selected={selectedId}
                onOpen={setOpen} onMenu={eventMenu} onMove={move} onDropTask={dropTask} onDropDue={dropDue} onDay={compact ? undefined : openDay}
                onCreate={(start, end, allDay) => writable.length && setOpen({ new: true, start, end, allDay })} />)}
        </div>
        {side && panel}
      </div>
      {!side && panel}
      {help && <ShortcutHelp onClose={() => setHelp(false)} />}
      {ctx.node}
      {confirm.node}
    </>
  );
}

function ShortcutHelp({ onClose }: { onClose: () => void }) {
  const rows: [string, string][] = [
    ["D / W / M", t("日 / 周 / 月视图")], ["T", t("回到今天")], ["J / K  ·  → / ←", t("下一段 / 上一段")], ["C", t("新建日程")],
    ["Esc", t("关闭详情")], [t("拖动空白处"), t("按拖的时间段新建")], [t("拖动日程 / 底边"), t("改时间 / 改时长（可以撤销）")],
    [t("右键日程"), t("加入会议、记笔记、回复、删除")], [t("拖待办到时间格"), t("按它新建日程（排时间）")], [t("拖待办到全天 / 月历"), t("改到期日")],
    ["⌘Z / Ctrl+Z", t("撤销刚才的改动")],
  ];
  return (
    <Modal title={t("日历快捷键")} onClose={onClose} actions={<button className="btn primary" onClick={onClose}>{t("好")}</button>}>
      <table className="kbd-table"><tbody>{rows.map(([k, v]) => <tr key={k}><td><kbd>{k}</kbd></td><td>{v}</td></tr>)}</tbody></table>
    </Modal>
  );
}

// MARK: 周 / 日网格

/// 打开待办所在的笔记，光标放到那一行
function openTask(t: TaskItem) {
  setPendingLine(t.noteId, t.line);
  navigate(`/notes/${t.noteId}`);
}

function DueChip({ t: task, today }: { t: TaskItem; today: string }) {
  const text = plainTask(task.text) || t("（空）");
  return (
    <div className={`cal-chip cal-todo ${task.due! < today ? "late" : ""}`} title={`${t("待办：{text}", { text })}\n${task.path}\n${t("拖到时间格里排进日程")}`} draggable
      onDragStart={(e) => { e.dataTransfer.setData(TASK_MIME, JSON.stringify({ noteId: task.noteId, line: task.line, text })); e.dataTransfer.setData("text/plain", text); }}>
      <input type="checkbox" className="cm-task" checked={task.done} aria-label={t("完成")} onChange={() => void toggleTask(task, toast).catch((x) => toast(errorText(x)))} />
      <button onClick={() => openTask(task)}>{text}</button>
    </div>
  );
}

const hasTask = (e: React.DragEvent) => e.dataTransfer.types.includes(TASK_MIME);

type Drag =
  | { kind: "create"; day: number; y0: number; y: number }
  | { kind: "move" | "resize"; ev: CalEvent; x0: number; y0: number; dx: number; dy: number; col0: number; moved: boolean };

function Grid({ from, days, events, calById, dues, today: todayStr, selected, onOpen, onMenu, onCreate, onMove, onDropTask, onDropDue, onDay }: {
  from: number; days: number; events: CalEvent[]; calById: Map<string, CalCalendar>; dues: TaskItem[]; today: string; selected: string | null;
  onOpen: (e: CalEvent) => void; onMenu: (ev: React.MouseEvent, e: CalEvent) => void; onCreate: (start: number, end: number, allDay?: boolean) => void;
  onMove: (e: CalEvent, start: number, end: number) => void; onDropTask: (start: number, text: string) => void; onDropDue: (day: number, raw: string) => void;
  onDay?: (d: number) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(Date.now());
  const [drag, setDrag] = useState<Drag | null>(null);
  const [dropAt, setDropAt] = useState<{ day: number; mins: number } | null>(null);
  const [dropDay, setDropDay] = useState<number | null>(null);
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

  /// 鼠标位置 → 第几列、这一列里的纵坐标
  const locate = (clientX: number, clientY: number) => {
    const list = body.current ? [...body.current.querySelectorAll<HTMLElement>(".cal-col")] : [];
    let i = list.findIndex((c) => { const r = c.getBoundingClientRect(); return clientX >= r.left && clientX < r.right; });
    if (i < 0) i = clientX < (list[0]?.getBoundingClientRect().left ?? 0) ? 0 : list.length - 1;
    const r = list[i]?.getBoundingClientRect();
    return { col: Math.max(0, i), y: r ? clientY - r.top : 0 };
  };

  // 拖动：新建一段 / 挪日程 / 拉长缩短
  useEffect(() => {
    if (!drag) return;
    const mv = (e: PointerEvent) => {
      if (drag.kind === "create") { const { y } = locate(e.clientX, e.clientY); setDrag({ ...drag, y }); return; }
      const dx = e.clientX - drag.x0, dy = e.clientY - drag.y0;
      setDrag({ ...drag, dx, dy, moved: drag.moved || Math.abs(dx) > 4 || Math.abs(dy) > 4 });
    };
    const up = (e: PointerEvent) => {
      setDrag(null);
      if (drag.kind === "create") {
        const a = snap(Math.min(drag.y0, drag.y)), b = snap(Math.max(drag.y0, drag.y));
        if (b - a < 15) {
          // 只是点了一下：从点的半点开始一小时
          const mins = Math.floor((drag.y0 / HOUR) * 2) * 30;
          onCreate(atMinutes(drag.day, mins), atMinutes(drag.day, mins + 60));
        } else onCreate(atMinutes(drag.day, a), atMinutes(drag.day, b));
        return;
      }
      if (!drag.moved) { onOpen(drag.ev); return; }
      const p = preview(drag, e.clientX);
      if (p) onMove(drag.ev, p.start, p.end);
    };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setDrag(null); };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
    window.addEventListener("keydown", esc);
    return () => { window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); window.removeEventListener("keydown", esc); };
  });

  /// 拖动中的日程挪到哪里
  const preview = (d: Drag, clientX?: number): { start: number; end: number } | null => {
    if (d.kind === "create" || !d.moved) return null;
    const mins = snap(d.dy);
    if (d.kind === "resize") return { start: d.ev.start, end: Math.max(d.ev.start + 15 * 60_000, d.ev.end + mins * 60_000) };
    const col = clientX != null ? locate(clientX, 0).col : Math.max(0, Math.min(days - 1, d.col0 + Math.round(d.dx / ((body.current?.querySelector<HTMLElement>(".cal-col")?.offsetWidth) || 1))));
    const shift = (t: number) => { const x = new Date(addDays(t, col - d.col0)); x.setMinutes(x.getMinutes() + mins); return x.getTime(); };
    return { start: shift(d.ev.start), end: shift(d.ev.end) };
  };
  const moving = drag && drag.kind !== "create" ? preview(drag) : null;
  const shownTimed = moving && drag && drag.kind !== "create" ? timed.map((e) => (e.id === drag.ev.id ? { ...e, ...moving } : e)) : timed;

  const startDrag = (ev: React.PointerEvent, e: CalEvent, kind: "move" | "resize", col: number) => {
    if (ev.button !== 0) return;
    ev.stopPropagation();
    if (!canDrag(e, calById.get(e.calendar))) { if (kind === "move") return; }
    ev.preventDefault();
    setDrag({ kind, ev: e, x0: ev.clientX, y0: ev.clientY, dx: 0, dy: 0, col0: col, moved: false });
  };

  return (
    <div className={`cal-grid ${days === 1 ? "day" : "week"} ${drag ? "dragging" : ""}`}>
      <div className="cal-row cal-days">
        <div className="cal-gutter" />
        {cols.map((d) => {
          const dt = new Date(d);
          return (
            <button key={d} className={`cal-dayhead ${d === today ? "today" : ""}`} onClick={() => onDay?.(d)} disabled={!onDay || days === 1} title={onDay && days > 1 ? t("看这一天") : undefined}>
              <span className="wd">{WEEKDAY[dt.getDay()]}</span><span className="dn">{dt.getDate()}</span>
            </button>
          );
        })}
      </div>
      <div className="cal-row cal-allday">
        <div className="cal-gutter">{t("全天")}</div>
        {cols.map((d) => {
          const list = allDay.filter((e) => e.start < addDays(d, 1) && e.end > d);
          const day = ymd(d);
          return (
            <div key={d} className={`cal-allday-cell ${dropDay === d ? "drop" : ""}`} onDoubleClick={(ev) => ev.target === ev.currentTarget && onCreate(d, addDays(d, 1), true)}
              onDragOver={(e) => { if (hasTask(e)) { e.preventDefault(); setDropDay(d); } }} onDragLeave={() => setDropDay(null)}
              onDrop={(e) => { setDropDay(null); const raw = e.dataTransfer.getData(TASK_MIME); if (raw) { e.preventDefault(); onDropDue(d, raw); } }}>
              {list.map((e) => (
                <button key={e.id} className={`cal-chip ${e.selfStatus === "DECLINED" ? "declined" : ""} ${selected === e.id ? "selected" : ""}`} style={{ "--c": colorOf(calById.get(e.calendar)) } as React.CSSProperties}
                  onClick={() => onOpen(e)} onContextMenu={(ev) => onMenu(ev, e)} title={e.title}>{e.title || t("（无标题）")}</button>
              ))}
              {dues.filter((t) => t.due === day).map((t) => <DueChip key={`${t.noteId}:${t.line}`} t={t} today={todayStr} />)}
            </div>
          );
        })}
      </div>
      <div className="cal-scroll" ref={scroller}>
        <div className="cal-row cal-body" style={{ height: HOUR * 24 }} ref={body}>
          <div className="cal-gutter cal-hours">
            {Array.from({ length: 24 }, (_, h) => <span key={h} style={{ top: h * HOUR }}>{h ? fmtHour(h) : ""}</span>)}
          </div>
          {cols.map((d, ci) => {
            const next = addDays(d, 1);
            const list = shownTimed.filter((e) => e.start < next && e.end > d);
            const laid = layoutDay(list.map((e) => ({ ...e, start: Math.max(e.start, d), end: Math.min(e.end, next) })));
            const y = (t: number) => ((t - d) / 3600_000) * HOUR;
            const creating = drag?.kind === "create" && drag.day === d ? { a: snap(Math.min(drag.y0, drag.y)), b: snap(Math.max(drag.y0, drag.y)) } : null;
            return (
              <div key={d} className={`cal-col ${d === today ? "today" : ""}`}
                onPointerDown={(ev) => {
                  if (ev.button !== 0 || ev.target !== ev.currentTarget) return;
                  ev.preventDefault();
                  const y0 = ev.nativeEvent.offsetY;
                  setDrag({ kind: "create", day: d, y0, y: y0 });
                }}
                onDragOver={(e) => { if (!hasTask(e) && !e.dataTransfer.types.includes("text/plain")) return; e.preventDefault(); const mins = Math.min(23 * 60 + 45, Math.max(0, Math.floor((e.nativeEvent.offsetY / HOUR) * 4) * 15)); if (e.target === e.currentTarget) setDropAt({ day: d, mins }); }}
                onDragLeave={() => setDropAt(null)}
                onDrop={(e) => {
                  e.preventDefault();
                  const mins = dropAt?.day === d ? dropAt.mins : Math.floor((e.nativeEvent.offsetY / HOUR) * 4) * 15;
                  setDropAt(null);
                  const raw = e.dataTransfer.getData(TASK_MIME);
                  const text = raw ? (JSON.parse(raw) as { text: string }).text : e.dataTransfer.getData("text/plain").trim();
                  if (text) onDropTask(atMinutes(d, mins), text.slice(0, 200));
                }}>
                {laid.map(({ item: e, col, cols: n }) => {
                  const top = y(e.start), h = Math.max(y(e.end) - top, 18);
                  const orig = events.find((x) => x.id === e.id)!;
                  const cal = calById.get(e.calendar);
                  const draggable = canDrag(orig, cal);
                  const isDragging = drag && drag.kind !== "create" && drag.ev.id === e.id && drag.moved;
                  const cls = ["cal-ev", e.selfStatus === "DECLINED" ? "declined" : "", e.selfStatus === "NEEDS-ACTION" ? "pending" : "", e.transparent ? "free" : "", h < 34 ? "short" : "",
                    selected === e.id ? "selected" : "", isDragging ? "moving" : "", draggable ? "draggable" : ""].join(" ");
                  return (
                    <div key={e.id} role="button" tabIndex={0} className={cls}
                      onPointerDown={(ev) => draggable ? startDrag(ev, orig, "move", ci) : ev.stopPropagation()}
                      onClick={() => { if (!draggable) onOpen(orig); }}
                      onKeyDown={(ev) => { if (ev.key === "Enter") onOpen(orig); }}
                      onContextMenu={(ev) => onMenu(ev, orig)}
                      style={{ top, height: h - 2, left: `calc(${(col / n) * 100}% + 1px)`, width: `calc(${100 / n}% - 3px)`, "--c": colorOf(cal) } as React.CSSProperties}>
                      <span className="t">{e.title || t("（无标题）")}</span>
                      <span className="m">{isDragging ? `${fmtTime(e.start)}–${fmtTime(e.end)}` : fmtTime(orig.start)}{e.location ? ` · ${e.location}` : ""}</span>
                      {draggable && <span className="cal-resize" onPointerDown={(ev) => startDrag(ev, orig, "resize", ci)} aria-hidden />}
                    </div>
                  );
                })}
                {creating && creating.b > creating.a && (
                  <div className="cal-ghost" style={{ top: (creating.a / 60) * HOUR, height: ((creating.b - creating.a) / 60) * HOUR }}>
                    {`${hm(atMinutes(d, creating.a))}–${hm(atMinutes(d, creating.b))}`}
                  </div>
                )}
                {dropAt?.day === d && (
                  <div className="cal-ghost drop" style={{ top: (dropAt.mins / 60) * HOUR, height: HOUR }}>{`${hm(atMinutes(d, dropAt.mins))} ${t("排进日程")}`}</div>
                )}
                {d === today && <div className="cal-now" style={{ top: y(now) }} />}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// MARK: 月视图

/// 铺满的月历（同 Google 日历）：格子里列出日程和到期待办，放不下的显示「还有 N 项」（点了进那一天）；
/// 点日期进日视图，双击空白处新建，待办拖进格子改到期日
function MonthBoard({ from, days, month, events, calById, dues, today, selected, onOpen, onMenu, onDay, onCreate, onDropDue }: {
  from: number; days: number; month: number; events: CalEvent[]; calById: Map<string, CalCalendar>; dues: TaskItem[]; today: string; selected: string | null;
  onOpen: (e: CalEvent) => void; onMenu: (ev: React.MouseEvent, e: CalEvent) => void; onDay: (d: number) => void; onCreate: (d: number) => void;
  onDropDue: (day: number, raw: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [h, setH] = useState(600);
  const [drop, setDrop] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setH(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const weeks = Math.ceil(days / 7);
  // 日期一行约 28px，每项约 23px
  const fit = Math.max(1, Math.floor((h / weeks - 30) / 23));
  const cells = Array.from({ length: days }, (_, i) => addDays(from, i));
  const todayTs = fromYmd(today);
  return (
    <div className="cal-month">
      <div className="cal-month-head">{Array.from({ length: 7 }, (_, i) => <span key={i}>{WEEKDAY[(i + 1) % 7]}</span>)}</div>
      <div className="cal-month-grid" ref={ref} style={{ gridTemplateRows: `repeat(${weeks}, 1fr)` }}>
        {cells.map((d) => {
          const next = addDays(d, 1), day = ymd(d);
          const list = events.filter((e) => (e.allDay ? (e.startDate ?? ymd(e.start)) <= day && day < (e.endDate ?? ymd(e.end)) : e.start < next && e.end > d))
            .sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start - b.start);
          const ts = dues.filter((x) => x.due === day);
          const total = list.length + ts.length;
          const room = total > fit ? fit - 1 : fit;
          const shownEv = list.slice(0, room), shownTs = ts.slice(0, Math.max(0, room - shownEv.length));
          const other = new Date(d).getMonth() !== month;
          return (
            <div key={d} className={`cal-mcell ${other ? "other" : ""} ${d === todayTs ? "today" : ""} ${drop === d ? "drop" : ""}`}
              onDoubleClick={(e) => { if (e.target === e.currentTarget) onCreate(d); }}
              onDragOver={(e) => { if (hasTask(e)) { e.preventDefault(); setDrop(d); } }} onDragLeave={() => setDrop(null)}
              onDrop={(e) => { setDrop(null); const raw = e.dataTransfer.getData(TASK_MIME); if (raw) { e.preventDefault(); onDropDue(d, raw); } }}>
              <button className="cal-mday" onClick={() => onDay(d)} title={t("看这一天")}>{new Date(d).getDate() === 1 ? fmtMonthShort(d) + " " : ""}{new Date(d).getDate()}</button>
              {shownEv.map((e) => {
                const c = colorOf(calById.get(e.calendar));
                return (
                  <button key={e.id} className={`cal-mitem ${e.allDay ? "allday" : ""} ${e.selfStatus === "DECLINED" ? "declined" : ""} ${selected === e.id ? "selected" : ""}`} style={{ "--c": c } as React.CSSProperties}
                    onClick={() => onOpen(e)} onContextMenu={(ev) => onMenu(ev, e)} title={`${e.allDay ? t("全天") : `${fmtTime(e.start)}–${fmtTime(e.end)}`} ${e.title}`}>
                    {!e.allDay && <><i /><span className="tm">{fmtTime(e.start)}</span></>}<span className="ti">{e.title || t("（无标题）")}</span>
                  </button>
                );
              })}
              {shownTs.map((x) => <DueChip key={`${x.noteId}:${x.line}`} t={x} today={today} />)}
              {total > room && <button className="cal-more" onClick={() => onDay(d)}>{t("还有 {n} 项", { n: total - room })}</button>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// MARK: 事件：查看、新建、修改

type Draft = { title: string; allDay: boolean; date: string; endDate: string; start: string; end: string; location: string; description: string; calendar: string };

function draftOf(v: CalEvent | NewEvent, defCal: string): Draft {
  if ("new" in v) {
    const end = v.end > v.start ? v.end : v.start + 3600_000;
    return { title: v.title ?? "", allDay: !!v.allDay, date: ymd(v.start), endDate: ymd(v.allDay ? addDays(end, -1) : end), start: hm(v.start), end: hm(end), location: "", description: "", calendar: defCal };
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

/// 宽屏时详情、编辑放在日历右边的一栏（不挡日历，可以边看边改），窄屏用弹窗
function Frame({ panel, title, onClose, actions, children }: { panel?: boolean; title: string; onClose: () => void; actions?: ReactNode; children: ReactNode }) {
  useEffect(() => {
    if (!panel) return;
    const k = (e: KeyboardEvent) => { if (e.key === "Escape" && !document.querySelector(".modal-scrim, .ctx-menu")) onClose(); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [panel, onClose]);
  if (!panel) return <Modal title={title} onClose={onClose} actions={actions}>{children}</Modal>;
  return (
    <aside className="cal-side" role="dialog" aria-label={title}>
      <div className="cal-side-head">
        <h3>{title}</h3>
        <button className="icon-btn sm" onClick={onClose} aria-label={t("关闭")} title={t("关闭（Esc）")}><X size={16} /></button>
      </div>
      <div className="cal-side-body">{children}</div>
      {actions && <div className="modal-actions cal-side-actions">{actions}</div>}
    </aside>
  );
}

function EventDialog({ value, setup, panel, onClose, onDone }: {
  value: CalEvent | NewEvent;
  setup: CalSetup; panel?: boolean; onClose: () => void; onDone: (msg?: string) => void;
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
      <Frame panel={panel} title={ev.title || t("（无标题）")} onClose={onClose} actions={<>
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
      </Frame>
    );
  }

  return (
    <Frame panel={panel} title={isNew ? t("新建事件") : t("编辑事件")} onClose={onClose} actions={<>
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
    </Frame>
  );
}
