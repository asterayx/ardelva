// 「存为笔记」：把一条回答（或整段对话）存成一篇新笔记，或者追加到已有笔记末尾。
import { lang, t } from "../../lib/i18n";
import { existsIn, localName } from "../../../src/notes/lang";
import { useEffect, useMemo, useState } from "react";
import { Link } from "wouter";
import { NotesAPI, baseName, useNotes, type NoteMeta } from "../../lib/notes";
import { Modal, errorText } from "../common";

/// Markdown 文件直接存为正文。其他文件和代码块由 build 先存附件（和预览截图）。
export type ClipSource = { markdownKey: string } | { build: (name: string) => Promise<string>; note: string };

export function SaveToNote({ convId, messageIds, defaultTitle, onClose, clip }: {
  convId: string; messageIds?: string[]; defaultTitle: string; onClose: () => void; clip?: ClipSource;
}) {
  const notesMap = useNotes((s) => s.notes);
  const attachment = clip && "build" in clip ? clip : null;
  const [mode, setMode] = useState<"new" | "append">("new");
  const [title, setTitle] = useState(defaultTitle);
  // 默认文件夹：AI 对话（英文账号 AI chats，已有「AI 对话」时接着用它）
  const defaultFolder = useMemo(() => localName("aiChats", lang, existsIn(Object.values(useNotes.getState().notes).filter((n) => !n.deleted).map((n) => n.path))), []);
  const [folder, setFolder] = useState(defaultFolder);
  const [filter, setFilter] = useState("");
  const [target, setTarget] = useState<NoteMeta | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<NoteMeta | null>(null);

  useEffect(() => { if (!useNotes.getState().loaded) void useNotes.getState().refresh(); }, []);

  const mds = useMemo(() => Object.values(notesMap).filter((n) => n.kind === "md").sort((a, b) => b.mtime - a.mtime), [notesMap]);
  const folders = useMemo(() => {
    const s = new Set<string>([defaultFolder]);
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
      if (clip) {
        const source = "markdownKey" in clip ? clip : { markdown: await clip.build(title.trim()) };
        const destination = mode === "append" ? { appendTo: target!.path } : { title: title.trim(), folder: folder.trim() };
        const r = await NotesAPI.clip({ convId, ...source, ...destination });
        setDone(r.note);
        return;
      }
      const r = mode === "append"
        ? await NotesAPI.fromChat({ convId, messageIds, appendTo: target!.path })
        : await NotesAPI.fromChat({ convId, messageIds, title: title.trim(), folder: folder.trim() });
      setDone(r.note);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };

  if (done) {
    return (
      <Modal title={t("已存为笔记")} onClose={onClose} actions={<>
        <button className="btn ghost" onClick={onClose}>{t("关闭")}</button>
        <Link href={`/notes/${done.id}`} className="btn primary" onClick={onClose}>{t("打开笔记")}</Link>
      </>}>
        <p style={{ margin: 0 }}>{mode === "append" ? t("已追加到「{path}」，会同步到你的其他设备，也会进入助理的知识库。", { path: done.path }) : t("已保存到「{path}」，会同步到你的其他设备，也会进入助理的知识库。", { path: done.path })}</p>
      </Modal>
    );
  }

  return (
    <Modal title={clip ? t("存到笔记") : messageIds ? t("存为笔记") : t("整段对话存为笔记")} onClose={onClose} actions={<>
      <button className="btn ghost" onClick={onClose}>{t("取消")}</button>
      <button className="btn primary" disabled={busy || ((mode === "new" || !!attachment) && !title.trim()) || (mode === "append" && !target)} onClick={submit}>{busy ? (attachment ? t("正在存附件和截图…") : t("正在保存…")) : t("保存")}</button>
    </>}>
      {attachment && <p className="muted" style={{ marginTop: 0 }}>{attachment.note}</p>}
      <div className="seg" role="tablist" style={{ marginBottom: 14 }}>
        <button className={mode === "new" ? "on" : ""} onClick={() => setMode("new")}>{t("新建笔记")}</button>
        <button className={mode === "append" ? "on" : ""} onClick={() => setMode("append")} disabled={!mds.length}>{t("追加到已有笔记")}</button>
      </div>
      {error && <p className="error-text">{error}</p>}
      {mode === "new" ? (
        <>
          <label className="field-label">{attachment ? t("标题（也是附件的名称）") : t("标题")}</label>
          <input className="input" autoFocus value={title} onChange={(e) => setTitle(e.target.value)} />
          <label className="field-label" style={{ marginTop: 12 }}>{t("文件夹")}</label>
          <input className="input" list="note-folders" value={folder} onChange={(e) => setFolder(e.target.value)} placeholder={t("留空放在最外层")} />
          <datalist id="note-folders">{folders.map((f) => <option key={f} value={f} />)}</datalist>
        </>
      ) : (
        <>
          {attachment && <>
            <label className="field-label">{t("附件名称")}</label>
            <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} style={{ marginBottom: 12 }} />
          </>}
          <input className="input" autoFocus placeholder={t("搜索笔记")} value={filter} onChange={(e) => setFilter(e.target.value)} />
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
