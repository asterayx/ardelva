import {clock} from "../../lib/clock";
import {stamp} from "../../../src/calendar/personal";
function deadlineText(ms:number,original:string){
  const main=clock().main;
  const format=(z:string)=>stamp(ms,z).slice(0,16).replace("T"," ")+" "+z;
  try{return format(main)+(original&&main!==original?" · "+format(original):"")}catch{return format(main)}
}
import {ActionEditor,labels} from "../ActionEditor";
import {stageOf,stages,details} from "../../../src/notes/gtd";
// 待办：侧栏的「待办」汇总（已过期 / 今天 / 明天 / 7 天内 / 以后 / 无日期）、笔记里的 ```tasks 查询块。到期日显示在日历页。
import { memo, useEffect, useMemo, useState } from "react";
import { CalendarClock, CalendarDays, CalendarSearch, CalendarX, CheckCircle2, ChevronDown, ChevronRight, Circle, Copy, FileText, Repeat } from "lucide-react";
import { GROUP_LABEL, GROUP_ORDER, PRIORITY_SIGN, compareTasks, runTaskQuery, taskGroup, type TaskGroup } from "../../../src/notes/todo";
import { TASK_MIME, pickDate, plainTask, quickDates, recurrenceLabel, relDateLabel, rescheduleTask, shortDateLabel, toggleTask, useTodoSync, useTodos, type TaskItem } from "../../lib/todo";
import { t as tr } from "../../lib/i18n";
import { mailTaskTarget } from "../../../src/notes/mailTasks";
import { baseName } from "../../lib/notes";
import { Link } from "wouter";
import { MailAPI } from "../../lib/mail";
import { shell } from "../../lib/shell";
import { errorText, toast, typingTarget, useContextMenu, type MenuItem } from "../common";

export const relDate = relDateLabel;

