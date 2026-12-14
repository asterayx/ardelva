import { splitFrontmatterBlock } from "../../../src/notes/properties";
import { t } from "../../lib/i18n";
import { isDictating } from "./dictation";
import type { EditorHandle } from "./NoteEditor";

// Both actions use the whole, saved Markdown body, regardless of the cursor or selection.
export async function inspirationBody(handle: EditorHandle | null) {
  if (!handle?.view) throw Error(t("请先保存原文"));
  if (isDictating(handle.view)) throw Error(t("请先完成听写"));
  if (!await handle.saveNow()) throw Error(t("请先保存原文"));
  const original = handle.view.state.doc.toString();
  const body = original.slice(splitFrontmatterBlock(original)?.end ?? 0);
  if (!body.trim()) throw Error(t("请先输入内容"));
  return {view: handle.view, original, body};
}
