// 「存为笔记」：把一条回答（或整段对话）存成一篇新笔记，或者追加到已有笔记末尾。
import { useEffect, useMemo, useState } from "react";
import { Link } from "wouter";
import { NotesAPI, baseName, useNotes, type NoteMeta } from "../../lib/notes";
import { Modal, errorText } from "../common";

export function SaveToNote({ convId, messageIds, defaultTitle, onClose }: {
  convId: string; messageIds?: string[]; defaultTitle: string; onClose: () => void;
}) {
  const notesMap = useNotes((s) => s.notes);
  const [mode, setMode] = useState<"new" | "append">("new");
  const [title, setTitle] = useState(defaultTitle);
  const [folder, setFolder] = useState("AI 对话");
  const [filter, setFilter] = useState("");
  const [target, setTarget] = useState<NoteMeta | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<NoteMeta | null>(null);

  useEffect(() => { if (!useNotes.getState().loaded) void useNotes.getState().refresh(); }, []);

  const mds = useMemo(() => Object.values(notesMap).filter((n) => n.kind === "md").sort((a, b) => b.mtime - a.mtime), [notesMap]);
  const folders = useMemo(() => {
    const s = new Set<string>(["AI 对话"]);
    for (const n of Object.values(notesMap)) {
      if (n.kind === "dir") s.add(n.path);
      const parts = n.path.split("/");
      for (let i = 1; i < parts.length; i++) s.add(parts.slice(0, i).join("/"));
    }
    return [...s].sort((a, b) => a.localeCompare(b, "zh-CN"));
  }, [notesMap]);
  const shown = mds.filter((n) => !filter || n.path.toLowerCase().includes(filter.toLowerCase()) || n.title.toLowerCase().includes(filter.toLowerCase())).slice(0, 50);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = mode === "append"
        ? await NotesAPI.fromChat({ convId, messageIds, appendTo: target!.path })
        : await NotesAPI.fromChat({ convId, messageIds, title: title.trim(), folder: folder.trim() });
      setDone(r.note);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };

  if (done) {
    return (
      <Modal title="已存为笔记" onClose={onClose} actions={<>
        <button className="btn ghost" onClick={onClose}>关闭</button>
        <Link href={`/notes/${done.id}`} className="btn primary" onClick={onClose}>打开笔记</Link>
      </>}>
        <p style={{ margin: 0 }}>{mode === "append" ? "已追加到" : "已保存到"}「{done.path}」，会同步到你的其他设备，也会进入助理的知识库。</p>
      </Modal>
    );
  }

  return (
    <Modal title={messageIds ? "存为笔记" : "整段对话存为笔记"} onClose={onClose} actions={<>
      <button className="btn ghost" onClick={onClose}>取消</button>
      <button className="btn primary" disabled={busy || (mode === "new" ? !title.trim() : !target)} onClick={submit}>{busy ? "正在保存…" : "保存"}</button>
    </>}>
      <div className="seg" role="tablist" style={{ marginBottom: 14 }}>
        <button className={mode === "new" ? "on" : ""} onClick={() => setMode("new")}>新建笔记</button>
        <button className={mode === "append" ? "on" : ""} onClick={() => setMode("append")} disabled={!mds.length}>追加到已有笔记</button>
      </div>
      {error && <p className="error-text">{error}</p>}
      {mode === "new" ? (
        <>
          <label className="field-label">标题</label>
          <input className="input" autoFocus value={title} onChange={(e) => setTitle(e.target.value)} />
          <label className="field-label" style={{ marginTop: 12 }}>文件夹</label>
          <input className="input" list="note-folders" value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="留空放在最外层" />
          <datalist id="note-folders">{folders.map((f) => <option key={f} value={f} />)}</datalist>
        </>
      ) : (
        <>
          <input className="input" autoFocus placeholder="搜索笔记" value={filter} onChange={(e) => setFilter(e.target.value)} />
          <div className="pick-list">
            {shown.map((n) => (
              <button key={n.id} className={target?.id === n.id ? "active" : ""} onClick={() => setTarget(n)}>
                <b>{baseName(n.path)}</b><small>{n.path}</small>
              </button>
            ))}
          </div>
        </>
      )}
    </Modal>
  );
}
