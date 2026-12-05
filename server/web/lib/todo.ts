// 网页端的待办：从服务器拉全部待办（笔记有变化时重新拉），勾选、改日期走服务器（服务器改笔记并保存）。
import { useEffect } from "react";
import { create } from "zustand";
import { api } from "./api";
import { useNotes } from "./notes";
import type { NoteTask, DateField } from "../../src/notes/todo";

export type TaskItem = NoteTask & { noteId: string; path: string; rev: number };

interface TodoState {
  today: string;
  tasks: TaskItem[];
  loaded: boolean;
  seq: number;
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

export const useTodos = create<TodoState>((set, get) => ({
  today: localToday(),
  tasks: [],
  loaded: false,
  seq: -1,
  refresh: async () => {
    if (inflight) return inflight;
    const seq = useNotes.getState().seq;
    inflight = (async () => {
      try {
        const r = await api<{ today: string; tasks: TaskItem[] }>("GET", "/notes/tasks?all=1");
        set({ today: r.today, tasks: r.tasks, loaded: true, seq });
      } finally { inflight = null; }
    })();
    return inflight;
  },
  toggle: async (t) => {
    // 先在界面上勾上，再等服务器
    const completing = t.status === " " || t.status === "/";
    set({ tasks: get().tasks.map((x) => x === t ? { ...x, status: completing ? "x" : " ", done: completing, cancelled: false } : x) });
    await api("POST", "/notes/tasks/toggle", { id: t.noteId, line: t.line, raw: t.raw }).finally(() => { void get().refresh(); });
  },
  setDate: async (t, field, value) => {
    await api("POST", "/notes/tasks/date", { id: t.noteId, line: t.line, raw: t.raw, field, value }).finally(() => { void get().refresh(); });
  },
}));

/// 笔记有变化就重新拉（用到待办的界面调用）
export function useTodoSync() {
  const seq = useNotes((s) => s.seq);
  const st = useTodos();
  useEffect(() => {
    if (useTodos.getState().seq === seq) return;
    const t = setTimeout(() => void useTodos.getState().refresh().catch(() => undefined), 300);
    return () => clearTimeout(t);
  }, [seq]);
  return st;
}

export const TodoAPI = {
  feed: () => api<{ url: string | null }>("GET", "/notes/tasks/feed"),
  resetFeed: () => api<{ url: string | null }>("POST", "/notes/tasks/feed"),
  disableFeed: () => api<{ url: string | null }>("DELETE", "/notes/tasks/feed"),
};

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