/// 描述里的 [[链接]] 显示成文字，#标签 显示成标签色
const TaskText = memo(function TaskText({ text }: { text: string }) {
  const clean = text.replace(/!?\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2").replace(/!?\[\[([^\]]+)\]\]/g, "$1");
  const parts = clean.split(/((?:^|\s)#[\p{L}\p{N}_][\p{L}\p{N}_\-/]*)/u);
  return <>{parts.map((p, i) => /^\s?#/.test(p) ? <span key={i} className="todo-tag">{p}</span> : p || null)}{!clean && <span className="muted">{tr("（空）")}</span>}</>;
});

// Reuse the parsed mail link while a task is unchanged (e.g. another
// checkbox was toggled). The server replaces task objects on reconciliation.
const mailLinks = new WeakMap<TaskItem, string | undefined>();
function mailLink(task: TaskItem) {
  if (!mailLinks.has(task)) mailLinks.set(task, mailTaskTarget(task.path, task.text));
  return mailLinks.get(task);
}

export const taskKey = (t: TaskItem) => `${t.noteId}:${t.line}`;

/// 一条待办：勾选框、文字、日期标签。右键（或鼠标移上去出现的日历按钮）改期；
/// selected 时是键盘选中的那一条
export const TaskRow = memo(function TaskRow({ t, today, onOpen, showPath = true, selected, onSelect, onToggle, readOnly }: {
  readOnly?: boolean;
  t: TaskItem; today: string; onOpen?: (t: TaskItem) => void; showPath?: boolean; selected?: boolean; onSelect?: (key:string) => void; onToggle?: () => void;
}) {
  const [err, setErr] = useState<string | null>(null);
  const [editing,edit]=useState(false);
  const menu = useContextMenu();
  const done = t.done || t.cancelled;
  const mail = mailLink(t);
  const suffix = mail && /\[\[[^\]\n]+\|(详情|details)\]\]\s*$/i.exec(t.text);
  const deadline=useMemo(()=>Date.parse(details(t.raw).deadline.split("|")[0]),[t.raw]);
  const late = !done && (Number.isFinite(deadline)?deadline<Date.now():!!t.due && t.due < today);
  const fail = (x: unknown) => setErr(errorText(x));
  const toggle = () => {
    setErr(null);
    onToggle?.();
    // The row unmounts as it changes groups. Report failures outside it.
    void toggleTask(t, toast).catch(x=>toast(errorText(x)));
  };
  const resched = (anchor: HTMLElement): MenuItem[] => [
    ...quickDates(today).map((q): MenuItem => ({ label: `${q.label} · ${shortDateLabel(q.date, today)}`, icon: CalendarDays, disabled: t.due === q.date, run: () => void rescheduleTask(t, q.date, toast).catch(fail) })),
    { label: tr("选日期…"), icon: CalendarSearch, run: () => pickDate(anchor, t.due ?? null, (v) => void rescheduleTask(t, v, toast).catch(fail)) },
    ...(t.due ? [{ label: tr("去掉日期"), icon: CalendarX, danger: true, run: () => void rescheduleTask(t, null, toast).catch(fail) } as MenuItem] : []),
  ];
  const items = (anchor: HTMLElement): MenuItem[] => [
    { label: t.done ? tr("取消完成") : tr("完成"), icon: t.done ? Circle : CheckCircle2, hint: "X", run: toggle },
    "-",
    {label:tr("理清待办"),run:()=>edit(true)},
    { heading: tr("改期") },
    ...resched(anchor),
    "-",
    ...(onOpen ? [{ label: tr("打开所在笔记"), icon: FileText, hint: "↵", run: () => onOpen(t) } as MenuItem] : []),
    { label: tr("拷贝"), icon: Copy, run: () => void navigator.clipboard?.writeText(plainTask(t.text)) },
  ];
  return (
    <div className={`todo-row ${mail ? "mail-task" : ""} ${done ? "done" : ""} ${selected ? "selected" : ""}`} draggable={!done&&!readOnly}
      onDragStart={readOnly?undefined:(e) => { e.dataTransfer.setData(TASK_MIME, JSON.stringify({ noteId: t.noteId, line: t.line, text: plainTask(t.text) })); e.dataTransfer.setData("text/plain", plainTask(t.text)); e.dataTransfer.effectAllowed = "copy"; }}
      onMouseDown={e => { if (!(e.target as Element).closest(".todo-check")) onSelect?.(taskKey(t)); }}
      onContextMenu={readOnly?undefined:(e) => menu.open(e, items(e.currentTarget))}>
      <label className="todo-check"><input type="checkbox" className="cm-task" aria-label={plainTask(t.text)} checked={t.done} disabled={readOnly} onChange={toggle} /></label>
      {/* 点整块打开笔记；键盘由列表处理（↑↓ 选、回车打开），这里不标成按钮：里面还有改日期的按钮 */}
      <div className="todo-main" onClick={() => onOpen?.(t)}>
        <span className="todo-text">{t.priority && <span className="todo-prio">{PRIORITY_SIGN[t.priority]}</span>}<TaskText text={suffix ? t.text.slice(0, suffix.index).trimEnd() : t.text} />{suffix && <span className="mail-detail-label"> {suffix[1]}</span>}</span>
        <span className="todo-meta">
          {suffix && <span className="mail-inline-label">{suffix[1]}</span>}
          {t.due && (
            <button disabled={readOnly} className={`todo-date ${late ? "late" : ""} ${!done && t.due === today ? "now" : ""}`} title={tr("修改到期日")}
              onClick={(e) => { e.stopPropagation(); pickDate(e.currentTarget, t.due, (v) => void rescheduleTask(t, v, toast).catch(fail)); }}>
              📅 {relDate(t.due, today)}
            </button>
          )}
          {Number.isFinite(deadline)&&<span className="todo-date" title={details(t.raw).deadline}>{deadlineText(deadline,details(t.raw).deadline.split("|")[1])}</span>}
          {t.scheduled && <span className="todo-date sub">⏳ {relDate(t.scheduled, today)}</span>}
          {t.recurrence && <span className="todo-date sub"><Repeat size={11} /> {recurrenceLabel(t.recurrence)}</span>}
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
      {editing&&<ActionEditor task={t} close={()=>edit(false)}/>}
      {menu.node}
    </div>
  );
});

/// 待办列表的键盘操作（同 Todoist、Things）：↑↓ 或 J/K 选，X 或空格勾掉，回车打开，T 改到今天，M 改到明天，Esc 取消选择
export function useTaskKeys(list: TaskItem[], onOpen: (t: TaskItem) => void, today: string, selectFirst = false) {
  const [chosen, setSel] = useState<string | null>(null);
  const sel = selectFirst && list.length && !list.some(t => taskKey(t) === chosen) ? taskKey(list[0]) : chosen;
  // Keep the reading pane near the current item when it changes groups.
  const advance = () => {
    const i = list.findIndex(x=>taskKey(x)===sel);
    if(i<0)return;
    const next = list[i+1]?.done===list[i].done ? list[i+1] : list[i-1];
    setSel(next ? taskKey(next) : null);
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (typingTarget(e.nativeEvent) || e.metaKey || e.ctrlKey || e.altKey) return;
    const i = list.findIndex((x) => taskKey(x) === sel);
    const cur = i >= 0 ? list[i] : null;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    // Only explicit keyboard navigation may scroll. A checkbox moves the
    // record to another group, potentially hundreds of rows away.
    const move = (d: number) => {
      const index = Math.max(0, Math.min(list.length - 1, i < 0 ? 0 : i + d));
      if (!list[index]) return;
      setSel(taskKey(list[index]));
      e.currentTarget.querySelectorAll(".todo-row")[index]?.scrollIntoView({block:"nearest"});
    };
    if (k === "ArrowDown" || k === "j") move(1);
    else if (k === "ArrowUp" || k === "k") move(-1);
    else if (cur && (k === "x" || k === " ")) { advance(); void toggleTask(cur, toast).catch((x) => toast(errorText(x))); }
    else if (cur && k === "Enter") onOpen(cur);
    else if (cur && (k === "t" || k === "m")) {
      const d = k === "t" ? today : quickDates(today)[1]?.date;
      if (d) void rescheduleTask(cur, d, toast).catch((x) => toast(errorText(x)));
    } else if (k === "Escape" && sel) setSel(null);
    else return;
    e.preventDefault();
  };
  return { sel, setSel, advance, onKeyDown };
}

// MARK: 侧栏

export function TodoRetry({ error }: { error: string }) {
  return <div className="todo-err" role="alert">{error} <button className="btn sm" onClick={() => void useTodos.getState().refresh()}>{tr("重试")}</button></div>;
}

export function TodoPanel({ onOpen, mail = false, native = false, onSelection }: {
  onOpen: (t: TaskItem) => void;
  mail?: boolean;
  native?: boolean;
  onSelection?: (task: TaskItem | undefined) => void;
}) {
  const { tasks: all, today, loaded, error, closed, setClosed } = useTodoSync();
  const [filter,setFilter]=useState(""),[capture,setCapture]=useState(false);
  const [limits,limit]=useState({context:"",energy:"",minutes:"",priority:""});
  const tasks=useMemo(()=>all.filter(t=>{
    if(!!mailLink(t)!==mail)return false;
    if(mail||!filter)return true;
    if(stageOf(t.raw)!==filter)return false;
    if(filter!=="next")return true;
    const a=details(t.raw);
    return (!limits.context||!a.context||a.context.includes(limits.context))
      &&(!limits.energy||!a.energy||a.energy===limits.energy)
      &&(!limits.minutes||!a.estimate||Number(a.estimate)<=Number(limits.minutes))
      &&(!limits.priority||!t.priority||t.priority===limits.priority);
  }),[all,mail,filter,limits]);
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
  };
  // 键盘能选到的：展开着的分组里的待办，按显示顺序
  const visible = useMemo(() => [
    ...GROUP_ORDER.filter((k) => groups.has(k) && !closed.has(k)).flatMap((k) => groups.get(k)!),
    ...(closed.has("done") ? [] : doneToday),
  ], [groups, closed, doneToday]);
  const keys = useTaskKeys(visible, onOpen, today, !!onSelection);
  const current = visible.find(t => taskKey(t) === keys.sel);
  useEffect(() => onSelection?.(current), [current, onSelection]);
  const [mailConnected, setMailConnected] = useState<boolean | null>(null);
  const emptyMail = mail && loaded && groups.size === 0 && !doneToday.length;
  useEffect(() => {
    if (!emptyMail || native || shell) return;
    let live = true;
    MailAPI.setup().then((s) => { if (live) setMailConnected((s.accounts?.length ?? 0) > 0); }).catch(() => { if (live) setMailConnected(true); });
    return () => { live = false; };
  }, [emptyMail, native]);
  if (!loaded && error) return <TodoRetry error={error} />;
  if (!loaded) return <div className="empty">{tr("正在载入待办…")}</div>;
  const section = (k: string, label: string, list: TaskItem[], cls = "") => (
    <div key={k} className={`todo-group ${cls}`}>
      <button className="todo-group-head" onClick={() => toggleGroup(k)}>
        {closed.has(k) ? <ChevronRight size={13} /> : <ChevronDown size={13} />}<span>{label}</span><small>{list.length}</small>
      </button>
      {!closed.has(k) && <div className="todo-card">{list.map((t) => <TaskRow key={taskKey(t)} t={t} today={today} onOpen={onOpen} selected={current === t} onSelect={keys.setSel} onToggle={current === t ? keys.advance : undefined} />)}</div>}
    </div>
  );
  return (
    <div className="todo-panel" tabIndex={0} onKeyDown={keys.onKeyDown} aria-label={mail ? tr("邮件") : tr("待办")}>
      {!mail&&<div style={{display:"flex",gap:8,padding:8,flexWrap:"wrap"}}>
        {/* 选完就让下拉框失去焦点：WebKit（App 里的内置网页）里已经聚焦的下拉框再点不弹出选项，要先点别处 */}
        <select className="select sm" style={{width:"auto"}} aria-label="GTD" value={filter} onChange={e=>{setFilter(e.target.value);e.currentTarget.blur();}}>
          <option value="">{tr("全部待办")}</option>
          {stages.map(k=><option key={k} value={k}>{tr(labels[k])}</option>)}
        </select>
        <button className="btn sm" title={tr("按 GTD 记一条待办：选好阶段，写进收件箱笔记")} onClick={()=>setCapture(true)}>+ {tr("记到收件箱")}</button>
        {filter==="next"&&<>
          {(["context","energy","minutes"] as const).map(k=><input key={k} className="input sm" style={{width:110}} type={k==="minutes"?"number":"text"} min={1} placeholder={tr(k==="minutes"?"剩余分钟数":k==="context"?"情境":"精力")} value={limits[k]} onChange={e=>limit({...limits,[k]:e.target.value})}/>)}
          <select className="select sm" style={{width:"auto"}} value={limits.priority} onChange={e=>{limit({...limits,priority:e.target.value});e.currentTarget.blur();}}>
            <option value="">{tr("优先级")}</option>
            {Object.entries(PRIORITY_SIGN).map(([k,v])=><option key={k} value={k}>{v}</option>)}
          </select>
        </>}
        {capture&&<ActionEditor close={()=>setCapture(false)}/>}
      </div>}
      {error && <TodoRetry error={error} />}
      {groups.size === 0 && !doneToday.length && (
        mail && mailConnected === false ? (
          <div className="empty" style={{ display: "grid", gap: 10, justifyItems: "center" }}>
            <span>{tr("还没有连接邮箱。连接后，需要跟进的重要邮件会出现在这里。")}</span>
            <Link className="btn primary sm" href="/settings#mail">{tr("去设置邮件")}</Link>
          </div>
        ) : (
          <div className="empty">{mail ? tr("暂无需要跟进的重要邮件") : tr("暂无待办。在笔记里写「- [ ] 交报价单」即可添加。")}</div>
        )
      )}
      {GROUP_ORDER.filter((k) => groups.has(k)).map((k) => section(k, tr(GROUP_LABEL[k]), groups.get(k)!, k))}
      {doneToday.length > 0 && section("done", tr("今天完成"), doneToday, "done")}
      {hidden > 0 && <p className="todo-hidden">{tr("另有 {n} 条还没到开始日期（🛫）", { n: hidden })}</p>}
    </div>
  );
}

// MARK: ```tasks 查询块

export function TaskQueryView({ query, onOpen }: { query: string; onOpen?: (t: TaskItem) => void }) {
  const { tasks, today, loaded, error } = useTodoSync();
  return <TaskResults {...{query,onOpen,tasks,today,loaded,error}}/>;
}
export function TaskResults({query,onOpen,tasks,today,loaded,error,readOnly}:{query:string;onOpen?:(t:TaskItem)=>void;tasks:TaskItem[];today:string;loaded:boolean;error?:string|null;readOnly?:boolean}){
  const isTemplate = /\{\{[^{}]+\}\}/.test(query);
  const r = useMemo(() => runTaskQuery(tasks, query, today), [tasks, query, today]);
  if (isTemplate) {
    return (
      <div className="todo-query">
        <div className="todo-query-head">{tr("待办查询")}</div>
        <div className="muted">{tr("模板占位查询，按此模板新建页面后将自动填入实际条件并显示待办")}</div>
      </div>
    );
  }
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
