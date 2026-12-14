import { useEffect, useRef, useState, type RefObject } from "react";
import { Languages } from "lucide-react";
import { TRANSLATE_LANGUAGES } from "../../../src/protocol";
import { splitFrontmatterBlock } from "../../../src/notes/properties";
import { API, auth } from "../../lib/api";
import { t } from "../../lib/i18n";
import { NotesAPI, baseName, parentDir, type NoteMeta } from "../../lib/notes";
import { newNotePath } from "../../lib/personalNote";
import { Modal, errorText, toast } from "../common";
import { useTranslateTarget } from "../useTranslateTarget";
import { isDictating } from "./dictation";
import type { EditorHandle } from "./NoteEditor";

type Props = { note: NoteMeta; editor: RefObject<EditorHandle | null>; open: (note: NoteMeta) => void };

export function TranslateNote(props: Props) {
  const [show, setShow] = useState(false);
  return <>
    <button className="icon-btn" title={t("翻译")} aria-label={t("翻译")} onClick={() => setShow(true)}>
      <Languages size={16} />
    </button>
    {show && <TranslationDialog {...props} close={() => setShow(false)} />}
  </>;
}

function TranslationDialog({note, editor, open, close}: Props & {close: () => void}) {
  const {lang, chooseTarget} = useTranslateTarget();
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => () => request.current?.abort(), []);

  async function translate() {
    if (request.current) return;
    const controller = request.current = new AbortController();
    const account = auth.userId;
    const handle = editor.current;
    setError("");
    setBusy(true);
    try {
      if (!handle?.view) throw Error(t("请先保存原文"));
      if (isDictating(handle.view)) throw Error(t("请先完成听写"));
      if (!await handle.saveNow()) throw Error(t("请先保存原文"));
      const original = handle.view.state.doc.toString();
      const body = original.slice(splitFrontmatterBlock(original)?.end ?? 0);
      if (!body.trim()) throw Error(t("请先输入内容"));
      controller.signal.throwIfAborted();
      if (account !== auth.userId) return;
      const text = await API.translate({text:body, target:lang, document:true}, {signal:controller.signal});
      controller.signal.throwIfAborted();
      if (account !== auth.userId) return;
      if (handle.view.state.doc.toString() !== original || isDictating(handle.view)) throw Error(t("原文有改动，请重新翻译"));
      if (!text.trim()) throw Error(t("译文为空"));
      const suffix = lang === "auto" ? t("译文") : lang;
      const path = newNotePath(parentDir(note.path) || "", baseName(note.path).slice(0, 66) + " - " + suffix);
      const saved = await NotesAPI.save({path, baseRev:0, content:text});
      if (controller.signal.aborted || account !== auth.userId) return;
      close();
      toast(saved.note.path);
      open(saved.note);
    } catch (e) {
      if (!controller.signal.aborted) setError(errorText(e));
    } finally {
      request.current = null;
      setBusy(false);
    }
  }
  return <Modal title={t("翻译")} onClose={close} actions={<>
    <button className="btn" onClick={close}>{busy ? t("停止") : t("取消")}</button>
    <button className="btn primary" disabled={busy} onClick={translate}>{busy ? t("正在翻译…") : t("生成译文")}</button>
  </>}>
    <label>{t("目标语言")} <select className="select" disabled={busy} value={lang} onChange={e => chooseTarget(e.target.value)}>
      {TRANSLATE_LANGUAGES.map(l => <option value={l.code} key={l.code}>{t(l.name)}</option>)}
    </select></label>
    <p className="hint">{t("译文将另存到同一文件夹，原文保留。")}</p>
    {error && <p role="alert" className="error-text">{error}</p>}
  </Modal>;
}
