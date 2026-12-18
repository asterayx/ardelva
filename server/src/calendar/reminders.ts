import { wall } from "./personal";
import { details, stageOf } from "../notes/gtd";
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
export function reminders(events: CalEvent[], tasks: (NoteTask & { noteId: string })[], zone = "UTC") {
  const items: Reminder[] = [];
  for (const e of events) {
    if (e.reminder == null || e.status === "CANCELLED") continue;
    const at = e.start - e.reminder * 60000;
    items.push({ key: JSON.stringify(["event", e.noteId, e.id.split(":").at(-1), at]), at, title: e.title });
  }
  for (const task of tasks) {
    if (task.done || task.cancelled || !task.blockId) continue;
    const { follow, remind } = details(task.raw);
    const raw = remind.split("|")[0];
    let at: number;
    if (raw && /(Z|[+-]\d\d:\d\d)$/.test(raw)) at = Date.parse(raw);
    else if (!raw && stageOf(task.raw) === "waiting" && /^\d{4}-\d\d-\d\d$/.test(follow)) {
      // Only a waiting follow-up gets a default hour. A due date by itself stays silent.
      try {
        at = wall(follow, "09:00", zone);
      } catch {
        continue;
      }
    } else continue;
    if (Number.isFinite(at))
      items.push({ key: JSON.stringify(["task", task.noteId, task.blockId, at]), at, title: task.text });
  }
  return items.sort((a, b) => a.at - b.at);
}

// Synced Apple alerts have one system-notification owner. Browser-only devices keep their own alerts.
export function deviceOwnsAlerts(local: boolean, apple: boolean, push: boolean) {
  return local || !apple || !push;
}
