// 待办：侧栏的「待办」汇总（已过期 / 今天 / 明天 / 7 天内 / 以后 / 无日期）、笔记里的 ```tasks 查询块、日历订阅地址。
import { useEffect, useMemo, useState } from "react";
import { CalendarPlus, ChevronDown, ChevronRight, Copy, Repeat, RotateCcw } from "lucide-react";
import { GROUP_LABEL, GROUP_ORDER, PRIORITY_SIGN, compareTasks, runTaskQuery, shortDate, taskGroup, type TaskGroup } from "../../../src/notes/todo";
import { TodoAPI, pickDate, useTodoSync, useTodos, type TaskItem } from "../../lib/todo";
import { baseName } from "../../lib/notes";
import { Modal, errorText } from "../common";

const addDay = (d: string, n: number) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10) + n)).toISOString().slice(0, 10);

export function relDate(d: string, today: string): string {
  if (d === today) return "今天";
  if (d === addDay(today, 1)) return "明天";
  if (d === addDay(today, -1)) return "昨天";
  return shortDate(d, today);
}

/// 描述里的 [[链接]] 显示成文字，#标签 显示成标签色
function TaskText({ text }: { text: string }) {
  const clean = text.replace(/!?\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2").replace(/!?\[\[([^\]]+)\]\]/g, "$1");
  const parts = clean.split(/((?:^|\s)#[\p{L}\p{N}_][\p{L}\p{N}_\-/]*)/u);
  return <>{parts.map((p, i) => /^\s?#/.test(p) ? <span key={i} className="todo-tag">{p}</span> : p || null)}{!clean && <span className="muted">（空）</span>}</>;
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
            <button className={`todo-date ${late ? "late" : ""} ${!done && t.due === today ? "now" : ""}`} title="修改到期日"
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
  const [showFeed, setShowFeed] = useState(false);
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
  if (!loaded) return <div className="empty">正在载入待办…</div>;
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
      {groups.size === 0 && <div className="empty">没有未完成的待办。在笔记里写 <code>- [ ] 事项 📅 2026-12-10</code>，或者输入 <code>@明天</code> 选日期，就会出现在这里。</div>}
      {GROUP_ORDER.filter((k) => groups.has(k)).map((k) => section(k, GROUP_LABEL[k], groups.get(k)!, k))}
      {doneToday.length > 0 && section("done", "今天完成", doneToday, "done")}
      {hidden > 0 && <p className="todo-hidden">另有 {hidden} 条还没到开始日期（🛫）</p>}
      <button className="btn ghost sm todo-feed-btn" onClick={() => setShowFeed(true)}><CalendarPlus size={14} />在日历里显示到期日…</button>
      {showFeed && <FeedModal onClose={() => setShowFeed(false)} />}
    </div>
  );
}

// MARK: ```tasks 查询块

export function TaskQueryView({ query, onOpen }: { query: string; onOpen?: (t: TaskItem) => void }) {
  const { tasks, today, loaded } = useTodoSync();
  const r = useMemo(() => runTaskQuery(tasks, query, today), [tasks, query, today]);
  return (
    <div className="todo-query">
      <div className="todo-query-head">待办查询{loaded && <small>{r.total} 条{r.tasks.length < r.total ? `，显示 ${r.tasks.length} 条` : ""}</small>}</div>
      {!loaded ? <div className="muted">正在载入…</div>
        : r.tasks.length ? r.tasks.map((t) => <TaskRow key={`${t.noteId}:${t.line}`} t={t} today={today} onOpen={onOpen} />)
        : <div className="muted">没有符合条件的待办</div>}
      {r.errors.length > 0 && <div className="todo-err">看不懂的条件（已忽略）：{r.errors.join("；")}</div>}
    </div>
  );
}

// MARK: 日历订阅

export function FeedModal({ onClose }: { onClose: () => void }) {
  const [url, setUrl] = useState<string | null | undefined>(undefined);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => { TodoAPI.feed().then((r) => setUrl(r.url)).catch((e) => setErr(errorText(e))); }, []);
  const run = (p: Promise<{ url: string | null }>) => p.then((r) => { setUrl(r.url); setCopied(false); }).catch((e) => setErr(errorText(e)));
  const webcal = url?.replace(/^https?:/, "webcal:");
  return (
    <Modal title="在日历里显示待办的到期日" onClose={onClose} actions={<button className="btn primary" onClick={onClose}>完成</button>}>
      <p className="page-sub" style={{ marginTop: 0 }}>有到期日、没完成的待办会作为全天事件出现在日历里（只读，完成后自动消失）。用下面的地址在日历 App 里订阅：</p>
      {err && <div className="todo-err">{err}</div>}
      {url === undefined ? <p className="muted">正在载入…</p> : url ? (
        <>
          <div className="feed-url">
            <input className="input" readOnly value={url} onFocus={(e) => e.currentTarget.select()} />
            <button className="btn sm" onClick={() => { void navigator.clipboard?.writeText(url); setCopied(true); }}><Copy size={13} />{copied ? "已复制" : "复制"}</button>
          </div>
          <ul className="feed-help">
            <li><b>iPhone / Mac：</b><a href={webcal}>点这里订阅</a>，或在「设置 → 日历 → 账户 → 添加账户 → 其他 → 添加已订阅的日历」粘贴地址（Mac 日历：文件 → 新建日历订阅），刷新频率可以选每 5 分钟。</li>
            <li><b>Google 日历：</b>网页版左侧「其他日历」旁的 + →「通过网址添加」。Google 刷新订阅比较慢（可能要几个小时）。</li>
            <li>地址里带有密钥，知道地址的人都能看到这些待办。泄露了就点「重新生成」，旧地址立即失效。</li>
          </ul>
          <div className="feed-actions">
            <button className="btn ghost sm" onClick={() => void run(TodoAPI.resetFeed())}><RotateCcw size={13} />重新生成</button>
            <button className="btn ghost sm danger" onClick={() => void run(TodoAPI.disableFeed())}>停用</button>
          </div>
        </>
      ) : (
        <button className="btn primary" onClick={() => void run(TodoAPI.resetFeed())}><CalendarPlus size={14} />生成订阅地址</button>
      )}
    </Modal>
  );
}
