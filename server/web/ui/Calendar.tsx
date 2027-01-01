import {organizeTask} from "./ActionEditor";
import { gridDay } from "../lib/calendarGrid";
import {fmtHour} from "../lib/calendar";
import {ZonePicker} from "./ZonePicker";
import {stamp,wall,wallChoices} from "../../src/calendar/personal";
import {resetClock,setAccountZone,clock,saveClock,intervalText,addMonths,civil,addDays,fmtDay,fmtMonth,fmtMonthShort,fmtTime,fromYmd,hm,startOfDay,startOfWeek,ymd} from "../lib/clock";
import {useNotes} from "../lib/notes";
// 日历页：服务器同步的各个日历合在一起看（日 / 周 / 月），账户和偏好在「设置 → 日历」（web/ui/CalendarSettings.tsx）。
// 顶部输入框解析日程。拖日程改时间、拖底边改时长（改完可以撤销），
// 右键日程打开菜单（加入会议、记笔记、回复邀请、删除）；宽屏时详情在右边一栏打开，不挡日历。
// 快捷键：D / W / M 切换日、周、月，T 今天，J / K（← / →）前后，? 看全部快捷键，Esc 关闭。
// 笔记里有到期日、没完成的待办显示在「全天」一栏和月历格子里（可以直接勾掉，点文字打开所在笔记）；
// 把待办拖到「全天」一栏或月历格子里改到期日。
import { openExternal } from "../lib/links";
import { EventMeetingLinks, openEventNote } from "./notes/Meeting";
import { navigate } from "wouter/use-browser-location";
import {useLocation} from "wouter";
import { TASK_MIME, plainTask, rescheduleTask, toggleTask, useTodoSync, useTodos, type TaskItem } from "../lib/todo";
import { setPendingLine, setPendingSub } from "./notes/Templates";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Bell, Check, ChevronLeft, ChevronRight, Copy, ExternalLink, HelpCircle, Info, MapPin, NotebookPen, Ellipsis, RefreshCw, Repeat, Settings2, Trash2, Users, Bot, Video, X } from "lucide-react";
import {
  CalAPI, eventTarget, type CalCalendar, type CalEvent, type CalSetup, type EventDraft, type EventInput, type Scope,
  DAY, layoutDay, statusName, WEEKDAY,
} from "../lib/calendar";
import { t } from "../lib/i18n";
import { auth } from "../lib/api";
import { useStore } from "../lib/store";
import { Modal, errorText, formatTime, toast, typingTarget, useConfirm, useContextMenu, type MenuItem } from "./common";

const HOUR = 48;
const narrow = () => window.matchMedia("(max-width: 820px)").matches;
const colorOf = (c?: CalCalendar | null) => c?.color || "#1078C3";
type View = "day" | "week" | "month";
type NewEvent = { new: true; start: number; end: number; allDay?: boolean; title?: string; task?:TaskItem; fill?: EventDraft };
const startOfMonth=(ms:number)=>addMonths(ms,0);
const snap = (y: number) => Math.round((y / HOUR) * 4) * 15;

/// 日程里的视频会议链接（Zoom、Google Meet、Teams、腾讯会议、飞书、Webex），右键「加入会议」用
const MEETING_URL = /https?:\/\/[^\s<>"']*(zoom\.us|zoom\.com\.cn|meet\.google\.com|teams\.microsoft\.com|teams\.live\.com|meeting\.tencent\.com|voovmeeting\.com|vc\.feishu\.cn|larksuite\.com|webex\.com)[^\s<>"']*/i;
export function meetingUrl(e: CalEvent): string | null {
  for (const s of [e.url ?? "", e.location, e.description]) { const m = MEETING_URL.exec(s ?? ""); if (m) return m[0].replace(/[.,;)>\]]+$/, ""); }
  return null;
}

/// 能直接拖动改时间的日程：可写的日历，自己建的（不是别人的邀请），没有别的参与人（有参与人时改时间要问是否通知，打开详情改）
const canDrag = (e: CalEvent, cal?: CalCalendar) => !!cal?.writable && !e.allDay && (e.isOrganizer || e.selfStatus === null) && e.attendees.length <= 1;

