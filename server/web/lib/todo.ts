// 网页端的待办：从服务器拉全部待办（笔记有变化时重新拉），勾选、改日期走服务器（服务器改笔记并保存）。
import { useEffect } from "react";
import { create } from "zustand";
import type { PlannedTask } from "./calendar";
import { api, auth } from "./api";
import { useStore } from "./store";
import { useNotes } from "./notes";
import { dateFromWord, shortDate, taskGroup, type NoteTask, type DateField } from "../../src/notes/todo";
import { lang, locale, t } from "./i18n";

const addDay = (d: string, n: number) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10) + n)).toISOString().slice(0, 10);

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

export type TaskItem = NoteTask & { noteId: string; path: string; rev: number; mailDetailId?: string };

interface TodoState {
  today: string;
  tasks: TaskItem[];
  closed: Set<string>;
  setClosed(groups: Set<string>): void;
  loaded: boolean;
  error: string | null;
  seq: number;
  mailVersion: number;
  refresh(): Promise<void>;
  toggle(t: TaskItem): Promise<void>;
  setDate(t: TaskItem, field: DateField, value: string | null): Promise<void>;
}

/// 浏览器本地的今天（服务器的 today 按用户时区，拉到之后用服务器的）
export const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

let inflight: Promise<void> | null = null;
let again = false;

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
  mailVersion: -1,
  refresh: async () => {
    if (inflight) { again = true; return inflight; }
    inflight = (async () => {
      try {
        do {
          again = false;
          const seq = useNotes.getState().seq;
          const mailVersion = useStore.getState().mailVersion;
          const account = auth.userId;
          // The server library already includes mail. In device mode only the
          // mail checker’s tasks come from the server, never local notes.
          const previous = get().tasks.filter(task => task.mailDetailId);
          const mail = auth.localLibrary && (mailVersion !== get().mailVersion || !!get().error)
            ? api<{tasks:TaskItem[]}>("GET", "/mail/tasks", undefined, {signal:AbortSignal.timeout(10000)})
              .catch(() => null)
            : null;
          try {
            const r = await api<{ today: string; tasks: TaskItem[] }>("GET", "/notes/tasks?all=1");
            let error: string | null = null;
            if (mail) {
              if (!again && account === auth.userId && !auth.changed()) set({today:r.today,tasks:[...r.tasks,...previous],loaded:true});
              const result = await mail;
              if (account !== auth.userId || auth.changed()) return;
              if (!result) error = t("邮件待办暂时无法同步");
              r.tasks = [...r.tasks, ...(result?.tasks ?? previous)];
            } else if (auth.localLibrary) r.tasks.push(...previous);
            // 请求期间有新的写入时等待下一次结果，避免先前的列表覆盖新状态。
            if (!again) set({ today: r.today, tasks: r.tasks, loaded: true, seq, mailVersion, error });
          } catch (e) {
            set({ error: e instanceof Error ? e.message : String(e) });
          }
        } while (again);
      } finally { inflight = null; }
    })();
    return inflight;
  },
  toggle: async (t) => {
    // 先在界面上勾上，再等服务器
    const completing = t.status === " " || t.status === "/";
    const optimistic: TaskItem = { ...t, status: completing ? "x" : " ", done: completing, cancelled: false };
    set({ tasks: get().tasks.map(x => x === t ? optimistic : x) });
    try {
      await changeTask(t, "toggle");
    } catch (e) {
      // 即使断网后刷新也失败，仍立即恢复原项，不能覆盖这期间到达的新版本。
      set({ tasks: get().tasks.map(x => x === optimistic ? t : x) });
      throw e;
    } finally { void get().refresh(); }
  },
  setDate: async (t, field, value) => {
    await changeTask(t, "date", {field, value}).finally(() => { void get().refresh(); });
  },
}));

function changeTask(task: TaskItem, action: "toggle" | "date", date?: {field:DateField; value:string|null}) {
  const data = {id:task.noteId, line:task.line, raw:task.raw, ...date};
  if (task.mailDetailId && auth.localLibrary) {
    return api("POST", "/mail/tasks", {...data, action})
      .finally(() => useStore.setState(s => ({mailVersion:s.mailVersion + 1})));
  }
  return api("POST", "/notes/tasks/" + action, data);
}

/// 笔记有变化就重新拉（用到待办的界面调用）
export function useTodoSync() {
  const seq = useNotes((s) => s.seq);
  const mailVersion = useStore(s => s.mailVersion);
  const st = useTodos();
  useEffect(() => {
    const state = useTodos.getState();
    if (state.seq === seq && state.mailVersion === mailVersion && !state.error) return;
    const t = setTimeout(() => void useTodos.getState().refresh(), 300);
    return () => clearTimeout(t);
  }, [seq, mailVersion]);
  return st;
}

/// 弹出系统的日期选择器（放在 anchor 旁边）。选了日期回调 YYYY-MM-DD，清除回调 null
export function pickDate(anchor: HTMLElement, value: string | null, onPick: (v: string | null) => void) {
  const input = document.createElement("input");
  input.type = "date";
  input.value = value ?? "";
  const r = anchor.getBoundingClientRect();
  Object.assign(input.style, { position: "fixed", left: `${r.left}px`, top: `${r.bottom}px`, width: "1px", height: "1px", opacity: "0", border: "0", padding: "0" });
  document.body.appendChild(input);
  let done = false;
  const finish = () => { if (!done) { done = true; setTimeout(() => input.remove(), 0); } };
  input.addEventListener("change", () => { onPick(input.value || null); finish(); });
  input.addEventListener("blur", finish);
  input.focus();
  try { input.showPicker(); } catch { input.click(); }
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

/// 同一条待办改动后在新列表里找回来（行号不变，按笔记 + 行号找）
const refind = (t: TaskItem) => useTodos.getState().tasks.find((x) => x.noteId === t.noteId && x.line === t.line);

/// 勾掉 / 取消，并在底部提示里给「撤销」
export async function toggleTask(task: TaskItem, toast: (text: string, undo?: () => void) => void) {
  const completing = !task.done;
  await useTodos.getState().toggle(task);
  toast(completing ? t("已完成：{text}", { text: plainTask(task.text) }) : t("已取消完成"), () => {
    const now = refind(task);
    if (now) void useTodos.getState().toggle(now).catch(() => undefined);
  });
}

/// 改到期日，并给「撤销」
export async function rescheduleTask(task: TaskItem, due: string | null, toast: (text: string, undo?: () => void) => void) {
  const old = task.due ?? null;
  await useTodos.getState().setDate(task, "due", due);
  toast(due ? t("已改到 {date}", { date: relDateLabel(due, useTodos.getState().today) }) : t("已去掉日期"), () => {
    const now = refind(task);
    if (now) void useTodos.getState().setDate(now, "due", old).catch(() => undefined);
  });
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
