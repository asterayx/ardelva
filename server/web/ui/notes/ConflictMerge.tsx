// 冲突副本：打开原文或某个副本时上方提示「有 N 个冲突副本」，点「合并」把副本并回原文（src/notes/merge.ts 的 absorbCopies：
// 同一处取写得最完整的版本，副本独有的补进来，删掉的不丢），预览改动后接受：写进原文，副本移进回收站。
import { useEffect, useMemo, useState } from "react";
import { useLocation } from "wouter";
import { Check, GitMerge, Loader2 } from "lucide-react";
import { absorbCopies } from "../../../src/notes/merge";
import { conflictOriginal } from "../../../src/notes/paths";
import { NotesAPI, baseName, useNotes, type NoteMeta } from "../../lib/notes";
import { compactDiff, lineDiff } from "../../lib/linediff";
import { Modal, errorText } from "../common";
import { t } from "../../lib/i18n";
import type { EditorHandle } from "./NoteEditor";

export function ConflictBar({ note, editor }: { note: NoteMeta; editor: () => EditorHandle | null }) {
  const notesMap = useNotes((s) => s.notes);
  const [open, setOpen] = useState(false);
  const origPath = conflictOriginal(note.path) ?? note.path;
  const { original, copies } = useMemo(() => {
    const all = Object.values(notesMap).filter((n) => n.kind === "md" && !n.deleted);
    return { original: all.find((n) => n.path === origPath), copies: all.filter((n) => conflictOriginal(n.path) === origPath) };
  }, [notesMap, origPath]);
  if (!original || !copies.length) return null;
  const isCopy = note.id !== original.id;
  return (
    <div className="meeting-bar conflict-bar">
      <span>{isCopy
        ? t("这是「{name}」的冲突副本（同一篇在别处写出的另一个版本）。", { name: baseName(original.path) })
        : t("这篇有 {n} 个冲突副本（同一篇在别处写出的其他版本）。", { n: copies.length })}</span>
      <button className="btn sm" onClick={() => setOpen(true)}><GitMerge size={13} />{isCopy ? t("合并回原文…") : t("合并副本…")}</button>
      {open && <MergeModal original={original} copies={copies} editor={note.id === original.id ? editor : () => null} onClose={() => setOpen(false)} />}
    </div>
  );
}

function MergeModal({ original, copies, editor, onClose }: { original: NoteMeta; copies: NoteMeta[]; editor: () => EditorHandle | null; onClose: () => void }) {
  const [, navigate] = useLocation();
  const [state, setState] = useState<{ k: "loading" } | { k: "ready"; before: string; after: string; rev: number } | { k: "error"; msg: string }>({ k: "loading" });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let off = false;
    void (async () => {
      try {
        const o = await NotesAPI.read(original.id);
        const cs = await Promise.all(copies.map(async (c) => ({ path: c.path, content: (await NotesAPI.read(c.id)).content ?? "" })));
        const before = o.content ?? "";
        if (!off) setState({ k: "ready", before, after: absorbCopies(before, cs), rev: o.note.rev });
      } catch (e) { if (!off) setState({ k: "error", msg: errorText(e) }); }
    })();
    return () => { off = true; };
  }, [original.id, copies]);

  const diff = useMemo(() => state.k === "ready" ? compactDiff(lineDiff(state.before, state.after)) : [], [state]);

  const accept = async () => {
    if (state.k !== "ready") return;
    setBusy(true);
    try {
      const h = editor();
      if (h?.view) {
        // 原文正开着：写进编辑器（编辑器自己保存，⌘Z 可以撤销）
        if (h.view.state.doc.toString() !== state.before) throw new Error(t("原文在这期间改过了，请关掉再合并一次"));
        if (state.after !== state.before) h.replaceAll(state.after, 0);
      } else if (state.after !== state.before) {
        const r = await NotesAPI.save({ id: original.id, path: original.path, baseRev: state.rev, content: state.after });
        if (r.conflict) throw new Error(t("原文在这期间改过了，请关掉再合并一次"));
      }
      for (const c of copies) await NotesAPI.remove({ id: c.id });
      onClose();
      navigate(`/notes/${original.id}`);
    } catch (e) {
      setState({ k: "error", msg: errorText(e) });
    } finally { setBusy(false); }
  };

  return (
    <Modal title={t("合并冲突副本")} onClose={onClose} actions={<>
      <button className="btn ghost" onClick={onClose}>{t("取消")}</button>
      {state.k === "ready" && <button className="btn primary" disabled={busy} onClick={() => void accept()}><Check size={14} />{t("合并并删除副本")}</button>}
    </>}>
      <div className="enhance-modal">
        {state.k === "loading" && <p className="muted"><Loader2 size={14} className="spin" /> {t("正在读取…")}</p>}
        {state.k === "error" && <div className="todo-err">{state.msg}</div>}
        {state.k === "ready" && (
          <>
            <p className="ai-edit-summary">{t("同一处取写得最完整的版本，副本里多出来的内容补进原文，原文里有的不会删。下面是原文会有的改动；副本移进回收站，30 天内可以恢复。")}</p>
            {state.after === state.before
              ? <p className="muted">{t("副本里的内容原文都有了，直接删掉副本就行。")}</p>
              : <div className="ai-diff enhance-diff">
                  {diff.map((d, i) => d.kind === "skip"
                    ? <div key={i} className="ai-diff-skip">⋯ {t("{n} 行没变", { n: d.count })}</div>
                    : <div key={i} className={`ai-diff-line ${d.kind}`}><span>{d.kind === "add" ? "+" : d.kind === "del" ? "−" : " "}</span>{d.text || " "}</div>)}
                </div>}
          </>
        )}
      </div>
    </Modal>
  );
}
