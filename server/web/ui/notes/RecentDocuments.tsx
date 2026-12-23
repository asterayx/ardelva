import { useMemo } from "react";
import { useLocation } from "wouter";
import { newPersonalTable } from "../../lib/libraryNavigation";
import { FilePlus, Pin, Table2 } from "lucide-react";
import { t } from "../../lib/i18n";
import { baseName, type NoteMeta } from "../../lib/notes";
import { usePins } from "../../lib/pins";
import { formatTime } from "../common";
import {HomeTree} from "./Tree";
import { documentsOnly,inFolder, useSpecialFolders } from "./special";
import { NoteIcon } from "./NoteIcon";

export function LibraryCreateActions({ create, primary = false }: { create: () => void; primary?: boolean }) {
  const [, navigate] = useLocation();
  return <div className="notes-home-actions">
    <button className={primary ? "btn primary sm" : "btn sm"} onClick={create}><FilePlus size={15} />{t("新建页面")}</button>
    <button className="btn sm" onClick={() => newPersonalTable(navigate)}><Table2 size={15} />{t("新建表格")}</button>
  </div>;
}

export function RecentDocuments({ notes, open, create }: {
  notes: NoteMeta[]; open: (note: NoteMeta) => void; create: () => void;
}) {
  const folders = useSpecialFolders();
  const files=useMemo(()=>documentsOnly(notes,folders),[notes,folders]);
  const pins = usePins(s => s.items);
  const { docs, pinned } = useMemo(() => {
    const pinned = new Set(pins.filter(p => p.kind === "note").map(p => p.id));
    // Keep a stable top 20 without allocating and sorting the whole library.
    const docs: NoteMeta[] = [];
    const compare = (a:NoteMeta,b:NoteMeta) =>
      Number(pinned.has(b.id))-Number(pinned.has(a.id)) || b.mtime-a.mtime;
    for (const note of notes) {
      if (note.kind!=="md" || (docs.length===20 && compare(note,docs[19])>=0)) continue;
      if (inFolder(note.path,folders.templates) || inFolder(note.path,folders.skills)) continue;
      let pos=docs.length;
      while (pos && compare(note,docs[pos-1])<0) pos--;
      docs.splice(pos,0,note);
      if (docs.length>20) docs.pop();
    }
    return { docs, pinned };
  }, [notes, folders, pins]);
  return <section className="recent-docs">
    <LibraryCreateActions create={create} />
    <HomeTree notes={files}/>
    {!!docs.length && <h2 className="library-section-title">{t("最近编辑")}</h2>}
    {docs.map(n => <button className="recent-doc" key={n.id} onClick={() => open(n)}>
      <NoteIcon icon={n.icon} size={18} />
      <span><b>{n.title || baseName(n.path)}</b><small>{n.path}</small></span>
      {pinned.has(n.id) && <Pin size={14} aria-label={t("已置顶")} />}
      <small>{formatTime(n.mtime)}</small>
    </button>)}
  </section>;
}
