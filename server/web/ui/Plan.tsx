import {Planner} from "./Planner";
// 「计划」：今天（默认）/ 日历 / 待办 / 邮件。
// 今天：左边是今天和之后 7 天的日程（会议点「记笔记」开始会议记录，「临时会议」不在日历里），右边是已过期、今天、明天的待办和今天完成的；
// 日历：周 / 日视图（Calendar.tsx）；待办和邮件分别按 已过期 / 今天 / 明天 / 7 天内 / 以后 / 无日期 汇总。
// 待办和日程以前在笔记页侧栏，现在都在这里；笔记里的 ```tasks / ```calendar 查询块照旧。
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { ArrowUp, CalendarDays, CircleCheck, ChevronRight, ExternalLink, Mail, ListTodo, Loader2, Sparkles, Sun } from "lucide-react";
import { GROUP_LABEL, compareTasks, stripInternalTaskTokens, taskGroup, type TaskGroup } from "../../src/notes/todo";
import { plainTask, useTodoSync, type TaskItem } from "../lib/todo";
import { AgendaPanel } from "./notes/Meeting";
import { TaskRow, TodoPanel, TodoRetry, taskKey, useTaskKeys } from "./notes/Todos";
import { setPendingLine } from "./notes/Templates";
import { NotesAPI, baseName, useNotes, type NoteMeta } from "../lib/notes";
import { usePlanCapture } from "./PlanCapture";
import { CalendarPage } from "./Calendar";
import { Markdown } from "../markdown/Markdown";
import { pathKey, splitFrontmatter } from "../../src/notes/paths";
import { mailTaskTarget } from "../../src/notes/mailTasks";
import { AgentPanel } from "./AgentPanel";
import { TopBar, errorText } from "./common";
import { t } from "../lib/i18n";

export type PlanView = "today" | "calendar" | "todo" | "mail";
const VIEWS: { key: PlanView; href: string; label: string; icon: typeof Sun }[] = [
  { key: "today", href: "/plan", label: t("今天"), icon: Sun },
  { key: "calendar", href: "/plan/calendar", label: t("日历"), icon: CalendarDays },
  { key: "todo", href: "/plan/todo", label: t("待办"), icon: ListTodo },
  { key: "mail", href: "/plan/mail", label: t("邮件"), icon: Mail },
];

// A deleted detail must never resolve to an unrelated note with the same basename.
function mailNote(target: string, notes: Record<string,NoteMeta>) {
  const path = pathKey(target);
  return Object.values(notes).find(n => n.kind === "md" && [path, path+".md"].includes(pathKey(n.path)));
}

export function openTask(navigate: (to: string) => void, task: TaskItem) {
  const detail = mailTaskTarget(task.path, task.text);
  if (detail && !useNotes.getState().loaded) {
    // 笔记列表还没拉下来（很少见）：拉完再打开
    const fallback = () => { setPendingLine(task.noteId, task.line); navigate(`/notes/${task.noteId}`); };
    void useNotes.getState().refresh().then(() => (useNotes.getState().loaded ? openTask(navigate, task) : fallback()), fallback);
    return;
  }
  if (detail) {
    const note = mailNote(detail, useNotes.getState().notes);
    if (note) { navigate(`/notes/${note.id}`); return; }
  }
  setPendingLine(task.noteId, task.line);
  navigate(`/notes/${task.noteId}`);
}

export function PlanPage({ view, menu }: { view: PlanView; menu: ReactNode }) {
  const tabs = (
    <nav className="plan-tabs" aria-label={t("计划")}>
      {VIEWS.map(({ key, href, label, icon: Icon }) => (
        <Link key={key} href={href} aria-label={label} aria-current={view === key ? "page" : undefined} className={view === key ? "active" : ""}><Icon size={14} /><span>{label}</span></Link>
      ))}
    </nav>
  );
  return (
    <>
      {/* 宽屏侧栏里已经有这四项，顶栏只写当前页的名字；窄屏没有侧栏，才用分段切换 */}
      <TopBar menu={menu} title={<><span className="plan-title">{VIEWS.find((v) => v.key === view)?.label}</span>{tabs}</>}><PlanInput /></TopBar>
      {view === "calendar" ? <CalendarPage /> : (
        <div className="page plan-page">
          {view === "today" ? <PlanToday /> : <PlanTodo key={view} mail={view === "mail"} />}
        </div>
      )}
    </>
  );
}

