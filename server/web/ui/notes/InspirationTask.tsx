import type { RefObject } from "react";
import { CalendarPlus, Loader2 } from "lucide-react";
import { t } from "../../lib/i18n";
import { usePlanCapture } from "../PlanCapture";
import { isDictating } from "./dictation";
import { inspirationBody } from "./inspirationBody";
import type { EditorHandle } from "./NoteEditor";

export function InspirationTask({editor}: {editor: RefObject<EditorHandle | null>}) {
  const {busy, schedule, dialogs} = usePlanCapture(async () => {
    const {view, original, body} = await inspirationBody(editor.current);
    return {body, validate() {
      if (view.state.doc.toString() !== original || isDictating(view)) throw Error(t("原文有改动，请重新添加"));
    }};
  });
  return <>
    <button className="icon-btn inspiration-plan" title={t("日程")} aria-label={t("日程")} disabled={busy} aria-busy={busy} onClick={() => void schedule()}>
      {busy ? <Loader2 size={16} className="spin"/> : <CalendarPlus size={16}/>}
    </button>
    {dialogs}
  </>;
}