/// compact：「计划 → 今天」左边那一栏：只看今天的时间网格，没有切换和快捷键
export function CalendarPage({ compact }: { compact?: boolean }) {
  const [problems,report]=useState<import("../lib/calendar").CalendarProblem[]>([]);
  const [,go]=useLocation();
  const [zones,showZones]=useState(false);
  const [main,changeMain]=useState(()=>clock().follow?"":clock().main);
  const [other,changeOther]=useState(()=>clock().other);
  const [clockError,setClockError]=useState("");
  const notesSeq=useNotes(s=>s.seq);
  const loadId=useRef(0);
  const version = useStore((s) => s.calendarVersion);
  const [view, setViewRaw] = useState<View>(() => compact ? "day" : narrow() ? "day" : ((localStorage.getItem("ardelva.calView") as View | null) ?? "week"));
  const setView = (v: View) => { setViewRaw(v); if (!compact) localStorage.setItem("ardelva.calView", v); };
  // 从笔记里的日程块点进来：/plan/calendar?date=2026-12-10
  const [anchor, setAnchor] = useState(() => {
    const d = compact ? null : new URLSearchParams(location.search).get("date");
    try { if(d)return fromYmd(d) }catch{}
    return startOfDay(Date.now());
  });
  const [setup, setSetup] = useState<CalSetup | null>(null);
  const [events, setEvents] = useState<CalEvent[]>([]);
  const [syncedAt, setSyncedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<CalEvent | NewEvent | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [help, setHelp] = useState(false);
  const [sidePanel, setSidePanel] = useState(() => !window.matchMedia("(max-width: 960px)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 960px)");
    const sync = () => setSidePanel(!mq.matches);
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  const ctx = useContextMenu();
  const confirm = useConfirm();
  // 月视图：从这个月第一天所在的周一，到最后一天所在的周日
  const from = view === "month" ? startOfWeek(startOfMonth(anchor)) : view === "week" ? startOfWeek(anchor) : anchor;
  const to = view === "month" ? addDays(startOfWeek(addDays(addMonths(anchor, 1), -1)), 7) : addDays(from, view === "week" ? 7 : 1);
  const days = Math.round((to - from) / DAY);

  const loadSetup = useCallback(() => { CalAPI.setup().then(result=>{
    const previous=clock().main;
    setAccountZone(result.timeZone,result.prefs.secondaryZone);
    changeOther(clock().other);
    if(previous!==clock().main){
      changeMain(clock().main);
      setAnchor(a=>fromYmd(stamp(a,previous).slice(0,10)));
    }
    setSetup(result);
  }).catch((e) => setError(errorText(e))); }, []);
  /// 接了外部日历才需要说「外部日历暂不可用」；只用内置日历时离线和在线没有区别
  const external=useRef(false);
  external.current=!!setup?.accounts.some(a=>a.id!=="internal"&&a.id!=="eventkit");
  const loadEvents = useCallback(() => {
    const id=++loadId.current;
    CalAPI.events(from,to,clock().main).then((r) => { if(id!==loadId.current)return; report(r.problems??[]);setEvents(r.events); setSyncedAt(r.syncedAt); setSetup((s) => (s ? { ...s, calendars: r.calendars } : s)); setError("offline" in r&&r.offline&&external.current?t("外部日历暂不可用"):null); })
      .catch((e) => {if(id===loadId.current)setError(errorText(e))});
  }, [from, to,setup?.timeZone]);
  useEffect(loadSetup, [loadSetup, version]);
  // Coalesce note notifications during a burst of checkmarks. Navigation,
  // calendar updates and the first load still fetch the visible range now.
  const fetched=useRef<{load:typeof loadEvents; version:number} | null>(null);
  useEffect(()=>{
    if(fetched.current?.load!==loadEvents || fetched.current.version!==version){
      fetched.current={load:loadEvents,version};
      loadEvents();
      return;
    }
    const timer=setTimeout(loadEvents,250);
    return ()=>clearTimeout(timer);
  },[loadEvents, version, notesSeq]);

  useEffect(() => {
    if (compact) return;
    const params = new URLSearchParams(location.search);
    const target = ymd(anchor);
    const isToday = target === ymd(startOfDay(Date.now()));
    if (isToday) {
      if (!params.has("date")) return;
      params.delete("date");
    } else {
      if (params.get("date") === target) return;
      params.set("date", target);
    }
    const qs = params.toString();
    history.replaceState(null, "", qs ? `${location.pathname}?${qs}` : location.pathname);
  }, [anchor, compact]);

  const calendars = setup?.calendars ?? [];
  const calById = useMemo(() => new Map(calendars.map((c) => [c.id, c])), [calendars]);
  const accounts = setup?.accounts ?? [];
  const shown = events.filter((e) => calById.get(e.calendar)?.enabled !== false && e.status !== "CANCELLED");
  const { tasks, today: todayStr } = useTodoSync();
  const fromStr = ymd(from), toStr = ymd(to);
  const dues = useMemo(() => tasks.filter((t) => t.due && !t.done && !t.cancelled && t.due >= fromStr && t.due < toStr), [tasks, fromStr, toStr]);
  // With no external account the final checkmark must not unmount the grid.
  const [taskRange,setTaskRange]=useState<string>();
  const rangeKey=fromStr+"/"+toStr;
  useLayoutEffect(()=>{
    setTaskRange(old=>dues.length ? rangeKey : old===rangeKey ? old : undefined);
  },[rangeKey,dues.length]);

  const sync = async () => {
    setSyncing(true);
    try { await CalAPI.sync(); loadSetup(); loadEvents(); } catch (e) { setError(errorText(e)); } finally { setSyncing(false); }
  };

  const title = view === "month" ? fmtMonth(anchor)
    : view === "week"
      ? (() => { const last = addDays(to, -1); return civil(from).getUTCMonth() === civil(last).getUTCMonth() ? fmtMonth(from) : `${fmtMonthShort(from)} – ${fmtMonthShort(last)}`; })()
      : fmtDay(from);
  const step = (n: number) => setAnchor(view === "month" ? addMonths(anchor, n) : addDays(anchor, n * (view === "week" ? 7 : 1)));
  const accountErrors = accounts.filter((a) => a.error);
  const openDay = (d: number) => { setAnchor(d); setView("day"); };

  // 拖动改时间 / 时长：先在界面上挪，再等服务器；底部提示里可以撤销
  const move = async (e: CalEvent, start: number, end: number) => {
    if (start === e.start && end === e.end) return;
    setEvents((list) => list.map((x) => (x.id === e.id ? { ...x, start, end } : x)));
    try {
      const result=await CalAPI.update(e.id, { start, end }, "single", false);
      toast(t("已改到 {time}", { time: `${fmtDay(start)} ${fmtTime(start)}–${fmtTime(end)}` }), () => {
        void CalAPI.update(result.id??e.id, { start: e.start, end: e.end }, "single", false).then(loadEvents, (x) => toast(errorText(x)));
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

  const openNewEvent = () => {
    const now = Date.now();
    let start: number;
    if (startOfDay(now) === anchor) {
      start = Math.ceil(now / 3600_000) * 3600_000;
    } else {
      try { start = wall(ymd(anchor), "09:00", clock().main); } catch { start = anchor + 9 * 3600_000; }
    }
    setOpen({ new: true, start, end: start + 3600_000 });
  };

  const eventMenu = (ev: React.MouseEvent | HTMLElement, e: CalEvent) => {
    const cal = calById.get(e.calendar);
    const url = meetingUrl(e);
    const invite = !e.isOrganizer && e.selfStatus !== null && !!cal?.writable;
    const items: MenuItem[] = [
      { label: t("打开"), icon: Info, run: () => setOpen(e) },
      ...(url ? [{ label: t("加入会议"), icon: Video, run: () => openExternal(url) } as MenuItem] : []),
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

  /// 待办拖进「全天」一栏或月历格子：改到期日
  const dropDue = (day: number, raw: string) => {
    let ref: { noteId: string; line: number } | null = null;
    try { ref = JSON.parse(raw); } catch { return; }
    const task = useTodos.getState().tasks.find((x) => x.noteId === ref!.noteId && x.line === ref!.line);
    if (task) void rescheduleTask(task, ymd(day), toast).catch((x) => toast(errorText(x)));
  };

  // 快捷键（同 Google 日历）
  const keyHandlerRef = useRef<(e: KeyboardEvent) => void>(() => undefined);
  keyHandlerRef.current = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || typingTarget(e) || document.querySelector(".modal-scrim, .ctx-menu")) return;
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (key === "d") setView("day");
    else if (key === "w") setView("week");
    else if (key === "m") setView("month");
    else if (key === "t") setAnchor(startOfDay(Date.now()));
    else if (key === "c") openNewEvent();
    else if (key === "j" || key === "n" || key === "ArrowRight") step(1);
    else if (key === "k" || key === "p" || key === "ArrowLeft") step(-1);
    else if (key === "?") setHelp(true);
    else if (key === "Escape" && open) setOpen(null);
    else return;
    e.preventDefault();
  };
  useEffect(() => {
    if (compact) return;
    const k = (e: KeyboardEvent) => keyHandlerRef.current(e);
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [compact]);

  const side = sidePanel;
  const panel = open && setup && (
    <EventDialog key={"new" in open ? `new:${open.start}:${open.allDay ? 1 : 0}` : open.id} value={open} setup={setup} panel={side} onClose={() => setOpen(null)}
      onDone={(msg) => { setOpen(null); if (msg) toast(msg); loadEvents(); loadSetup(); }} />
  );
  const selectedId = open && !("new" in open) ? open.id : null;
  const today = () => setAnchor(startOfDay(Date.now()));
  const settings = () => navigate("/settings#calendar");
  const syncLabel = syncedAt ? t("上次同步 {time}", { time: formatTime(syncedAt) }) : t("同步");
  const more = (button: HTMLElement) => {
    const items: MenuItem[] = [
      { label: t("同步"), icon: RefreshCw, run: sync, disabled: syncing || !accounts.length },
      { label: t("日历设置"), icon: Settings2, run: settings },
    ];
    if (window.matchMedia("(max-width: 380px)").matches) items.unshift({ label: t("回到今天"), run: today });
    if (syncedAt) items.push({ heading: syncLabel });
    ctx.open(button, items);
  };

  return (
    <>
      <div className={`cal-wrap ${compact ? "compact" : ""}`}>
        <div className="cal-page">
          <div className="cal-head">
            <h1 className="cal-title">{compact ? t("今天 · {date}", { date: fmtDay(from) }) : <button style={{font:"inherit",border:0,padding:0,color:"inherit",background:"none"}} title={t("时区")} onClick={()=>showZones(true)}>{title}</button>}</h1>
            {!compact && (
              <div className="cal-nav">
                <button className="icon-btn" onClick={() => step(-1)} aria-label={t("上一段")} title={t("上一段（K）")}><ChevronLeft size={18} /></button>
                <button className="btn sm" onClick={today} title={t("今天（T）")}>{t("今天")}</button>
                <button className="icon-btn" onClick={() => step(1)} aria-label={t("下一段")} title={t("下一段（J）")}><ChevronRight size={18} /></button>
              </div>
            )}
            {!compact&&clock().other&&<button className="btn sm desktop-only" title={t("时区")} onClick={()=>showZones(true)}>{clock().main.split("/").pop()?.replaceAll("_"," ")}</button>}
            {zones&&<Modal title={t("时区")} onClose={()=>showZones(false)} actions={<button className="btn primary" onClick={()=>{
              try{const day=ymd(anchor);saveClock(main,other);setAnchor(fromYmd(day));showZones(false);loadEvents()}catch(e){setClockError(errorText(e))}
            }}>{t("保存")}</button>}>
              <ZonePicker value={main} change={changeMain} label={t("主时区（留空跟随设备）")}/>
              <ZonePicker value={other} change={changeOther} label={t("辅助时区")}/>
              <button className="btn sm" onClick={()=>{
                const day=ymd(anchor);resetClock();changeMain(clock().main);changeOther(clock().other);setAnchor(fromYmd(day));showZones(false);
              }}>{t("使用账号时区")}</button>
              {clockError&&<p className="error-text">{clockError}</p>}
            </Modal>}
            <div className="spacer" />
            {!compact && (
              <div className="segmented" role="group" aria-label={t("视图")}>
                <button className={view === "day" ? "on" : ""} aria-pressed={view === "day"} onClick={() => setView("day")} title={t("日（D）")}>{t("日")}</button>
                <button className={view === "week" ? "on" : ""} aria-pressed={view === "week"} onClick={() => setView("week")} title={t("周（W）")}>{t("周")}</button>
                <button className={view === "month" ? "on" : ""} aria-pressed={view === "month"} onClick={() => setView("month")} title={t("月（M）")}>{t("月")}</button>
              </div>
            )}
            {!compact && (
              <div className="cal-actions">
                <button className="icon-btn mobile-only" aria-label={t("更多")} aria-haspopup="menu" onClick={e => more(e.currentTarget)}>
                  {syncing ? <RefreshCw size={17} className="spin" /> : <Ellipsis size={20} />}
                </button>
                <button className="icon-btn desktop-only" title={syncLabel} aria-label={syncLabel} onClick={sync} disabled={syncing || !accounts.length}>
                  <RefreshCw size={16} className={syncing ? "spin" : ""} />
                </button>
                <button className="icon-btn desktop-only" title={t("日历设置")} aria-label={t("日历设置")} onClick={settings}><Settings2 size={17} /></button>
                <button className="icon-btn desktop-only" title={t("快捷键（?）")} aria-label={t("快捷键（?）")} onClick={() => setHelp(true)}><HelpCircle size={17} /></button>
              </div>
            )}
          </div>
          {!!problems.length&&<details className="cal-msg"><summary>{t("请检查日程属性")} · {problems.length}</summary>
            {problems.map(p=><button key={p.id} className="btn sm" onClick={()=>go("/notes/"+encodeURIComponent(p.id))}>{p.path} · {t(p.reason)}</button>)}
          </details>}
          {error && <p className="error-text cal-msg">{error}</p>}
          {accountErrors.map((a) => <p key={a.id} className="error-text cal-msg">{t("「{name}」同步出错：{error}", { name: a.name, error: a.error ?? "" })}</p>)}
          {setup && !accounts.length && !compact && (
            <div className="cal-empty">
              <p>{t("还没有连接日历。连接 iCloud、飞书或 Google 日历后，可以在这里统一查看和修改，助理也能帮你查空档、安排日程。")}</p>
              <button className="btn primary" onClick={() => navigate("/settings#calendar")}>{t("到设置里连接")}</button>
            </div>
          )}
          {(!setup || accounts.length > 0 || dues.length > 0 || taskRange===rangeKey || compact) && (view === "month"
            ? <MonthBoard from={from} days={days} month={civil(anchor).getUTCMonth()} events={shown} calById={calById} dues={dues} today={todayStr} selected={selectedId}
                onOpen={setOpen} onCreate={setOpen} onMenu={eventMenu} onDay={openDay} onDropDue={dropDue} />
            : <Grid from={from} days={days} events={shown} calById={calById} dues={dues} today={todayStr} selected={selectedId}
                onOpen={setOpen} onCreate={setOpen} onMenu={eventMenu} onMove={move} onDropDue={dropDue} onDay={compact ? undefined : openDay} />)}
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
    ["C", t("新建日程")],
    ["D / W / M", t("日 / 周 / 月视图")], ["T", t("回到今天")], ["J / K  ·  → / ←", t("下一段 / 上一段")],
    ["Esc", t("关闭详情")], [t("双击空白时段"), t("新建日程")],
    [t("拖动日程 / 底边"), t("改时间 / 改时长（可以撤销）")],
    [t("右键日程"), t("加入会议、记笔记、回复、删除")], [t("拖待办到全天 / 月历"), t("改到期日")],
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

const DueChip = memo(function DueChip({ t: task, today }: { t: TaskItem; today: string }) {
  const text = plainTask(task.text) || t("（空）");
  return (
    <div className={`cal-chip cal-todo ${task.due! < today ? "late" : ""}`} title={`${t("待办：{text}", { text })}\n${task.path}`} draggable
      onDragStart={(e) => { e.dataTransfer.setData(TASK_MIME, JSON.stringify({ noteId: task.noteId, line: task.line, text })); e.dataTransfer.setData("text/plain", text); }}>
      <input type="checkbox" className="cm-task" checked={task.done} aria-label={t("完成")} onChange={() => void toggleTask(task, toast).catch((x) => toast(errorText(x)))} />
      <button onClick={() => openTask(task)}>{text}</button>
    </div>
  );
});

const hasTask = (e: React.DragEvent) => e.dataTransfer.types.includes(TASK_MIME);

type Drag = { kind: "move" | "resize"; ev: CalEvent; x0: number; y0: number; dx: number; dy: number; col0: number; moved: boolean };

function Grid({ from, days, events, calById, dues, today: todayStr, selected, onOpen, onCreate, onMenu, onMove, onDropDue, onDay }: {
  from: number; days: number; events: CalEvent[]; calById: Map<string, CalCalendar>; dues: TaskItem[]; today: string; selected: string | null;
  onOpen: (e: CalEvent) => void; onCreate?: (slot: NewEvent) => void; onMenu: (ev: React.MouseEvent, e: CalEvent) => void;
  onMove: (e: CalEvent, start: number, end: number) => void; onDropDue: (day: number, raw: string) => void;
  onDay?: (d: number) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(Date.now());
  const [drag, setDrag] = useState<Drag | null>(null);
  const [dropDay, setDropDay] = useState<number | null>(null);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(t); }, []);
  const zone = clock().main;
  const axes = useMemo(() => Array.from({ length: days }, (_, i) => gridDay(addDays(from, i), zone, days > 1)), [from, days, zone]);
  const cols = axes.map(a => a.start);
  const allDay = events.filter(e=>e.allDay);
  const timed = events.filter(e=>!e.allDay);
  const hours = axes[0].minutes / 60;
  const aux=clock().other;
  // 换了日期范围时滚到 7:30，有更早的事件就滚到它前面一点
  const end = addDays(from, days);
  const earliest = Math.min(7.5, ...timed.filter((e) => e.start >= from && e.start < end).map((e) => { return (axes.find(a => a.start <= e.start && a.end > e.start)?.position(e.start) ?? 480) / 60 - 0.5; }));
  // Keep the time ruler at the same screen coordinate when the last few
  // all-day tasks disappear. Release the reserved space on navigation.
  const band=useRef<HTMLDivElement>(null);
  const previousBand=useRef<{from:number;days:number;count:number;height:number} | null>(null);
  useLayoutEffect(()=>{
    const el=band.current, prev=previousBand.current;
    if(!el)return;
    if(!prev || prev.from!==from || prev.days!==days)el.style.minHeight="";
    else if(dues.length<prev.count)el.style.minHeight=prev.height+"px";
    previousBand.current={from,days,count:dues.length,height:el.getBoundingClientRect().height};
  },[from,days,dues,events]);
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

  /// 鼠标位置 → 第几列
  const columnAt = (clientX: number) => {
    const list = body.current ? [...body.current.querySelectorAll<HTMLElement>(".cal-col")] : [];
    let i = list.findIndex((c) => { const r = c.getBoundingClientRect(); return clientX >= r.left && clientX < r.right; });
    if (i < 0) i = clientX < (list[0]?.getBoundingClientRect().left ?? 0) ? 0 : list.length - 1;
    return Math.max(0, i);
  };

  // 拖动：挪日程 / 拉长缩短（只在拖动开始/结束时绑定一次全局监听，避免每像素拆装）
  const dragActive = !!drag;
  const dragRef = useRef(drag);
  dragRef.current = drag;
  const dragHandlersRef = useRef<{ preview: typeof preview; onOpen: typeof onOpen; onMove: typeof onMove }>(null as never);
  useEffect(() => {
    if (!dragActive) return;
    const mv = (e: PointerEvent) => {
      const cur = dragRef.current;
      if (!cur) return;
      const dx = e.clientX - cur.x0, dy = e.clientY - cur.y0;
      setDrag({ ...cur, dx, dy, moved: cur.moved || Math.abs(dx) > 4 || Math.abs(dy) > 4 });
    };
    const up = (e: PointerEvent) => {
      const cur = dragRef.current;
      setDrag(null);
      if (!cur) return;
      const { preview: pv, onOpen: openFn, onMove: moveFn } = dragHandlersRef.current;
      if (!cur.moved) { openFn(cur.ev); return; }
      const p = pv(cur, e.clientX);
      if (p) moveFn(cur.ev, p.start, p.end);
      else toast(t("换时段内请切到日视图调整时间。"));
    };
    const cancel = () => setDrag(null);
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setDrag(null); };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", esc);
    };
  }, [dragActive]);

  /// 拖动中的日程挪到哪里
  const preview = (d: Drag, clientX?: number): { start: number; end: number } | null => {
    if (!d.moved) return null;
    const mins = snap(d.dy);
    const shift = (ms: number, delta: number) => {
      if (days === 1) return ms + mins * 60000;
      if (!delta && !mins) return ms;
      const day = startOfDay(ms);
      const origin = axes.find(a => a.start === day) ?? gridDay(day, zone, true);
      const point = origin.position(ms) + mins;
      const target = addDays(day, delta + Math.floor(point / 1440));
      const axis = axes.find(a => a.start === target) ?? gridDay(target, zone, true);
      const choices = axis.choices(Math.floor((point % 1440 + 1440) % 1440));
      return choices.length === 1 ? choices[0] + ms % 60000 : null;
    };
    if (d.kind === "resize") {
      const end = shift(d.ev.end, 0);
      return end == null ? null : { start: d.ev.start, end: Math.max(d.ev.start + 15 * 60000, end) };
    }
    const col = clientX != null ? columnAt(clientX) : Math.max(0, Math.min(days - 1, d.col0 + Math.round(d.dx / ((body.current?.querySelector<HTMLElement>(".cal-col")?.offsetWidth) || 1))));
    const start = shift(d.ev.start, col - d.col0);
    if (start == null) return null;
    return {start,end:start+d.ev.end-d.ev.start};
  };
  dragHandlersRef.current = { preview, onOpen, onMove };
  const moving = drag ? preview(drag) : null;
  const shownTimed = moving && drag ? timed.map((e) => (e.id === drag.ev.id ? { ...e, ...moving } : e)) : timed;

  const longPressRef = useRef<(() => void) | null>(null);
  useEffect(() => () => { longPressRef.current?.(); }, []);

  const startDrag = (ev: React.PointerEvent, e: CalEvent, kind: "move" | "resize", col: number) => {
    if (ev.button !== 0) return;
    ev.stopPropagation();
    if (!canDrag(e, calById.get(e.calendar))) { if (kind === "move") return; }
    if (ev.pointerType === "touch" && kind === "move") {
      longPressRef.current?.();
      const x0 = ev.clientX, y0 = ev.clientY, pointerId = ev.pointerId;
      let moved = false;
      const cleanup = () => {
        window.clearTimeout(timer);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        if (longPressRef.current === cleanup) longPressRef.current = null;
      };
      const onMove = (me: PointerEvent) => {
        if (me.pointerId !== pointerId) return;
        if (Math.abs(me.clientX - x0) > 8 || Math.abs(me.clientY - y0) > 8) {
          moved = true;
          cleanup();
        }
      };
      const onUp = (ue: PointerEvent) => {
        if (ue.pointerId !== pointerId) return;
        const wasMoved = moved;
        cleanup();
        if (!wasMoved) dragHandlersRef.current.onOpen(e);
      };
      const onCancel = (ce: PointerEvent) => {
        if (ce.pointerId !== pointerId) return;
        cleanup();
      };
      const timer = window.setTimeout(() => {
        cleanup();
        setDrag({ kind, ev: e, x0, y0, dx: 0, dy: 0, col0: col, moved: true });
      }, 350);
      longPressRef.current = cleanup;
      window.addEventListener("pointermove", onMove, { passive: true });
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      return;
    }
    ev.preventDefault();
    setDrag({ kind, ev: e, x0: ev.clientX, y0: ev.clientY, dx: 0, dy: 0, col0: col, moved: false });
  };

  return (
    <div className={`cal-grid ${days === 1 ? "day" : "week"} ${drag ? "dragging" : ""}`}>
      <div className="cal-row cal-days">
        <div className="cal-gutter" />
        {cols.map((d) => {
          const dt = civil(d);
          return (
            <button key={d} className={`cal-dayhead ${d === today ? "today" : ""}`} onClick={() => onDay?.(d)} disabled={!onDay || days === 1} title={onDay && days > 1 ? t("看这一天") : undefined}>
              <span className="wd">{WEEKDAY[dt.getUTCDay()]}</span><span className="dn">{dt.getUTCDate()}</span>
            </button>
          );
        })}
      </div>
      <div ref={band} className="cal-row cal-allday">
        <div className="cal-gutter">{t("全天")}</div>
        {cols.map((d) => {
          const list=allDay.filter(e=>e.startDate&&e.endDate?e.startDate<=ymd(d)&&ymd(d)<e.endDate:e.start<addDays(d,1)&&e.end>d);
          const day = ymd(d);
          return (
            <div key={d} className={`cal-allday-cell ${dropDay === d ? "drop" : ""}`}
              onDoubleClick={(ev) => {
                if (!onCreate || (ev.target as HTMLElement).closest("button, .cal-chip")) return;
                onCreate({ new: true, start: d, end: addDays(d, 1), allDay: true });
              }}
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
      <div className="cal-scroll" ref={scroller} tabIndex={0} role="region" aria-label={t("日程")}>
        <div className="cal-row cal-body" style={{ height: HOUR * hours }} ref={body}>
          <div className="cal-gutter cal-hours">
            {Array.from({ length: Math.ceil(hours) }, (_, h) => <span key={h} title={stamp(from+h*3600000,clock().main)} style={{ top: h * HOUR }}>{fmtHour(days > 1 ? h : Number(hm(from+h*3600000).slice(0,2)))}{aux&&<small style={{display:"block"}}>{stamp(from+h*3600000,aux).slice(11,16)}</small>}</span>)}
          </div>
          {cols.map((d, ci) => {
            const next = addDays(d, 1);
            const list = shownTimed.filter((e) => e.start < next && e.end > d);
            // 分列与渲染共用同一条时间轴。回拨的两个时段可能投影到同一位置。
            const axis = axes[ci];
            const laid = layoutDay(list.map(event => {
              const { top, bottom } = axis.project(event.start, event.end);
              return { event, start: top * 60000, end: bottom * 60000 };
            }));
            const y = (t: number) => axes[ci].position(t) * HOUR / 60;
            return (
              <div key={d} className={`cal-col ${d === today ? "today" : ""}`}
                onDoubleClick={(ev) => {
                  if (!onCreate || (ev.target as HTMLElement).closest(".cal-ev")) return;
                  const rect = ev.currentTarget.getBoundingClientRect();
                  const relY = Math.max(0, ev.clientY - rect.top);
                  const mins = Math.max(0, Math.min(axis.minutes - 60, Math.floor(relY / HOUR) * 60));
                  const choices = axis.choices(mins);
                  const start = choices[0] ?? (d + mins * 60_000);
                  onCreate({ new: true, start, end: start + 3600_000 });
                }}>
                {axes[ci].exceptions.map(slot => <div key={slot.start} className="cal-transition"
                  style={{ top: slot.start * HOUR / 60, height: slot.length * HOUR / 60 }}>
                  {slot.repeated ? t("时刻重复") : t("时刻跳过")}
                </div>)}
                {laid.map(({ item: { event: e, start, end }, col, cols: n }) => {
                  const repeated = axis.exceptions.some(slot => slot.repeated && axis.position(e.start) >= slot.start
                    && axis.position(e.start) < slot.start + slot.length);
                  const fromOffset = stamp(e.start, zone).slice(-6), toOffset = stamp(e.end, zone).slice(-6);
                  const duration = fromOffset !== toOffset ? t("{n} 分钟", { n: Math.round((e.end - e.start) / 60000) }) : "";
                  const offset = duration ? `${duration} · ${hm(e.start)} ${fromOffset} → ${hm(e.end)} ${toOffset}` : repeated ? fromOffset : "";
                  const top = start * HOUR / 3600000, h = Math.max((end - start) * HOUR / 3600000, 18);
                  const orig = events.find((x) => x.id === e.id)!;
                  const cal = calById.get(e.calendar);
                  const draggable = canDrag(orig, cal);
                  const isDragging = drag && drag.ev.id === e.id && drag.moved;
                  const cls = ["cal-ev", e.selfStatus === "DECLINED" ? "declined" : "", e.selfStatus === "NEEDS-ACTION" ? "pending" : "", e.transparent ? "free" : "", h < 34 ? "short" : "",
                    selected === e.id ? "selected" : "", isDragging ? "moving" : "", draggable ? "draggable" : ""].join(" ");
                  return (
                    <div key={e.id} role="button" tabIndex={0} className={cls} title={offset ? e.title + (duration ? " · " : " UTC") + offset : undefined}
                      onPointerDown={(ev) => draggable ? startDrag(ev, orig, "move", ci) : ev.stopPropagation()}
                      onClick={() => { if (!draggable) onOpen(orig); }}
                      onKeyDown={(ev) => { if (ev.key === "Enter") onOpen(orig); }}
                      onContextMenu={(ev) => onMenu(ev, orig)}
                      style={{ top, height: h - 2, left: `calc(${(col / n) * 100}% + 1px)`, width: `calc(${100 / n}% - 3px)`, "--c": colorOf(cal) } as React.CSSProperties}>
                      <span className="t">{offset && <small>{offset} </small>}{e.title || t("（无标题）")}</span>
                      <span className="m">{isDragging ? `${fmtTime(e.start)}–${fmtTime(e.end)}` : orig.start < d ? t("续 · 至 {end}", { end: fmtTime(Math.min(orig.end, next)) }) : fmtTime(orig.start)}{e.location ? ` · ${e.location}` : ""}</span>
                      {draggable && <span className="cal-resize" onPointerDown={(ev) => startDrag(ev, orig, "resize", ci)} aria-hidden />}
                    </div>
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

// MARK: 月视图

/// 铺满的月历（同 Google 日历）：格子里列出日程和到期待办，放不下的显示「还有 N 项」（点了进那一天）；
/// 点日期进日视图，待办拖进格子改到期日
function MonthBoard({ from, days, month, events, calById, dues, today, selected, onOpen, onCreate, onMenu, onDay, onDropDue }: {
  from: number; days: number; month: number; events: CalEvent[]; calById: Map<string, CalCalendar>; dues: TaskItem[]; today: string; selected: string | null;
  onOpen: (e: CalEvent) => void; onCreate?: (slot: NewEvent) => void; onMenu: (ev: React.MouseEvent, e: CalEvent) => void; onDay: (d: number) => void;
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
          const other = civil(d).getUTCMonth() !== month;
          return (
            <div key={d} className={`cal-mcell ${other ? "other" : ""} ${d === todayTs ? "today" : ""} ${drop === d ? "drop" : ""}`}
              onDoubleClick={(ev) => {
                if (!onCreate || (ev.target as HTMLElement).closest("button, .cal-chip")) return;
                let start: number;
                try { start = wall(day, "09:00", clock().main); } catch { start = d + 9 * 3600_000; }
                onCreate({ new: true, start, end: start + 3600_000 });
              }}
              onDragOver={(e) => { if (hasTask(e)) { e.preventDefault(); setDrop(d); } }} onDragLeave={() => setDrop(null)}
              onDrop={(e) => { setDrop(null); const raw = e.dataTransfer.getData(TASK_MIME); if (raw) { e.preventDefault(); onDropDue(d, raw); } }}>
              <button className="cal-mday" onClick={() => onDay(d)} title={t("看这一天")}>{civil(d).getUTCDate() === 1 ? fmtMonthShort(d) + " " : ""}{civil(d).getUTCDate()}</button>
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

type Draft = { tzid?:string;endTzid?:string;first?:number;last?:number;rrule?:string;reminder?:number|null; title: string; allDay: boolean; date: string; endDate: string; start: string; end: string; location: string; description: string; calendar: string };

function draftOf(v: CalEvent | NewEvent, defCal: string): Draft {
  if ("new" in v) {
    const end = v.end > v.start ? v.end : v.start + 3600_000;
    const d: Draft = { title: v.title ?? "", allDay: !!v.allDay, date: ymd(v.start), endDate: ymd(v.allDay ? addDays(end, -1) : end), start: hm(v.start), end: hm(end), location: "", description: "", calendar: defCal };
    return v.fill ? applyDraft(d, v.fill) : d;
  }
  const a=stamp(v.start,v.tzid||clock().main),b=stamp(v.end,v.endTzid||clock().main);
  const lastDay = v.allDay && v.endDate ? addDays(fromYmd(v.endDate), -1) : v.end;
  return {
    title: v.title, allDay: v.allDay, date: v.startDate ?? a.slice(0,10), endDate: v.allDay?ymd(lastDay):b.slice(0,10), start:a.slice(11,16),end:b.slice(11,16),tzid:v.tzid,endTzid:v.endTzid,first:v.start,last:v.end,rrule:v.rrule,reminder:v.reminder,
    location: v.location, description: v.description, calendar: v.calendar,
  };
}

const REPEATS:[string,string][]=[["","不重复"],["FREQ=DAILY","每天"],["FREQ=WEEKLY","每周"],["FREQ=MONTHLY","每月"],["FREQ=YEARLY","每年"],["FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR","工作日"]];
/// 详情里写的重复方式；表单选不出来的规则只说「重复日程」
function repeatName(rule:string){
  const known=REPEATS.find(([r])=>r&&r===rule);
  return known?t("重复：{rule}",{rule:t(known[1])}):t("重复日程");
}

/// 改开始日期或开始时间时，结束跟着挪，时长不变（原来的起止不合法时不动结束）
function shiftEnd(d:Draft,p:{date?:string;start?:string}):Partial<Draft>{
  const stampOf=(day:string,time:string)=>Date.parse(`${day}T${time||"00:00"}:00Z`);
  const a=stampOf(d.date,d.start),b=stampOf(d.endDate,d.end),next=stampOf(p.date??d.date,p.start??d.start);
  if(![a,b,next].every(Number.isFinite)||b<=a)return p;
  const end=new Date(next+(b-a)).toISOString();
  return {...p,endDate:end.slice(0,10),end:end.slice(11,16),first:undefined,last:undefined};
}

function inputOf(d: Draft): EventInput | string {
  if (!d.title.trim()) return t("请填写标题");
  if (d.allDay) {
    if (d.endDate < d.date) return t("结束日期要不早于开始日期");
    return { title: d.title.trim(), allDay: true, startDate: d.date, endDate: ymd(addDays(fromYmd(d.endDate), 1)), location: d.location, description: d.description };
  }
  try{
    const tzid=d.tzid??clock().main,endTzid=d.endTzid??tzid;
    const start=wall(d.date,d.start,tzid,d.first),end=wall(d.endDate,d.end,endTzid,d.last);
    if(end<=start)return t("结束时间要晚于开始时间");
    return {title:d.title.trim(),start,end,location:d.location,description:d.description,tzid,endTzid};
  }catch(e){return errorText(e)}
}

/// 把助理的结果填进表单（参与人写进备注，这里没有邀请字段）
function applyDraft(d: Draft, x: EventDraft): Draft {
  const people = x.attendees.length ? t("参与人：{names}", { names: x.attendees.join("、") }) : "";
  const description = [x.description.trim(), people].filter(Boolean).join("\n");
  const base = { ...d, title: x.title || d.title, location: x.location || d.location, description: description || d.description };
  if (x.allDay && x.startDate && x.endDate) {
    return { ...base, allDay: true, date: x.startDate, endDate: ymd(addDays(fromYmd(x.endDate), -1)) };
  }
  if(x.start!=null&&x.end!=null){
    const z=x.tzid??clock().main,a=stamp(x.start,z),b=stamp(x.end,z);
    return {...base,tzid:z,endTzid:z,allDay:false,date:a.slice(0,10),endDate:b.slice(0,10),start:a.slice(11,16),end:b.slice(11,16),first:x.start,last:x.end};
  }
  return base;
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

export function newEventFromDraft(fill: EventDraft): NewEvent {
  const start = fill.start ?? (fill.startDate ? fromYmd(fill.startDate) : startOfDay(Date.now()) + 9 * 3600_000);
  const end = fill.end ?? (fill.endDate ? fromYmd(fill.endDate) : start + 3600_000);
  return { new: true, start, end, allDay: fill.allDay, fill };
}

export function EventDialog({ value, setup, panel, onClose, onDone,beforeCreate }: {
  beforeCreate?:(s:{start:number;end:number})=>Promise<void>;
  value: CalEvent | NewEvent;
  setup: CalSetup; panel?: boolean; onClose: () => void; onDone: (msg?: string) => void;
}) {
  const [,go]=useLocation();
  const isNew = "new" in value;
  const ev = isNew ? null : value;
  const writable = setup.calendars.filter(eventTarget);
  const defCal = setup.agentCalendar && writable.some((c) => c.id === setup.agentCalendar) ? setup.agentCalendar : setup.prefs.agentCalendar?"":writable[0]?.id ?? "";
  const taskLink=useRef<string|null>(null);
  const [requestId] = useState(() => crypto.randomUUID());
  const submittedTarget = useRef<string | null>(null);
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
  const timeChanged = !!ev && (() => { const o = draftOf(ev, ""); return o.allDay !== draft.allDay || o.date !== draft.date || o.endDate !== draft.endDate || (!draft.allDay && (o.start !== draft.start || o.end !== draft.end || o.tzid!==draft.tzid || o.endTzid!==draft.endTzid || o.first!==draft.first || o.last!==draft.last)); })();
  const set = (p: Partial<Draft>) => setDraft((d) => ({ ...d, ...p }));

  const run = async (f: () => Promise<unknown>, msg?: string) => {
    setBusy(true); setError(null);
    try { await f(); onDone(msg); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };

  const save = () => {
    const input = inputOf(draft);
    if(!draft.calendar){setError(t("请选择日历"));return}
    if (typeof input === "string") { setError(input); return; }
    if (isNew && submittedTarget.current && submittedTarget.current !== draft.calendar) {
      setError(t("写入目标已变化，请先核对原日历"));
      return;
    }
    if (isNew) Object.assign(input, { requestId });
    if (draft.calendar === "internal") Object.assign(input, { rrule: draft.rrule, reminder: draft.reminder });
    if(isNew){void run(async()=>{
      if(beforeCreate)await beforeCreate({start:input.start??fromYmd(input.startDate!),end:input.end??fromYmd(input.endDate!)});
      if(value.task&&draft.calendar==="internal"){
        const task=value.task;
        const block=taskLink.current??task.blockId??await organizeTask(task,{});
        taskLink.current=block;
        input.taskRef=task.noteId+"#^"+block;
      }
      submittedTarget.current = draft.calendar;
      return CalAPI.create(draft.calendar,input);
    });return}
    // 时间没变就只发其他字段（避免把这一次挪成例外）
    const send: EventInput = timeChanged ? input : { title: input.title, location: input.location, description: input.description };
    if(draft.calendar==="internal")Object.assign(send,{rrule:draft.rrule,reminder:draft.reminder});
    if (ev!.recurring || (hasGuests && account?.kind === "google")) { setAsk({ kind: "save", input: send }); return; }
    void run(() => CalAPI.update(ev!.id, send, "single", false));
  };

  const del = async () => {
    if (ev!.recurring || (hasGuests && account?.kind === "google")) { setAsk({ kind: "delete" }); return; }
    if (await confirm.ask(t("删除「{title}」？", { title: ev!.title || t("无标题") }), { body: t("会从「{calendar}」里删除。", { calendar: cal?.name ?? "" }), confirm: t("删除"), danger: true })) void run(() => CalAPI.remove(ev!.id, "single", false));
  };

  const when = ev && (ev.allDay
    ? t("{date}（全天）", { date: `${fmtDay(fromYmd(ev.startDate!))}${ev.endDate && ev.endDate !== ymd(addDays(fromYmd(ev.startDate!), 1)) ? ` – ${fmtDay(addDays(fromYmd(ev.endDate), -1))}` : ""}` })
    : `${fmtDay(ev.start)} ${fmtTime(ev.start)} – ${startOfDay(ev.end)===startOfDay(ev.start)?"":fmtDay(ev.end)+" "}${fmtTime(ev.end)}`);

  if (ask && ev) {
    const series = (s: Scope) => ask.kind === "save" ? CalAPI.update(ev.id, ask.input!, s, notify) : CalAPI.remove(ev.id, s, notify);
    return (
      <Modal title={ask.kind === "save" ? t("保存修改") : t("删除日程")} onClose={() => setAsk(null)} actions={<>
        <button className="btn ghost" onClick={() => setAsk(null)} disabled={busy}>{t("取消")}</button>
        {ev.recurring && !(ask.kind === "save" && timeChanged) && (
          <button className={`btn ${ask.kind === "delete" ? "danger" : ""}`} disabled={busy} onClick={() => run(() => series("series"))}>{ask.kind === "save" ? t("整个系列") : t("删除整个系列")}</button>
        )}
        <button className={`btn ${ask.kind === "delete" ? "danger" : "primary"}`} disabled={busy} onClick={() => run(() => series("single"))}>
          {ev.recurring ? (ask.kind === "save" ? t("只改这一次") : t("只删这一次")) : ask.kind === "save" ? t("保存") : t("删除")}
        </button>
      </>}>
        {ev.recurring && <p className="cal-hint">{ask.kind === "save" && timeChanged
          ? draft.calendar === "internal"
            ? t("内置日程改时间只会改这一次。要从另一天开始重复，请新建系列。")
            : t("这是重复日程。改时间只能改这一次；要改整个系列的时间，请在原来的日历 App 里改。")
          : ask.kind === "save" ? t("这是重复日程。要改哪些？") : t("这是重复日程。要删哪些？")}</p>}
        {hasGuests && account?.kind === "google" && (
          <label className="cal-check"><input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} />{t("通知参与者（{n} 人）", { n: ev.attendees.length - 1 })}</label>
        )}
        {error && <p className="error-text">{t(error)}</p>}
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
          {ev.calendar==="eventkit"&&<p>Apple Calendar · {t("请在系统日历中编辑")}</p>}
          {ev.noteId&&<button className="btn sm" onClick={()=>go("/notes/"+ev.noteId)}>{t("打开所在笔记")}</button>}
          {ev.taskRef&&<button className="btn sm" onClick={()=>{
            const [nid, sub] = ev.taskRef!.split("#");
            if (sub) setPendingSub(nid, sub);
            go("/notes/" + nid);
          }}>{t("待办")}</button>}
          {!ev.allDay&&ev.tzid&&zonesShown(ev.tzid,ev.endTzid??ev.tzid).map(z=><p className="cal-hint" key={z}>{intervalText(ev.start,ev.end,z)}</p>)}
          <div className="cal-meta"><i style={{ background: colorOf(cal) }} />{cal?.name}{account && account.name !== cal?.name ? ` · ${account.name}` : ""}</div>
          {ev.location && <div className="cal-meta"><MapPin size={14} />{ev.location}</div>}
          <EventMeetingLinks event={ev} calendar={cal} />
          {ev.recurring && <div className="cal-meta"><Repeat size={14} />{ev.rrule?repeatName(ev.rrule):t("重复日程")}</div>}
          {ev.reminder!=null&&<div className="cal-meta"><Bell size={14} />{ev.reminder?t("提前 {n} 分钟提醒",{n:ev.reminder}):t("开始时提醒")}</div>}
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

  // 起止时间不对时，时间下面已经写了原因，底部不再写第二遍
  const live = draft.allDay ? null : inputOf({ ...draft, title: "-" });
  const shownAbove = typeof live === "string" ? live : null;
  return (
    <Frame panel={panel} title={isNew ? t("新建日程") : t("编辑日程")} onClose={onClose} actions={<>
      <button className="btn ghost" onClick={isNew ? onClose : () => setEditing(false)} disabled={busy}>{t("取消")}</button>
      <button className="btn primary" onClick={save} disabled={busy}>{busy ? t("保存中…") : t("保存")}</button>
    </>}>
      {isNew && "fill" in value && value.fill?.note && <p className="cal-hint">{value.fill.note}</p>}
      <label className="field"><span>{t("标题")}</span><input className="input" autoFocus={!isNew} value={draft.title} onChange={(e) => { set({ title: e.target.value }); if (error === t("请填写标题")) setError(null); }} onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && save()} aria-invalid={error===t("请填写标题")||undefined} aria-describedby={error===t("请填写标题")?"cal-title-error":undefined} /></label>
      {error===t("请填写标题")&&<p className="error-text" id="cal-title-error">{error}</p>}
      <label className="cal-check"><input type="checkbox" checked={draft.allDay} onChange={(e) => set({ allDay: e.target.checked })} />{t("全天")}</label>
      {draft.allDay ? (
        <div className="cal-times">
          <label className="field"><span>{t("开始日期")}</span><input className="input" type="date" value={draft.date} onChange={(e) => set({ date: e.target.value, endDate: e.target.value > draft.endDate ? e.target.value : draft.endDate })} /></label>
          <label className="field"><span>{t("结束日期")}</span><input className="input" type="date" value={draft.endDate} min={draft.date} onChange={(e) => set({ endDate: e.target.value })} /></label>
        </div>
      ) : (
        <div className="cal-times">
          <label className="field"><span>{t("开始日期")}</span><input className="input" type="date" value={draft.date} onChange={e=>set(shiftEnd(draft,{date:e.target.value}))}/></label>
          <label className="field"><span>{t("开始")}</span><input className="input" type="time" value={draft.start} onChange={e=>set(shiftEnd(draft,{start:e.target.value}))}/></label>
          <label className="field"><span>{t("结束日期")}</span><input className="input" type="date" value={draft.endDate} onChange={e=>set({endDate:e.target.value})}/></label>
          <label className="field"><span>{t("结束")}</span><input className="input" type="time" value={draft.end} onChange={e=>set({end:e.target.value})}/></label>
        </div>
      )}
      {!draft.allDay&&<EventZones draft={draft} set={set}/>}
      {draft.calendar==="internal"&&<>
        {!ev?.recurring&&<label className="field"><span>{t("重复")}</span><select className="select" value={draft.rrule||""} onChange={e=>set({rrule:e.target.value})}>
          {REPEATS.map(([rule,name])=><option key={rule} value={rule}>{t(name)}</option>)}
        </select></label>}
        <label className="field"><span>{t("提前提醒（分钟）")}</span><input className="input" type="number" min={0} max={10080} value={draft.reminder??""} onChange={e=>set({reminder:e.target.value===""?null:Number(e.target.value)})}/></label>
        {draft.reminder!=null&&!auth.localLibrary&&(setup.devices?.length?<p className="cal-hint">{t("提醒由连接的系统日历发出")}</p>:!setup.prefs.planAlerts&&<p className="cal-hint">{t("推送提醒未开启，可在日历设置中开启")}</p>)}
      </>}
      {ev?.recurring && timeChanged && <p className="cal-hint">{t("改时间只会改这一次。")}</p>}
      <label className="field"><span>{t("地点")}</span><input className="input" value={draft.location} onChange={(e) => set({ location: e.target.value })} /></label>
      <label className="field"><span>{t("备注")}</span><textarea className="textarea" rows={3} value={draft.description} onChange={(e) => set({ description: e.target.value })} /></label>
      {isNew && (
        <label className="field"><span>{t("日历")}</span>
          <select className="select" value={draft.calendar} onChange={(e) => set({ calendar: e.target.value })}>
            {!draft.calendar&&<option value="">{t("请选择日历")}</option>}
            {writable.map((c) => { const account = setup.accounts.find((a) => a.id === c.account)?.name; return <option key={c.id} value={c.id}>{account && account !== c.name ? t("{calendar}（{account}）", { calendar: c.name, account }) : c.name}</option>; })}
          </select>
        </label>
      )}
      {error && error!==t("请填写标题") && error!==shownAbove && <p className="error-text">{error}</p>}
    </Frame>
  );
}

/// 表单下面按时区各写一行起止时间。只有一个时区、而且就是当前时区时不写：上面的日期和时间已经说清楚了
function zonesShown(a:string,b:string){
  const list=[...new Set([a,b,clock().main,clock().other])].filter(Boolean) as string[];
  return list.length<2?[]:list;
}

function EventZones({draft:d,set}:{draft:Draft;set:(p:Partial<Draft>)=>void}){
  const a=d.tzid??clock().main,b=d.endTzid??a;
  const [locked,lock]=useState(false);
  const change=(z:string,last:boolean)=>{
    const input=inputOf({...d,title:"-"});
    const patch:Partial<Draft>=last?{endTzid:z}:{tzid:z,endTzid:a===b?z:b};
    if(locked&&typeof input!=="string"){
      try{
        const x=stamp(input.start!,patch.tzid??a),y=stamp(input.end!,patch.endTzid??b);
        Object.assign(patch,{date:x.slice(0,10),start:x.slice(11,16),endDate:y.slice(0,10),end:y.slice(11,16),first:input.start,last:input.end});
      }catch{return}
    }
    set(patch);
  };
  const choice=(last:boolean)=>{
    try{
      const z=last?b:a,values=wallChoices(last?d.endDate:d.date,last?d.end:d.start,z);
      if(values.length<2)return null;
      return <select className="select" value={(last?d.last:d.first)??""} onChange={e=>set(last?{last:+e.target.value}:{first:+e.target.value})}>
        <option value="">{t("选择偏移量")}</option>{values.map(v=><option key={v} value={v}>{stamp(v,z)}</option>)}
      </select>;
    }catch{return null}
  };
  const x=inputOf({...d,title:"-"});
  return <>
    <details open={a!==clock().main||a!==b}>
      <summary>{t("时区")} · {a}</summary>
      <label className="cal-check"><input type="checkbox" checked={locked} onChange={e=>lock(e.target.checked)}/>{t("切换时区时保持实际时刻")}</label>
      <ZonePicker label={t("开始")} value={a} change={z=>change(z,false)}/>
      <ZonePicker label={t("结束")} value={b} change={z=>change(z,true)}/>
    </details>
    {choice(false)}{choice(true)}
    {typeof x==="string"?<p className="error-text">{x}</p>:zonesShown(a,b).map(z=><p className="cal-hint" key={z}>{intervalText(x.start!,x.end!,z)}</p>)}
  </>;
}
