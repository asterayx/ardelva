// 「计划」：今天（默认）/ 日历 / 待办。
// 今天：左边是今天和之后 7 天的日程（会议点「记笔记」开始会议记录，「临时会议」不在日历里），右边是已过期、今天、明天的待办和今天完成的；
// 日历：周 / 日视图（Calendar.tsx）；待办：全部笔记的待办按 已过期 / 今天 / 明天 / 7 天内 / 以后 / 无日期 汇总。
// 待办和日程以前在笔记页侧栏，现在都在这里；笔记里的 ```tasks / ```calendar 查询块照旧。
import { useMemo, useState, type ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { ArrowUp, CalendarDays, CircleCheck, ChevronRight, ListTodo, Loader2, Sparkles, Sun } from "lucide-react";
import { GROUP_LABEL, compareTasks, taskGroup, type TaskGroup } from "../../src/notes/todo";
import { useTodoSync, type TaskItem } from "../lib/todo";
import { AgendaPanel } from "./notes/Meeting";
import { TaskRow, TodoPanel, TodoRetry, taskKey, useTaskKeys } from "./notes/Todos";
import { setPendingLine } from "./notes/Templates";
import { parseLinks, resolveLink, useNotes } from "../lib/notes";
import { usePlanCapture } from "./PlanCapture";
import { CalendarPage } from "./Calendar";
import { TopBar } from "./common";
import { t } from "../lib/i18n";

export type PlanView = "today" | "calendar" | "todo";
const VIEWS: { key: PlanView; href: string; label: string; icon: typeof Sun }[] = [
  { key: "today", href: "/plan", label: t("今天"), icon: Sun },
  { key: "calendar", href: "/plan/calendar", label: t("日历"), icon: CalendarDays },
  { key: "todo", href: "/plan/todo", label: t("待办"), icon: ListTodo },
];

/// 打开待办：带「详情」链接的（邮件待办）直接打开详情页；其余打开待办所在的笔记，光标放到那一行
export function openTask(navigate: (to: string) => void, task: TaskItem) {
  if (task.mailDetailId) return navigate("/plan/mail/" + encodeURIComponent(task.mailDetailId));
  const detail = parseLinks(task.text).find((l) => ["详情", "details"].includes(l.alias?.trim().toLowerCase() ?? ""));
  if (detail && !useNotes.getState().loaded) {
    // 笔记列表还没拉下来（很少见）：拉完再打开
    const fallback = () => { setPendingLine(task.noteId, task.line); navigate(`/notes/${task.noteId}`); };
    void useNotes.getState().refresh().then(() => (useNotes.getState().loaded ? openTask(navigate, task) : fallback()), fallback);
    return;
  }
  if (detail) {
    const md = Object.values(useNotes.getState().notes).filter((n) => n.kind === "md");
    const hit = resolveLink(detail.target, md.map((n) => n.path), task.path);
    const note = hit ? md.find((n) => n.path === hit) : undefined;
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
      <TopBar menu={menu} title={tabs}><PlanInput /></TopBar>
      {view === "calendar" ? <CalendarPage /> : (
        <div className="page plan-page">
          {view === "today" ? <PlanToday /> : <PlanTodo />}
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

/// 今天：左边今天的时间网格（可以把右边的待办拖进去排时间）和之后几天的日程，右边近期待办（参考 Sunsama、Notion Calendar）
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
        <h2 className="plan-h">{t("待办")}<Link href="/plan/todo" className="plan-more">{t("全部待办")}<ChevronRight size={13} /></Link></h2>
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
      {list.map((task) => <TaskRow key={taskKey(task)} t={task} today={today} onOpen={onOpen} selected={keys.sel === taskKey(task)} onSelect={() => keys.setSel(taskKey(task))} />)}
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
      <p className="todo-keys desktop-only">{t("↑↓ 选择 · X 完成 · T 今天 · M 明天 · 回车打开 · 拖到左边排时间")}</p>
    </div>
  );
}

function PlanTodo() {
  const [, navigate] = useLocation();
  return (
    <div className="plan-single">
      <TodoPanel onOpen={(task) => openTask(navigate, task)} />
    </div>
  );
}
