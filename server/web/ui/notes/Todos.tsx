// 待办：侧栏的「待办」汇总（已过期 / 今天 / 明天 / 7 天内 / 以后 / 无日期）、笔记里的 ```tasks 查询块。到期日显示在日历页。
import { useEffect, useMemo, useRef, useState } from "react";
import { CalendarClock, CalendarDays, CalendarSearch, CalendarX, CheckCircle2, ChevronDown, ChevronRight, Circle, Copy, FileText, Loader2, Plus, Repeat, Sparkles } from "lucide-react";
import { GROUP_LABEL, GROUP_ORDER, PRIORITY_SIGN, compareTasks, dateFromWord, dueInText, hasClockTime, looksTimed, runTaskQuery, taskGroup, type TaskGroup } from "../../../src/notes/todo";
import { TASK_MIME, addTask, pickDate, plainTask, quickDates, relDateLabel, rescheduleTask, shortDateLabel, toggleTask, useTodoSync, useTodos, type TaskItem } from "../../lib/todo";
import { t as tr } from "../../lib/i18n";
import { baseName } from "../../lib/notes";
import { CalAPI, useEventFill } from "../../lib/calendar";
import { errorText, toast, typingTarget, useContextMenu, type MenuItem } from "../common";

export const relDate = relDateLabel;

