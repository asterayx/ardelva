// 网页端的待办：始终从当前个人库的 Markdown 提取，勾选和改日期也只修改原文档。
import { useEffect } from "react";
import { create } from "zustand";
import type { PlannedTask } from "./calendar";
import { api, auth } from "./api";
import { useNotes } from "./notes";
import { dateFromWord, parseRecurrence, shortDate, taskGroup, type TaskUndo, type NoteTask, type DateField } from "../../src/notes/todo";
import { lang, locale, t } from "./i18n";

const addDay = (d: string, n: number) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10) + n)).toISOString().slice(0, 10);

/// 重复规则按界面语言显示：「🔁 every week on Friday」→「每周五」/「Every Friday」。认不出的规则原样显示
export function recurrenceLabel(src: string): string {
  const r = parseRecurrence(src);
  if (!r) return src;
  const n = r.interval;
  const day = (d: number) => lang === "zh" ? "日一二三四五六"[d] : new Date(Date.UTC(2024, 0, 7 + d)).toLocaleDateString(locale, { weekday: "long", timeZone: "UTC" });
  const days = (r.weekdays ?? []).map(day).join(lang === "zh" ? "、" : ", ");
  let text: string;
  switch (r.unit) {
    case "day": text = n === 1 ? t("每天") : t("每 {n} 天", { n }); break;
    case "week":
      if (!r.weekdays) text = n === 1 ? t("每周") : t("每 {n} 周", { n });
      else if (n === 1 && r.weekdays.join() === "1,2,3,4,5") text = t("工作日");
      else text = n === 1 ? t("每周{days}", { days }) : t("每 {n} 周的周{days}", { n, days });
      break;
    case "month":
      if (r.monthDay === null) text = n === 1 ? t("每月") : t("每 {n} 个月", { n });
      else if (r.monthDay === -1) text = n === 1 ? t("每月最后一天") : t("每 {n} 个月的最后一天", { n });
      else text = n === 1 ? t("每月 {day} 日", { day: r.monthDay }) : t("每 {n} 个月的 {day} 日", { n, day: r.monthDay });
      break;
    default: text = n === 1 ? t("每年") : t("每 {n} 年", { n });
  }
  return r.whenDone ? t("{rule}（从完成日算）", { rule: text }) : text;
}

/// 日期标签：「12月10日 周四」/「Thu, Dec 10」（不同年份带年份）
export function shortDateLabel(d: string, today?: string): string {
  if (lang === "zh") return shortDate(d, today);
  const dt = new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)));
  if (isNaN(dt.getTime())) return d;
  const year = today && d.slice(0, 4) !== today.slice(0, 4);
  return dt.toLocaleDateString(locale, { weekday: "short", month: "short", day: "numeric", ...(year ? { year: "numeric" } : {}), timeZone: "UTC" });
}

/// 今天 / 明天 / 昨天，其余用 shortDateLabel
export function relDateLabel(d: string, today: string): string {
  if (d === today) return t("今天");
  if (d === addDay(today, 1)) return t("明天");
  if (d === addDay(today, -1)) return t("昨天");
  return shortDateLabel(d, today);
}

export type TaskItem = NoteTask & { noteId: string; path: string; rev: number };

interface TodoState {
  today: string;
  tasks: TaskItem[];
  closed: Set<string>;
  setClosed(groups: Set<string>): void;
  loaded: boolean;
  error: string | null;
  seq: number;
  refresh(): Promise<void>;
  toggle(t: TaskItem): Promise<{undo?: TaskUndo}>;
  setDate(t: TaskItem, field: DateField, value: string | null): Promise<{undo?: TaskUndo}>;
}

/// 浏览器本地的今天（服务器的 today 按用户时区，拉到之后用服务器的）
export const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

let inflight: Promise<void> | null = null;
let again = false;
let readingSeq: number | undefined;