function PlanInput() {
  const [text, setText] = useState("");
  const body = text.trim();
  const {busy, schedule, dialogs} = usePlanCapture(() => ({body}), () => setText(""));
  return (
    <>
      <form className="todo-add plan-input" aria-busy={busy} onSubmit={e => {
        e.preventDefault();
        if (body && !busy) void schedule();
      }}>
        {!body && <Sparkles size={16} aria-hidden />}
        <input className="todo-add-input" value={text} disabled={busy} enterKeyHint="send"
          aria-label={t("新建待办或日程")} placeholder={t("添加待办或日程…")}
          onChange={e => setText(e.target.value)}
          onKeyDown={e => {
            if (e.key === "Escape") e.currentTarget.blur();
            if (e.key === "Enter" && (e.nativeEvent.isComposing || e.keyCode === 229)) e.preventDefault();
          }} />
        {body && <button type="submit" disabled={busy} aria-label={t("添加到计划")} title={t("添加到计划")}>
          {busy ? <Loader2 size={16} className="spin" /> : <ArrowUp size={17} />}
        </button>}
      </form>
      {dialogs}
    </>
  );
}

/// 今天：左边今天的时间网格和之后几天的日程，右边近期待办（参考 Sunsama、Notion Calendar）
function PlanToday() {
  const [, navigate] = useLocation();
  return (
    <div className="plan-today">
      <section className="plan-col plan-timeline">
        <CalendarPage compact />
        <h2 className="plan-h">{t("之后几天")}</h2>
        <AgendaPanel skipToday />
      </section>
      <section className="plan-col">
        <div className="plan-todo-head">
          <h2 className="plan-h">{t("待办")}</h2>
          <Planner open={task=>openTask(navigate,task)}/>
          <Link href="/plan/todo" className="plan-more">{t("全部待办")}<ChevronRight size={13} /></Link>
        </div>
        <SoonTodos onOpen={(task) => openTask(navigate, task)} />
      </section>
    </div>
  );
}

/// 已过期、今天、明天的待办和今天完成的；键盘可以上下选、勾掉、改期
function SoonTodos({ onOpen }: { onOpen: (t: TaskItem) => void }) {
  const { tasks, today, loaded, error } = useTodoSync();
  const { groups, doneToday, later } = useMemo(() => {
    const g = new Map<TaskGroup, TaskItem[]>();
    let later = 0;
    for (const t of tasks) {
      const k = taskGroup(t, today);
      if (!k) continue;
      if (k !== "overdue" && k !== "today" && k !== "tomorrow") { later++; continue; }
      const list = g.get(k);
      if (list) list.push(t); else g.set(k, [t]);
    }
    for (const list of g.values()) list.sort(compareTasks);
    return { groups: g, later, doneToday: tasks.filter((t) => t.done && t.doneDate === today) };
  }, [tasks, today]);
  const order = (["overdue", "today", "tomorrow"] as const).filter((k) => groups.has(k));
  const visible = useMemo(() => [...order.flatMap((k) => groups.get(k)!), ...doneToday], [groups, doneToday]);
  const keys = useTaskKeys(visible, onOpen, today);
  if (!loaded && error) return <TodoRetry error={error} />;
  if (!loaded) return <div className="empty">{t("正在载入待办…")}</div>;
  const section = (k: string, label: string, list: TaskItem[]) => (
    <div key={k} className={`todo-group ${k}`}>
      <div className="todo-group-head"><span>{label}</span><small>{list.length}</small></div>
      {list.map((task) => <TaskRow key={taskKey(task)} t={task} today={today} onOpen={onOpen} selected={keys.sel === taskKey(task)} onSelect={keys.setSel} onToggle={keys.sel === taskKey(task) ? keys.advance : undefined} />)}
    </div>
  );
  return (
    <div className="todo-panel" tabIndex={0} onKeyDown={keys.onKeyDown} aria-label={t("待办")}>
      {error && <TodoRetry error={error} />}
      {groups.size === 0 && !error && <div className="plan-clear">
        <CircleCheck size={21} aria-hidden="true" />
        <div>
          <strong>{t("今天和明天暂无待办")}</strong>
          <p>{later > 0 ? t("之后还有 {n} 条", { n: later }) : t("在上方输入「今天交报价单」添加待办。")}</p>
        </div>
      </div>}
      {order.map((k) => section(k, t(GROUP_LABEL[k]), groups.get(k)!))}
      {doneToday.length > 0 && section("done", t("今天完成"), doneToday)}
      {groups.size > 0 && later > 0 && <p className="todo-hidden">{t("之后还有 {n} 条", { n: later })}</p>}
      <p className="todo-keys desktop-only">{t("↑↓ 选择 · X 完成 · T 今天 · M 明天 · 回车打开")}</p>
    </div>
  );
}

