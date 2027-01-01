// 「移动到…」：选一个文件夹，把笔记、附件或文件夹移过去（手机上没法拖动，桌面也可以用）
import { t } from "../../lib/i18n";
import { useMemo, useState } from "react";
import { Folder, Home } from "lucide-react";
import { Modal } from "../common";
import { baseName, parentDir, type NoteMeta } from "../../lib/notes";

const INTERNAL_ATTACHMENT_DIR = /^(?:附件|attachments)(?:\/|$)/i;

/// 笔记库里所有的文件夹（空文件夹也算），按路径排序
export function allFolders(notes: NoteMeta[]): string[] {
  const s = new Set<string>();
  for (const n of notes) {
    if (n.deleted) continue;
    let d = n.kind === "dir" ? n.path : parentDir(n.path);
    while (d) {
      if (!INTERNAL_ATTACHMENT_DIR.test(d)) s.add(d);
      d = parentDir(d);
    }
  }
  return [...s].sort((a, b) => a.localeCompare(b, "zh"));
}

export function MoveToDialog({ target, notes, onMove, onClose }: {
  target: NoteMeta | string;
  notes: NoteMeta[];
  onMove: (toDir: string) => void;
  onClose: () => void;
}) {
  const path = typeof target === "string" ? target : target.path;
  const from = parentDir(path);
  const [filter, setFilter] = useState("");
  const folders = useMemo(() => {
    const low = path.toLowerCase();
    // 文件夹不能移到自己或自己里面
    return allFolders(notes).filter((d) => typeof target !== "string" || (d.toLowerCase() !== low && !d.toLowerCase().startsWith(low + "/")));
  }, [notes, path, target]);
  const f = filter.trim().toLowerCase();
  const shown = ["", ...folders].filter((d) => !f || d.toLowerCase().includes(f));
  const name = typeof target === "string" ? baseName(target) : target.kind === "md" ? baseName(target.path) : path.split("/").pop()!;
  return (
    <Modal title={t("把「{name}」移动到", { name })} onClose={onClose} actions={<button className="btn ghost" onClick={onClose}>{t("取消")}</button>}>
      <input className="input" autoFocus placeholder={t("搜索文件夹")} value={filter} onChange={(e) => setFilter(e.target.value)} />
      <div className="pick-list move-list">
        {shown.map((d) => (
          <button key={d || "/"} className={d === from ? "active" : ""} disabled={d === from} onClick={() => onMove(d)}>
            <b>{d ? <Folder size={14} /> : <Home size={14} />}{d ? baseName(d) : t("最外层")}{d === from ? t("（现在在这里）") : ""}</b>
            {d && d.includes("/") && <small>{d}</small>}
          </button>
        ))}
        {!shown.length && <p className="muted">{t("没有找到文件夹")}</p>}
      </div>
    </Modal>
  );
}
