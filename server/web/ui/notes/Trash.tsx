// 回收站：删掉的笔记、附件、文件夹在这里保留一段时间（设置里可以改天数），可以恢复或彻底删除。
// 删文件夹时连同里面的内容算一项，恢复时一起放回去；原位置已经有东西时自动改名。
import { useEffect, useState } from "react";
import { FileText, Folder, Paperclip, RotateCcw, Trash2 } from "lucide-react";
import { NotesAPI, type TrashEntry } from "../../lib/notes";
import { Modal, errorText, formatSize, formatTime, useConfirm } from "../common";

const icon = (k: string) => (k === "dir" ? <Folder size={15} /> : k === "md" ? <FileText size={15} /> : <Paperclip size={15} />);
const label = (p: string) => p.replace(/\.md$/i, "");

function left(expiresAt: number | null): string {
  if (expiresAt === null) return "一直保留";
  const d = Math.ceil((expiresAt - Date.now()) / 86_400_000);
  return d <= 1 ? "今天到期" : `还剩 ${d} 天`;
}

export function TrashModal({ onClose, onOpen }: { onClose: () => void; onOpen: (id: string) => void }) {
  const [data, setData] = useState<{ days: number; entries: TrashEntry[] } | null>(null);
  const [sel, setSel] = useState<TrashEntry | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = useConfirm();

  const load = () => NotesAPI.trash().then((d) => { setData(d); setSel((s) => d.entries.find((e) => e.id === s?.id) ?? d.entries[0] ?? null); }).catch((e) => setError(errorText(e)));
  useEffect(() => { void load(); }, []);
  useEffect(() => {
    setPreview(null);
    const first = sel?.items.find((i) => i.kind === "md");
    if (sel && sel.kind === "md" && first) NotesAPI.trashFile(first.id).then((r) => setPreview(r.content)).catch(() => undefined);
  }, [sel]);

  const run = async (f: () => Promise<unknown>) => {
    setBusy(true); setError(null);
    try { await f(); await load(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const restore = (e: TrashEntry) => run(async () => {
    const out = await NotesAPI.restore([e.id]);
    const top = out.find((n) => n.kind !== "dir");
    if (out.length === 1 && top) { onOpen(top.id); onClose(); }
  });
  const purge = async (e: TrashEntry) => {
    if (!(await confirm.ask(`彻底删除「${label(e.path)}」？`, { body: "彻底删除后就找不回来了，历史版本也一起删除。", confirm: "彻底删除", danger: true }))) return;
    await run(() => NotesAPI.purge([e.id]));
  };
  const empty = async () => {
    if (!(await confirm.ask("清空回收站？", { body: `里面的 ${data?.entries.length ?? 0} 项会被彻底删除，找不回来。`, confirm: "清空", danger: true }))) return;
    await run(() => NotesAPI.emptyTrash());
  };

  return (
    <Modal title="回收站" onClose={onClose} actions={<>
      {!!data?.entries.length && <button className="btn ghost danger-text" disabled={busy} onClick={() => void empty()}>清空回收站</button>}
      <span className="spacer" />
      <button className="btn ghost" onClick={onClose}>关闭</button>
      {sel && <button className="btn primary" disabled={busy} onClick={() => void restore(sel)}><RotateCcw size={14} />恢复</button>}
    </>}>
      {confirm.node}
      {error && <p className="error-text">{error}</p>}
      <p className="page-sub">删掉的笔记、附件和文件夹在这里{data ? (data.days < 0 ? "一直保留，直到你清空" : `保留 ${data.days} 天`) : ""}，可以恢复到原来的位置。天数在 笔记设置 里改。</p>
      {!data ? <div className="muted">正在载入…</div> : !data.entries.length ? (
        <div className="trash-empty"><Trash2 size={26} strokeWidth={1.4} /><p>回收站是空的</p></div>
      ) : (
        <div className="trash">
          <div className="trash-list">
            {data.entries.map((e) => (
              <button key={e.id} className={sel?.id === e.id ? "active" : ""} onClick={() => setSel(e)}>
                {icon(e.kind)}
                <span className="trash-name"><b>{label(e.path.split("/").pop()!)}</b><small>{label(e.path)}{e.kind === "dir" ? ` · ${e.count} 个文件` : ""}</small></span>
                <small className="trash-when">{formatTime(e.deletedAt)}<br />{left(e.expiresAt)}</small>
              </button>
            ))}
          </div>
          <div className="trash-view">
            {sel && (
              <>
                <div className="trash-view-head">
                  <b>{label(sel.path)}</b>
                  <small>删除于 {formatTime(sel.deletedAt)} · {formatSize(sel.size)}</small>
                  <span className="spacer" />
                  <button className="btn ghost sm danger-text" disabled={busy} onClick={() => void purge(sel)}><Trash2 size={13} />彻底删除</button>
                </div>
                {sel.kind === "dir" ? (
                  <ul className="trash-items">{sel.items.map((i) => <li key={i.id}>{icon(i.kind)}{label(i.path.slice(sel.path.length + 1)) || label(i.path)}</li>)}</ul>
                ) : sel.kind === "md" ? (
                  <pre className="history-view">{preview ?? "…"}</pre>
                ) : (
                  <p className="muted">附件 · {formatSize(sel.size)}。恢复后可以打开查看。</p>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
