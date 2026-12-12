import { useMemo } from "react";
import { FilePlus, Pin } from "lucide-react";
import { t } from "../../lib/i18n";
import { baseName, type NoteMeta } from "../../lib/notes";
import { usePins } from "../../lib/pins";
import { formatTime } from "../common";
import { inFolder, useSpecialFolders } from "./special";
import { NoteIcon } from "./NoteIcon";

export function RecentDocuments({ notes, open, create }: {
  notes: NoteMeta[]; open: (note: NoteMeta) => void; create: () => void;
}) {
  const folders = useSpecialFolders();
  const pins = usePins(s => s.items);
  const { docs, pinned } = useMemo(() => {
    const pinned = new Set(pins.filter(p => p.kind === "note").map(p => p.id));
    const docs = notes.filter(n => n.kind === "md" && !inFolder(n.path, folders.templates) && !inFolder(n.path, folders.skills));
    docs.sort((a,b) => Number(pinned.has(b.id)) - Number(pinned.has(a.id)) || b.mtime - a.mtime);
    return { docs: docs.slice(0, 20), pinned };
  }, [notes, folders, pins]);
  return <section className="recent-docs">
    <div className="notes-home-actions">
      <button className="btn sm" onClick={create}><FilePlus size={15} />{t("新建页面")}</button>
    </div>
    {!docs.length && <div className="empty">{t("还没有笔记")}</div>}
    {docs.map(n => <button className="recent-doc" key={n.id} onClick={() => open(n)}>
      <NoteIcon icon={n.icon} size={18} />
      <span><b>{n.title || baseName(n.path)}</b><small>{n.path}</small></span>
      {pinned.has(n.id) && <Pin size={14} aria-label={t("已置顶")} />}
      <small>{formatTime(n.mtime)}</small>
    </button>)}
  </section>;
}
