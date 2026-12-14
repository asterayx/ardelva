import { useEffect, useRef, useState, type RefObject } from "react";
import { CalendarPlus, Loader2 } from "lucide-react";
import { auth } from "../../lib/api";
import { CalAPI, type CalSetup, type EventDraft } from "../../lib/calendar";
import { t } from "../../lib/i18n";
import { addPlannedTasks } from "../../lib/todo";
import { EventDialog, newEventFromDraft } from "../Calendar";
import { errorText, toast } from "../common";
import { isDictating } from "./dictation";
import { inspirationBody } from "./inspirationBody";
import type { EditorHandle } from "./NoteEditor";

export function InspirationTask({editor}: {editor: RefObject<EditorHandle | null>}) {
  const [setup, setSetup] = useState<CalSetup>();
  const [events, setEvents] = useState<EventDraft[]>([]);
  const [busy, setBusy] = useState(false);
  const added = useRef<{source: string; remaining: EventDraft[]} | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  async function schedule() {
    if (busy) return;
    const account = auth.userId;
    const current = () => alive.current && account === auth.userId;
    setBusy(true);
    try {
      const {view, original, body} = await inspirationBody(editor.current);
      if (!current()) return;
      // Resume an unfinished event preview without writing the same tasks again.
      if (added.current?.source !== body) {
        const result = await CalAPI.inspiration(body);
        if (!current()) return;
        if (view.state.doc.toString() !== original || isDictating(view)) throw Error(t("原文有改动，请重新添加"));
        const tasks = result.kind === "batch" ? result.tasks : result.kind === "task" ? [{text:result.text, due:result.due}] : [];
        const remaining = result.kind === "batch" ? result.events : result.kind === "event" ? [result.draft] : [];
        if (tasks.length) {
          if (tasks.some(item => !item.text)) throw Error(t("未识别到明确的日程或待办"));
          await addPlannedTasks(tasks);
          if (!current()) return;
          toast(tasks.length === 1 ? t("已添加待办") + " · " + tasks[0].text + (tasks[0].due ? " · " + tasks[0].due : "")
            : t("已添加 {n} 条待办", {n:tasks.length}));
        }
        added.current = {source:body, remaining};
        if (!remaining.length) return;
      }
      const pending = added.current.remaining;
      if (!pending.length) return toast(t("已添加到计划"));
      const calendars = await CalAPI.setup();
      if (!current()) return;
      if (!calendars.calendars.some(c => c.enabled && c.writable)) throw Error(t("请先配置可写的日历"));
      setSetup(calendars);
      setEvents(pending);
    } catch (e) {
      if (current()) toast(errorText(e));
    } finally {
      if (current()) setBusy(false);
    }
  }
  return <>
    <button className="icon-btn inspiration-plan" title={t("日程")} aria-label={t("日程")} disabled={busy} aria-busy={busy} onClick={schedule}>
      {busy ? <Loader2 size={16} className="spin"/> : <CalendarPlus size={16}/>}
    </button>
    {events.length > 0 && setup && <EventDialog key={events.length} value={newEventFromDraft(events[0])} setup={setup}
      onClose={() => setEvents([])}
      onDone={() => {
        const remaining = events.slice(1);
        if (added.current) added.current.remaining = remaining;
        setEvents(remaining);
        toast(t("已添加日程"));
      }} />}
  </>;
}