function PlanTodo({mail}: {mail:boolean}) {
  const [, navigate] = useLocation();
  const hostRef = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(() => matchMedia("(min-width: 960px)").matches);
  const [task, select] = useState<TaskItem>();
  useEffect(() => {
    const el = hostRef.current;
    if (!el || typeof ResizeObserver === "undefined") {
      const media = matchMedia("(min-width: 960px)");
      const changed = () => setWide(media.matches);
      media.addEventListener("change", changed);
      return () => media.removeEventListener("change", changed);
    }
    const update = () => {
      const w = el.clientWidth;
      if (w > 0) setWide(w >= 760);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const open = useCallback((item: TaskItem) => openTask(navigate, item),[navigate]);
  return (
    <div ref={hostRef} className={wide && task ? "plan-split" : "plan-single"}>
      <TodoPanel mail={mail} onSelection={wide ? select : undefined} onOpen={wide ? select : open} />
      {wide && task && <PlanDetail task={task} open={open} />}
    </div>
  );
}

function PlanDetail({task, open}: {task: TaskItem; open: (task:TaskItem)=>void}) {
  const notes = useNotes(s => s.notes);
  const loaded = useNotes(s => s.loaded);
  const [assistant, show] = useState(false);
  const target = mailTaskTarget(task.path,task.text);
  const note = useMemo(() => {
    if (!target) return notes[task.noteId];
    return mailNote(target, notes);
  },[notes, target, task.noteId]);
  const [body, setBody] = useState<{id:string; text:string; error?:string}>();
  useEffect(() => {
    if (!loaded) void useNotes.getState().refresh();
  }, [loaded]);
  useEffect(() => {
    if (!note) return;
    let live = true;
    const id = note.id;
    void NotesAPI.read(id).then(({content}) => {
      if (live) setBody({id,text:splitFrontmatter(content ?? "")[1]});
    }, e => { if (live) setBody({id,text:"",error:errorText(e)}); });
    return () => {live = false;};
  },[note?.id,note?.rev]);
  const selection = target ? "" : plainTask(task.text);
  return <section className="plan-detail">
    <header>
      <button className="plan-source" onClick={() => open(task)} title={t("打开所在笔记")}>
        <ExternalLink size={15}/><span>{baseName(note?.path ?? task.path)}</span>
      </button>
      {note && <button className="btn sm" aria-expanded={assistant} onClick={()=>show(!assistant)}>
        <Sparkles size={14}/>{t("助理")}
      </button>}
    </header>
    <div key={taskKey(task)} className="plan-reading">
      {selection && <h2>{selection}</h2>}
      {!note && loaded ? <p className="muted">{t("邮件详情已删除或不可用")}</p>
        : !note || body?.id !== note.id ? <Loader2 className="spin" size={16}/>
        : body.error ? <p role="alert">{body.error}</p> : <Markdown text={stripInternalTaskTokens(body.text)}/>}
    </div>
    {assistant && note && <AgentPanel key={taskKey(task)+":"+note.id}
      subject={{kind:"note",id:note.id,path:note.path,title:baseName(note.path)}}
      selection={selection} onClose={()=>show(false)} />}
  </section>;
}