/// 描述里的 [[链接]] 显示成文字，#标签 显示成标签色
function TaskText({ text }: { text: string }) {
  const clean = text.replace(/!?\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2").replace(/!?\[\[([^\]]+)\]\]/g, "$1");
  const parts = clean.split(/((?:^|\s)#[\p{L}\p{N}_][\p{L}\p{N}_\-/]*)/u);
  return <>{parts.map((p, i) => /^\s?#/.test(p) ? <span key={i} className="todo-tag">{p}</span> : p || null)}{!clean && <span className="muted">{tr("（空）")}</span>}</>;
}

export const taskKey = (t: TaskItem) => `${t.noteId}:${t.line}`;

/// 一条待办：勾选框、文字、日期标签。右键（或鼠标移上去出现的日历按钮）改期；可以拖到日历的时间格里排时间；
/// selected 时是键盘选中的那一条
export function TaskRow({ t, today, onOpen, showPath = true, selected, onSelect, readOnly }: {
  readOnly?: boolean;
  t: TaskItem; today: string; onOpen?: (t: TaskItem) => void; showPath?: boolean; selected?: boolean; onSelect?: () => void;
}) {
  const [err, setErr] = useState<string | null>(null);
  const menu = useContextMenu();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (selected) ref.current?.scrollIntoView({ block: "nearest" }); }, [selected]);
  const done = t.done || t.cancelled;
  const late = !done && !!t.due && t.due < today;
  const fail = (x: unknown) => setErr(errorText(x));
  const resched = (anchor: HTMLElement): MenuItem[] => [
    ...quickDates(today).map((q): MenuItem => ({ label: `${q.label} · ${shortDateLabel(q.date, today)}`, icon: CalendarDays, disabled: t.due === q.date, run: () => void rescheduleTask(t, q.date, toast).catch(fail) })),
    { label: tr("选日期…"), icon: CalendarSearch, run: () => pickDate(anchor, t.due ?? null, (v) => void rescheduleTask(t, v, toast).catch(fail)) },
    ...(t.due ? [{ label: tr("去掉日期"), icon: CalendarX, danger: true, run: () => void rescheduleTask(t, null, toast).catch(fail) } as MenuItem] : []),
  ];
  const items = (anchor: HTMLElement): MenuItem[] => [
    { label: t.done ? tr("取消完成") : tr("完成"), icon: t.done ? Circle : CheckCircle2, hint: "X", run: () => void toggleTask(t, toast).catch(fail) },
    "-",
    { heading: tr("改期") },
    ...resched(anchor),
    "-",
    ...(onOpen ? [{ label: tr("打开所在笔记"), icon: FileText, hint: "↵", run: () => onOpen(t) } as MenuItem] : []),
    { label: tr("拷贝"), icon: Copy, run: () => void navigator.clipboard?.writeText(plainTask(t.text)) },
  ];
  return (
    <div ref={ref} className={`todo-row ${done ? "done" : ""} ${selected ? "selected" : ""}`} draggable={!done&&!readOnly}
      onDragStart={readOnly?undefined:(e) => { e.dataTransfer.setData(TASK_MIME, JSON.stringify({ noteId: t.noteId, line: t.line, text: plainTask(t.text) })); e.dataTransfer.setData("text/plain", plainTask(t.text)); e.dataTransfer.effectAllowed = "copy"; }}
      onMouseDown={() => onSelect?.()}
      onContextMenu={readOnly?undefined:(e) => menu.open(e, items(e.currentTarget))}>
      <input type="checkbox" className="cm-task" aria-label={plainTask(t.text)} checked={t.done} disabled={readOnly} onChange={() => { setErr(null); void toggleTask(t, toast).catch(fail); }} />
      <div className="todo-main" onClick={() => onOpen?.(t)} role={onOpen ? "button" : undefined}>
        <span className="todo-text">{t.priority && <span className="todo-prio">{PRIORITY_SIGN[t.priority]}</span>}<TaskText text={t.text} /></span>
        <span className="todo-meta">
          {t.due && (
            <button disabled={readOnly} className={`todo-date ${late ? "late" : ""} ${!done && t.due === today ? "now" : ""}`} title={tr("修改到期日")}
              onClick={(e) => { e.stopPropagation(); pickDate(e.currentTarget, t.due, (v) => void rescheduleTask(t, v, toast).catch(fail)); }}>
              📅 {relDate(t.due, today)}
            </button>
          )}
          {t.scheduled && <span className="todo-date sub">⏳ {relDate(t.scheduled, today)}</span>}
          {t.recurrence && <span className="todo-date sub"><Repeat size={11} /> {t.recurrence}</span>}
          {showPath && <span className="todo-path">{baseName(t.path)}</span>}
        </span>
        {err && <span className="todo-err">{err}</span>}
      </div>
      {!done && !readOnly && (
        <button className="icon-btn sm todo-resched" title={tr("改期")} aria-label={tr("改期")}
          onClick={(e) => { e.stopPropagation(); menu.open(e.currentTarget, resched(e.currentTarget)); }}>
          <CalendarClock size={14} />
        </button>
      )}
      {menu.node}
    </div>
  );
}

/// 待办列表的键盘操作（同 Todoist、Things）：↑↓ 或 J/K 选，X 或空格勾掉，回车打开，T 改到今天，M 改到明天，Esc 取消选择
export function useTaskKeys(list: TaskItem[], onOpen: (t: TaskItem) => void, today: string) {
  const [sel, setSel] = useState<string | null>(null);
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (typingTarget(e.nativeEvent) || e.metaKey || e.ctrlKey || e.altKey) return;
    const i = list.findIndex((x) => taskKey(x) === sel);
    const cur = i >= 0 ? list[i] : null;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const move = (d: number) => { const n = list[Math.max(0, Math.min(list.length - 1, i < 0 ? 0 : i + d))]; if (n) setSel(taskKey(n)); };
    if (k === "ArrowDown" || k === "j") move(1);
    else if (k === "ArrowUp" || k === "k") move(-1);
    else if (cur && (k === "x" || k === " ")) void toggleTask(cur, toast).catch((x) => toast(errorText(x)));
    else if (cur && k === "Enter") onOpen(cur);
    else if (cur && (k === "t" || k === "m")) {
      const d = k === "t" ? today : quickDates(today)[1]?.date;
      if (d) void rescheduleTask(cur, d, toast).catch((x) => toast(errorText(x)));
    } else if (k === "Escape" && sel) setSel(null);
    else return;
    e.preventDefault();
  };
  return { sel, setSel, onKeyDown };
}

/// 顶上的快速添加：回车加一条，末尾 @明天 / @周五 / @12-20 设到期日；记进今天手帐的「随手记」。
/// defaultToday：没写日期就是今天（「今天」页）
/// 快速添加（「今天」「日历」「待办」三页顶上同一个输入框）。kind：
/// task 只加待办（末尾 @明天 设到期日，记进今天手帐的「随手记」）；event 只建日程（助理按一句话填好，打开新建表单确认）；
/// any（「今天」页）写了钟点的当日程，没写的当待办
export function QuickAdd({ kind = "task", defaultToday }: { kind?: "task" | "event" | "any"; defaultToday?: boolean }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const today = useTodos((s) => s.today);
  const v = text.trim();
  const m = /\s@(\S+)$/.exec(" " + v);
  const atDue = m ? dateFromWord(m[1], today) : null;
  // 没写 @ 时句子里的「后天」「周五」也算（服务器同一条规则）
  const due = atDue ?? dueInText(v, today);
  // 今天页写了时间或日期的：待办还是日程交给助理判断；什么时间都没写的就是待办
  const classify = kind === "any" && !!v && (hasClockTime(v) || looksTimed(v) || !!due);
  const isEvent = kind === "event";
  const go = async () => {
    if (!v || busy) return;
    setBusy(true);
    try {
      const q = classify ? await CalAPI.quick(v) : null;
      if (isEvent || q?.kind === "event") {
        const draft = q?.kind === "event" ? q.draft : (await CalAPI.draft(v)).draft;
        useEventFill.getState().open(draft);
      } else {
        // 末尾 @词 交给服务器去掉；规则认出的日期带上，其次助理判断的；都没有时服务器会看要不要问模型，再不行用今天（今天页）
        const r = await addTask(v, atDue ? null : (due ?? (q?.kind === "task" ? q.due : null)), defaultToday ? today : null);
        const d = /📅 (\d{4}-\d{2}-\d{2})$/.exec(r.line)?.[1];
        // 加到的那一组如果收起着就展开，免得以为没加上
        window.dispatchEvent(new CustomEvent("ardelva:todo-added", { detail: d ? taskGroup({ due: d, done: false, cancelled: false } as TaskItem, today) : "nodate" }));
        toast(tr("已记进今天手帐：{line}", { line: r.line.replace(/^- \[ \] /, "").replace(/ 📅 \S+$/, "") }) + " · " + (d ? relDate(d, today) : tr("无日期")));
      }
      setText("");
    } catch (e) { toast(errorText(e)); } finally { setBusy(false); }
  };
  const placeholder = kind === "event" ? tr("新建日程：例如「明天下午 3 点和张三评审，一小时」")
    : kind === "any" ? tr("添加待办或日程…")
    : tr("添加待办，末尾写 @明天 设到期日");
  return (
    <div className={`todo-add ${busy ? "busy" : ""}`}>
      {busy ? <Loader2 size={16} className="spin" /> : <Plus size={16} />}
      <input className="todo-add-input" value={text} disabled={busy} placeholder={placeholder}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void go(); } else if (e.key === "Escape") (e.target as HTMLInputElement).blur(); }} />
      {v && (classify
        ? <span className="todo-date"><Sparkles size={12} /> {busy ? tr("助理判断中…") : tr("助理判断待办或日程")}</span>
        : isEvent
        ? <span className="todo-date"><CalendarDays size={12} /> {busy ? tr("助理填写中…") : tr("日程")}</span>
        : due ? <span className="todo-date">📅 {relDate(due, today)}</span>
        : looksTimed(v) ? <span className="todo-date"><CalendarDays size={12} /> {busy ? tr("助理判断日期…") : tr("助理判断日期")}</span>
        : defaultToday && <span className="todo-date">📅 {relDate(today, today)}</span>)}
    </div>
  );
}

