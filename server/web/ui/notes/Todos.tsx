// 待办：侧栏的「待办」汇总（已过期 / 今天 / 明天 / 7 天内 / 以后 / 无日期）、笔记里的 ```tasks 查询块。到期日显示在日历页。
import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Repeat } from "lucide-react";
import { GROUP_LABEL, GROUP_ORDER, PRIORITY_SIGN, compareTasks, runTaskQuery, taskGroup, type TaskGroup } from "../../../src/notes/todo";
import { pickDate, relDateLabel, useTodoSync, useTodos, type TaskItem } from "../../lib/todo";
import { t as tr, tx } from "../../lib/i18n";
import { baseName } from "../../lib/notes";
import { errorText } from "../common";

export const relDate = relDateLabel;

/// 描述里的 [[链接]] 显示成文字，#标签 显示成标签色
function TaskText({ text }: { text: string }) {
  const clean = text.replace(/!?\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2").replace(/!?\[\[([^\]]+)\]\]/g, "$1");
  const parts = clean.split(/((?:^|\s)#[\p{L}\p{N}_][\p{L}\p{N}_\-/]*)/u);
  return <>{parts.map((p, i) => /^\s?#/.test(p) ? <span key={i} className="todo-tag">{p}</span> : p || null)}{!clean && <span className="muted">{tr("（空）")}</span>}</>;
}

export function TaskRow({ t, today, onOpen, showPath = true }: { t: TaskItem; today: string; onOpen?: (t: TaskItem) => void; showPath?: boolean }) {
  const toggle = useTodos((s) => s.toggle);
  const setDate = useTodos((s) => s.setDate);
  const [err, setErr] = useState<string | null>(null);
  const done = t.done || t.cancelled;
  const late = !done && !!t.due && t.due < today;
  return (
    <div className={`todo-row ${done ? "done" : ""}`}>
      <input type="checkbox" className="cm-task" checked={t.done} onChange={() => { setErr(null); toggle(t).catch((e) => setErr(errorText(e))); }} />
      <div className="todo-main" onClick={() => onOpen?.(t)} role={onOpen ? "button" : undefined}>
        <span className="todo-text">{t.priority && <span className="todo-prio">{PRIORITY_SIGN[t.priority]}</span>}<TaskText text={t.text} /></span>
        <span className="todo-meta">
          {t.due && (
            <button className={`todo-date ${late ? "late" : ""} ${!done && t.due === today ? "now" : ""}`} title={tr("修改到期日")}
              onClick={(e) => { e.stopPropagation(); pickDate(e.currentTarget, t.due, (v) => setDate(t, "due", v).catch((x) => setErr(errorText(x)))); }}>
              📅 {relDate(t.due, today)}
            </button>
          )}
          {t.scheduled && <span className="todo-date sub">⏳ {relDate(t.scheduled, today)}</span>}
          {t.recurrence && <span className="todo-date sub"><Repeat size={11} /> {t.recurrence}</span>}
          {showPath && <span className="todo-path">{baseName(t.path)}</span>}
        </span>
        {err && <span className="todo-err">{err}</span>}
      </div>
    </div>
  );
}

// MARK: 侧栏

export function TodoPanel({ onOpen }: { onOpen: (t: TaskItem) => void }) {
  const { tasks, today, loaded } = useTodoSync();
  const [closed, setClosed] = useState<Set<string>>(() => new Set(JSON.parse(localStorage.getItem("ardelva.todoClosed") ?? '["later","nodate"]')));
  const { groups, hidden, doneToday } = useMemo(() => {
    const g = new Map<TaskGroup, TaskItem[]>();
    let hidden = 0;
    for (const t of tasks) {
      if (t.done || t.cancelled) continue;
      const k = taskGroup(t, today);
      if (!k) { hidden++; continue; }
      g.set(k, [...(g.get(k) ?? []), t]);
    }
    for (const list of g.values()) list.sort(compareTasks);
    return { groups: g, hidden, doneToday: tasks.filter((t) => t.done && t.doneDate === today) };
  }, [tasks, today]);
  const toggleGroup = (k: string) => {
    const n = new Set(closed);
    if (n.has(k)) n.delete(k); else n.add(k);
    setClosed(n);
    localStorage.setItem("ardelva.todoClosed", JSON.stringify([...n]));
  };
  if (!loaded) return <div className="empty">{tr("正在载入待办…")}</div>;
  const section = (k: string, label: string, list: TaskItem[], cls = "") => (
    <div key={k} className={`todo-group ${cls}`}>
      <button className="todo-group-head" onClick={() => toggleGroup(k)}>
        {closed.has(k) ? <ChevronRight size={13} /> : <ChevronDown size={13} />}<span>{label}</span><small>{list.length}</small>
      </button>
      {!closed.has(k) && list.map((t) => <TaskRow key={`${t.noteId}:${t.line}`} t={t} today={today} onOpen={onOpen} />)}
    </div>
  );
  return (
    <div className="todo-panel">
      {groups.size === 0 && <div className="empty">{tx("没有未完成的待办。在笔记里写 {example}，或者输入 {shortcut} 选日期，就会出现在这里。", { example: <code>{tr("- [ ] 事项 📅 2026-12-10")}</code>, shortcut: <code>@明天</code> })}</div>}
      {GROUP_ORDER.filter((k) => groups.has(k)).map((k) => section(k, tr(GROUP_LABEL[k]), groups.get(k)!, k))}
      {doneToday.length > 0 && section("done", tr("今天完成"), doneToday, "done")}
      {hidden > 0 && <p className="todo-hidden">{tr("另有 {n} 条还没到开始日期（🛫）", { n: hidden })}</p>}
    </div>
  );
}

// MARK: ```tasks 查询块

export function TaskQueryView({ query, onOpen }: { query: string; onOpen?: (t: TaskItem) => void }) {
  const { tasks, today, loaded } = useTodoSync();
  const r = useMemo(() => runTaskQuery(tasks, query, today), [tasks, query, today]);
  return (
    <div className="todo-query">
      <div className="todo-query-head">{tr("待办查询")}{loaded && <small>{r.tasks.length < r.total ? tr("{total} 条，显示 {n} 条", { total: r.total, n: r.tasks.length }) : tr("{total} 条", { total: r.total })}</small>}</div>
      {!loaded ? <div className="muted">{tr("正在载入…")}</div>
        : r.tasks.length ? r.tasks.map((t) => <TaskRow key={`${t.noteId}:${t.line}`} t={t} today={today} onOpen={onOpen} />)
        : <div className="muted">{tr("没有符合条件的待办")}</div>}
      {r.errors.length > 0 && <div className="todo-err">{tr("看不懂的条件（已忽略）：{list}", { list: r.errors.join(tr("；")) })}</div>}
    </div>
  );
}