// Only rebase across acknowledged edits from this page. A different device's
// revision is never inferred from the latest list or silently adopted.
type NoteQueue = { tail: Promise<void>; edits: Map<number, TaskUndo>; idle?: boolean; noteId: string };
const writes = new Map<string, NoteQueue>();
// Several mounted plan panels can observe the same notification. Wait for
// this library's queued edits before reconciling, including edits to different
// notes. Never let a read started before a click undo optimistic feedback.
let editGeneration = 0;
let reconcile: ReturnType<typeof setTimeout> | undefined;
let syncTimer: ReturnType<typeof setTimeout> | undefined;
function editing() {
  for (const [key,q] of writes) {
    if (!q.idle && key===JSON.stringify([auth.userId, auth.localLibraryId, q.noteId])) return true;
  }
  return false;
}

function reuseTasks(previous: TaskItem[], incoming: TaskItem[]) {
  const byLine = new Map(previous.map(t=>[JSON.stringify([t.noteId,t.line]), t]));
  let same = previous.length===incoming.length;
  const rows = incoming.map((task,i)=>{
    const old = byLine.get(JSON.stringify([task.noteId,task.line]));
    // The raw Markdown determines all parsed fields except optimistic flags.
    const row = old && old.rev===task.rev && old.path===task.path && old.raw===task.raw &&
      old.status===task.status && old.doneDate===task.doneDate ? old : task;
    if (previous[i]!==row) same=false;
    return row;
  });
  return same ? previous : rows;
}

function changeTask(item: TaskItem, action: "date" | "toggle", fields = {}) {
  const key = JSON.stringify([auth.userId, auth.localLibraryId, item.noteId]);
  const queue: NoteQueue = writes.get(key) ?? { tail: Promise.resolve(), edits: new Map(), noteId: item.noteId };
  editGeneration++;
  queue.idle = false;
  writes.set(key, queue);
  const save = queue.tail.then(async () => {
    if (auth.changed() || key !== JSON.stringify([auth.userId, auth.localLibraryId, item.noteId]))
      throw Error(t("请重新登录"));
    let { line, rev } = item;
    for (const [from, edit] of queue.edits) {
      if (from !== rev) continue;
      if (line === edit.line) throw Error(t("笔记已变化，请刷新"));
      if (line > edit.line) line += edit.after.length - 1;
      rev = edit.rev;
    }
    const result = await api<{undo?: TaskUndo}>("POST", "/notes/tasks/" + action, {
      id: item.noteId, rev, line, raw: item.raw, ...fields,
    });
    if (result.undo && result.undo.rev !== rev) queue.edits.set(rev, result.undo);
    return result;
  });
  const tail = queue.tail = save.then(() => {}, () => {});
  void tail.then(() => {
    // One reconciliation after the last queued edit of this note.
    if (tail !== queue.tail) return;
    queue.idle = true;
    if (!editing()) {
      clearTimeout(reconcile);
      reconcile=setTimeout(()=>void useTodos.getState().refresh(),80);
    }
  });
  return save;
}

