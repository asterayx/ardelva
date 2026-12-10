// 知识库页面下面：表格里关联到这一页的记录（关联列指向笔记时）。单独一个文件，笔记页不用加载整个表格页
import { useEffect, useState } from "react";
import { Link } from "wouter";
import { Table2 } from "lucide-react";
import { Tables, useTablesVersion } from "../lib/tables";
import { t } from "../lib/i18n";

/// 知识库页面下面：表格里关联到这一页的记录
export function NoteTableLinks({ noteId }: { noteId: string }) {
  const version = useTablesVersion((s) => s.list);
  const [links, setLinks] = useState<{ table: string; tableName: string; column: string; columnName: string; rows: { id: string; title: string }[] }[]>([]);
  useEffect(() => {
    let live = true;
    Tables.backlinks(noteId).then((r) => live && setLinks(r.links)).catch(() => undefined);
    return () => { live = false; };
  }, [noteId, version]);
  if (!links.length) return null;
  return (
    <div className="dt-backlinks">
      <div className="dt-backlinks-head"><Table2 size={13} />{t("表格里关联到这一页的记录")}</div>
      {links.map((l) => (
        <div key={`${l.table}:${l.column}`} className="dt-backlinks-group">
          <Link href={`/tables/${l.table}`} className="dt-backlinks-table">{l.tableName} · {l.columnName}</Link>
          <span className="dt-chips">
            {l.rows.map((r) => <Link key={r.id} href={`/tables/${l.table}?row=${encodeURIComponent(r.id)}`} className="dt-link">{r.title || t("（未命名）")}</Link>)}
          </span>
        </div>
      ))}
    </div>
  );
}
