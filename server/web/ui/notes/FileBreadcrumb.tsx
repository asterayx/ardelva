import { useEffect, useState, type ReactNode } from "react";
import { ChevronDown, File, Folder, Library } from "lucide-react";
import { t } from "../../lib/i18n";
import { useSidebar } from "../../lib/sidebar";
import { Modal } from "../common";

// The title opens the real storage path even when the note has logical parent pages.
export function FileBreadcrumb({ parts, title, reveal, icon, parents, onLocate }: {
  parts: string[];
  title: string;
  reveal: (index: number) => string;
  onLocate?: (key: string) => void;
  icon?: ReactNode;
  parents?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const path = parts.join(" / ");
  useEffect(() => () => useSidebar.setState({ locate: undefined }), [path]);
  function select(index: number) {
    setOpen(false);
    const key = reveal(index);
    if (onLocate) return onLocate(key);
    const sidebar = useSidebar.getState();
    sidebar.expand("notes");
    if (matchMedia("(max-width: 820px)").matches) sidebar.setTree(true);
    useSidebar.setState({ locate: { key } });
  }
  return <>
    <span className="path-ancestors hide-mobile">
      {parents ?? parts.slice(0, -1).map((part, i) =>
        <span key={i}><button className="crumb-link" onClick={()=>select(i)}>{part}</button> / </span>)}
    </span>
    {icon}
    <button className="path-title" title={path} aria-haspopup="dialog" aria-expanded={open} onClick={()=>setOpen(true)}>
      <span>{title}</span><ChevronDown size={13} aria-hidden />
    </button>
    {open && <Modal title={t("文件路径")} onClose={()=>setOpen(false)}
      actions={<button className="btn ghost" onClick={()=>setOpen(false)}>{t("关闭")}</button>}>
      <nav className="file-path" aria-label={t("文件路径")}>
        {parts.map((part, i) => {
          const last = i === parts.length - 1;
          const Icon = last ? File : i ? Folder : Library;
          return <button key={i} aria-current={last ? "page" : undefined} onClick={()=>select(i)}
            style={{paddingInlineStart:10+Math.min(i,6)*12}}>
            <Icon size={16} aria-hidden /><span dir="auto">{part}</span>
          </button>;
        })}
      </nav>
    </Modal>}
  </>;
}