export const useTodos = create<TodoState>((set, get) => ({
  today: localToday(),
  tasks: [],
  closed: closedTodoGroups(),
  setClosed: (closed) => {
    set({closed});
    try { localStorage.setItem("ardelva.todoClosed", JSON.stringify([...closed])); } catch { /* 隐私模式下保留本次会话的状态 */ }
  },
  loaded: false,
  error: null,
  seq: -1,
  refresh: async () => {
    clearTimeout(reconcile);
    clearTimeout(syncTimer);
    if (editing()) return; // the final writer schedules a fresh read
    if (inflight) { again = true; return inflight; }
    inflight = (async () => {
      try {
        do {
          again = false;
          const generation = editGeneration;
          const seq = useNotes.getState().seq;
          readingSeq = seq;
          try {
            const r = await api<{ today: string; tasks: TaskItem[] }>("GET", "/notes/tasks?all=1");
            // 请求期间有新的写入时等待下一次结果，避免先前的列表覆盖新状态。
            if (!again && generation===editGeneration) {
              // 列表读取失败或仍停在旧版本时，下一条勾选仍需沿用已确认的行号变更。
              for (const [key, queue] of writes) {
                if (!queue.idle) continue;
                if (key !== JSON.stringify([auth.userId, auth.localLibraryId, queue.noteId])) continue;
                if (!r.tasks.some(task => task.noteId === queue.noteId && queue.edits.has(task.rev))) writes.delete(key);
              }
              set({ today: r.today, tasks: reuseTasks(get().tasks,r.tasks), loaded: true, seq, error: null });
            }
          } catch (e) {
            if (!again && generation===editGeneration) set({ error: e instanceof Error ? e.message : String(e) });
          }
        } while (again);
      } finally { inflight = null; readingSeq = undefined; }
    })();
    return inflight;
  },
  toggle: async (t) => {
    // 先在界面上勾上，再等个人库提交
    const completing = t.status === " " || t.status === "/";
    const optimistic: TaskItem = { ...t, status: completing ? "x" : " ", done: completing, doneDate: completing ? get().today : null, cancelled: false };
    set({ tasks: get().tasks.map(x => x === t ? optimistic : x) });
    try {
      return await changeTask(t, "toggle");
    } catch (e) {
      // 即使断网后刷新也失败，仍立即恢复原项，不能覆盖这期间到达的新版本。
      set({ tasks: get().tasks.map(x => x === optimistic ? t : x) });
      throw e;
    }
  },
  setDate: async (t, field, value) => {
    return changeTask(t, "date", { field, value });
  },
}));

/// 笔记有变化就重新拉（用到待办的界面调用）
export function useTodoSync() {
  const seq = useNotes((s) => s.seq);
  const st = useTodos();
  useEffect(() => {
    if (useTodos.getState().seq === seq && !useTodos.getState().error) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      const current = useTodos.getState();
      if (readingSeq !== seq && (current.seq !== seq || current.error)) void current.refresh();
    }, 300);
    return () => clearTimeout(syncTimer);
  }, [seq]);
  return st;
}

let activeDatePopover: (() => void) | null = null;

