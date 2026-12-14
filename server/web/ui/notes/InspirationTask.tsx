import { useEffect, useRef, useState, type RefObject } from "react";
import { CalendarPlus, Loader2 } from "lucide-react";
import { auth } from "../../lib/api";
import { CalAPI, type CalSetup, type EventDraft } from "../../lib/calendar";
import { t } from "../../lib/i18n";
import { addTask } from "../../lib/todo";
import { EventDialog, newEventFromDraft } from "../Calendar";
import { errorText, toast } from "../common";
import { isDictating } from "./dictation";
import { inspirationBody } from "./inspirationBody";
import type { EditorHandle } from "./NoteEditor";

export function InspirationTask({editor}: {editor: RefObject<EditorHandle | null>}) {
  const [event, setEvent] = useState<{setup: CalSetup; draft: EventDraft; source: string}>();
  const [busy, setBusy] = useState(false);
  const added = useRef<string | null>(null);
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
      if (added.current === body) return toast(t("已添加到计划"));
      const result = await CalAPI.quick(body, true);
      if (!current()) return;
      const setup = result.kind === "event" ? await CalAPI.setup() : null;
      if (!current()) return;
      if (view.state.doc.toString() !== original || isDictating(view)) throw Error(t("原文有改动，请重新添加"));
      if (result.kind === "task") {
        if (!result.text) throw Error(t("未识别到明确的日程或待办"));
        await addTask(result.text, result.due);
        if (current()) {
          added.current = body;
          toast(t("已添加待办") + " · " + result.text + (result.due ? " · " + result.due : ""));
        }
      } else {
        if (!setup?.calendars.some(c => c.enabled && c.writable)) throw Error(t("请先配置可写的日历"));
        setEvent({setup, draft: result.draft, source: body});
      }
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
    {event && <EventDialog value={newEventFromDraft(event.draft)} setup={event.setup} onClose={() => setEvent(undefined)}
      onDone={() => { added.current = event.source; setEvent(undefined); toast(t("已添加日程")); }} />}
  </>;
}
