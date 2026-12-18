import { details } from "../notes/gtd";
interface CalEvent {
  id: string;
  noteId?: string;
  start: number;
  title: string;
  status: string | null;
  reminder?: number | null;
}
import type { NoteTask } from "../notes/todo";

export interface Reminder {
  key: string;
  at: number;
  title: string;
}
export function reminders(events: CalEvent[], tasks: (NoteTask & { noteId: string })[]) {
  const items: Reminder[] = [];
  for (const e of events) {
    if (e.reminder == null || e.status === "CANCELLED") continue;
    const at = e.start - e.reminder * 60000;
    items.push({ key: JSON.stringify(["event", e.noteId, e.id.split(":").at(-1), at]), at, title: e.title });
  }
  for (const task of tasks) {
    if (task.done || task.cancelled || !task.blockId) continue;
    const raw = details(task.raw).remind.split("|")[0];
    if (!/(Z|[+-]\d\d:\d\d)$/.test(raw)) continue;
    const at = Date.parse(raw);
    if (Number.isFinite(at))
      items.push({ key: JSON.stringify(["task", task.noteId, task.blockId, at]), at, title: task.text });
  }
  return items.sort((a, b) => a.at - b.at);
}
