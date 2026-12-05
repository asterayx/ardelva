// 「记一笔」：随时把一句话记到今日手帐的随手记（⌘⇧J）。Enter 记下，Shift+Enter 换行。
import { useState } from "react";
import { NotesAPI, type NoteMeta } from "../../lib/notes";
import { Modal, errorText } from "../common";

export function JotDialog({ onClose, onDone }: { onClose: () => void; onDone: (note: NoteMeta) => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    setErr(null);
    try { const r = await NotesAPI.jot(text); onDone(r.note); onClose(); }
    catch (e) { setErr(errorText(e)); setBusy(false); }
  };
  return (
    <Modal title="记一笔到今日手帐" onClose={onClose} actions={<>
      <button className="btn ghost" onClick={onClose}>取消</button>
      <button className="btn primary" disabled={!text.trim() || busy} onClick={() => void submit()}>记下</button>
    </>}>
      <textarea className="input jot-input" autoFocus rows={4} value={text} placeholder="想到什么就记什么，会带上时间记在「随手记」里。之后可以转成页面、并入已有页面或写成博客。"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(); } }} />
      {err && <p className="error-text">{err}</p>}
    </Modal>
  );
}