/// 弹出可见的锚定日期选择浮层（放在 anchor 旁边）。选了日期回调 YYYY-MM-DD，清除回调 null；取消不触发回调
export function pickDate(anchor: HTMLElement, value: string | null, onPick: (v: string | null) => void) {
  activeDatePopover?.();
  const today = useTodos.getState().loaded ? useTodos.getState().today : localToday();
  const pop = document.createElement("div");
  pop.className = "date-popover";
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", t("选择到期日"));

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener("pointerdown", onOutside, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("resize", close);
    pop.remove();
    if (activeDatePopover === close) activeDatePopover = null;
  };
  const select = (v: string | null) => {
    close();
    onPick(v);
  };
  const onOutside = (e: PointerEvent) => {
    const target = e.target as Node | null;
    if (target && (pop.contains(target) || anchor.contains(target))) return;
    close();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };
  activeDatePopover = close;

  const quick = document.createElement("div");
  quick.className = "date-popover-quick";
  const presets: [string, string][] = [
    [t("今天"), today],
    [t("明天"), addDay(today, 1)],
    [t("下周一"), dateFromWord("下周一", today) ?? addDay(today, 7)],
  ];
  for (const [label, date] of presets) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `btn ghost sm date-popover-preset${value === date ? " active" : ""}`;
    btn.textContent = label;
    btn.addEventListener("mousedown", (e) => e.preventDefault());
    btn.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); select(date); });
    quick.append(btn);
  }

  const row = document.createElement("div");
  row.className = "date-popover-row";
  const input = document.createElement("input");
  input.type = "date";
  input.className = "input date-popover-input";
  input.value = value ?? "";
  input.setAttribute("aria-label", t("自定义日期"));
  input.addEventListener("change", () => {
    if (input.value) select(input.value);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && input.value) { e.preventDefault(); select(input.value); }
  });

  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "btn ghost sm date-popover-clear";
  clear.textContent = t("清除");
  clear.addEventListener("mousedown", (e) => e.preventDefault());
  clear.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); select(null); });

  row.append(input, clear);
  pop.append(quick, row);
  pop.addEventListener("mousedown", (e) => e.stopPropagation());

  const r = anchor.getBoundingClientRect();
  pop.style.position = "fixed";
  pop.style.zIndex = "1200";
  pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - 260))}px`;
  pop.style.top = `${Math.min(r.bottom + 6, window.innerHeight - 120)}px`;
  document.body.appendChild(pop);

  const rect = pop.getBoundingClientRect();
  const left = Math.max(8, Math.min(r.left, window.innerWidth - rect.width - 8));
  const top = r.bottom + 6 + rect.height <= window.innerHeight - 8
    ? r.bottom + 6
    : Math.max(8, r.top - rect.height - 6);
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;

  requestAnimationFrame(() => {
    if (closed) return;
    document.addEventListener("pointerdown", onOutside, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", close);
    input.focus();
  });
}

// MARK: 改期、快速添加、撤销（计划页、日历用）

/// 改期菜单的快捷选项：今天 / 明天 / 本周末（周六）/ 下周一
export function quickDates(today: string): { label: string; date: string }[] {
  const out: { label: string; date: string }[] = [];
  for (const [label, w] of [[t("今天"), "今天"], [t("明天"), "明天"], [t("本周末"), "周六"], [t("下周一"), "下周一"]] as const) {
    const d = dateFromWord(w, today);
    if (d) out.push({ label, date: d });
  }
  return out;
}

type TaskToast = (text: string, undo?: () => void) => void;
function savedTask(toast: TaskToast, text: string, undo?: TaskUndo) {
  toast(text, undo && (() => {
    void api("POST", "/notes/tasks/undo", undo)
      .catch(() => toast(t("无法撤销，请刷新并核对笔记。")))
      .finally(() => void useTodos.getState().refresh());
  }));
}

export async function toggleTask(task: TaskItem, toast: TaskToast) {
  const { undo } = await useTodos.getState().toggle(task);
  savedTask(toast, !task.done ? t("已完成：{text}", { text: plainTask(task.text) }) : t("已取消完成"), undo);
}

export async function rescheduleTask(task: TaskItem, due: string | null, toast: TaskToast) {
  const { undo } = await useTodos.getState().setDate(task, "due", due);
  savedTask(toast, due ? t("已改到 {date}", { date: relDateLabel(due, useTodos.getState().today) }) : t("已去掉日期"), undo);
}

function closedTodoGroups(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem("ardelva.todoClosed") ?? '["later","nodate"]')); }
  catch { return new Set(["later", "nodate"]); }
}

// 从任何页面添加后，切到待办时都能看到新写入的条目。
function revealAddedTasks(dates: (string | null)[]) {
  const {today, refresh, closed, setClosed} = useTodos.getState();
  void refresh();
  const next = new Set(closed);
  for (const due of dates) {
    const group = taskGroup({due, done: false, cancelled: false, scheduled: null, start: null}, today);
    if (group) next.delete(group);
  }
  if (next.size !== closed.size) setClosed(next);
}

/// App 独立待办屏的离线添加，末尾的 @明天 由本地笔记库解析。
export async function addTask(text: string, due: string | null) {
  const r = await api<{ line: string }>("POST", "/notes/tasks/add", { text, due: due ?? undefined });
  const savedDue = /📅 (\d{4}-\d{2}-\d{2})$/.exec(r.line)?.[1] ?? null;
  revealAddedTasks([savedDue]);
  return {line: r.line, due: savedDue};
}

export async function addPlannedTasks(items: PlannedTask[]) {
  await api("POST", "/notes/tasks/add", {items});
  revealAddedTasks(items.map(item => item.due));
}

/// [[链接|别名]] 显示成文字
export const plainTask = (text: string) => text.replace(/!?\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2").replace(/!?\[\[([^\]]+)\]\]/g, "$1");

/// 拖待办到日历时带的数据类型
export const TASK_MIME = "application/x-ardelva-task";