// MARK: 侧栏

export function TodoRetry({ error }: { error: string }) {
  return <div className="todo-err" role="alert">{error} <button className="btn sm" onClick={() => void useTodos.getState().refresh()}>{tr("重试")}</button></div>;
}

export function TodoPanel({ onOpen }: { onOpen: (t: TaskItem) => void }) {
  const { tasks, today, loaded, error } = useTodoSync();
  const [closed, setClosed] = useState<Set<string>>(() => new Set(JSON.parse(localStorage.getItem("ardelva.todoClosed") ?? '["later","nodate"]')));
  useEffect(() => {
    const open = (e: Event) => {
      const g = (e as CustomEvent<string | null>).detail;
      if (g) setClosed((c) => { if (!c.has(g)) return c; const n = new Set(c); n.delete(g); localStorage.setItem("ardelva.todoClosed", JSON.stringify([...n])); return n; });
    };
    window.addEventListener("ardelva:todo-added", open);
    return () => window.removeEventListener("ardelva:todo-added", open);
  }, []);
  const { groups, hidden, doneToday } = useMemo(() => {
    const g = new Map<TaskGroup, TaskItem[]>();
    let hidden = 0;
    for (const t of tasks) {
      if (t.done || t.cancelled) continue;
      const k = taskGroup(t, today);
      if (!k) { hidden++; continue; }
      const list = g.get(k);
      if (list) list.push(t); else g.set(k, [t]);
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
  // 键盘能选到的：展开着的分组里的待办，按显示顺序
  const visible = useMemo(() => [
    ...GROUP_ORDER.filter((k) => groups.has(k) && !closed.has(k)).flatMap((k) => groups.get(k)!),
    ...(closed.has("done") ? [] : doneToday),
  ], [groups, closed, doneToday]);
  const keys = useTaskKeys(visible, onOpen, today);
  if (!loaded && error) return <TodoRetry error={error} />;
  if (!loaded) return <div className="empty">{tr("正在载入待办…")}</div>;
  const section = (k: string, label: string, list: TaskItem[], cls = "") => (
    <div key={k} className={`todo-group ${cls}`}>
      <button className="todo-group-head" onClick={() => toggleGroup(k)}>
        {closed.has(k) ? <ChevronRight size={13} /> : <ChevronDown size={13} />}<span>{label}</span><small>{list.length}</small>
      </button>
      {!closed.has(k) && list.map((t) => <TaskRow key={taskKey(t)} t={t} today={today} onOpen={onOpen} selected={keys.sel === taskKey(t)} onSelect={() => keys.setSel(taskKey(t))} />)}
    </div>
  );
  return (
    <div className="todo-panel" tabIndex={0} onKeyDown={keys.onKeyDown} aria-label={tr("待办")}>
      {error && <TodoRetry error={error} />}
      {groups.size === 0 && <div className="empty">{tr("暂无待办。在笔记里写「- [ ] 交报价单」即可添加。")}</div>}
      {GROUP_ORDER.filter((k) => groups.has(k)).map((k) => section(k, tr(GROUP_LABEL[k]), groups.get(k)!, k))}
      {doneToday.length > 0 && section("done", tr("今天完成"), doneToday, "done")}
      {hidden > 0 && <p className="todo-hidden">{tr("另有 {n} 条还没到开始日期（🛫）", { n: hidden })}</p>}
    </div>
  );
}

// MARK: ```tasks 查询块

export function TaskQueryView({ query, onOpen }: { query: string; onOpen?: (t: TaskItem) => void }) {
  const { tasks, today, loaded, error } = useTodoSync();
  return <TaskResults {...{query,onOpen,today,loaded,error}} tasks={tasks.filter(task => !task.mailDetailId)}/>;
}
export function TaskResults({query,onOpen,tasks,today,loaded,error,readOnly}:{query:string;onOpen?:(t:TaskItem)=>void;tasks:TaskItem[];today:string;loaded:boolean;error?:string|null;readOnly?:boolean}){
  const r = useMemo(() => runTaskQuery(tasks, query, today), [tasks, query, today]);
  return (
    <div className="todo-query">
      <div className="todo-query-head">{tr("待办查询")}{loaded && <small>{r.tasks.length < r.total ? tr("{total} 条，显示 {n} 条", { total: r.total, n: r.tasks.length }) : tr("{total} 条", { total: r.total })}</small>}</div>
      {error ? <TodoRetry error={error} /> : !loaded ? <div className="muted">{tr("正在载入…")}</div>
        : r.tasks.length ? r.tasks.map((t) => <TaskRow key={`${t.noteId}:${t.line}`} t={t} today={today} readOnly={readOnly} onOpen={onOpen} />)
        : <div className="muted">{tr("没有符合条件的待办")}</div>}
      {r.errors.length > 0 && <div className="todo-err">{tr("看不懂的条件（已忽略）：{list}", { list: r.errors.join(tr("；")) })}</div>}
    </div>
  );
}
