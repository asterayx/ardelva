// 知识库首页上方：表格、模板、技能三个入口（手机上没有侧栏，从这里进）
import { useEffect, useState } from "react";
import { Link } from "wouter";
import { LayoutTemplate, Puzzle, Table2 } from "lucide-react";
import { Tables, useTablesVersion } from "../../lib/tables";
import { t } from "../../lib/i18n";

export function KnowledgeShortcuts() {
  const version = useTablesVersion((s) => s.list);
  const [n, setN] = useState<number | null>(null);
  useEffect(() => { Tables.list().then((r) => setN(r.tables.length)).catch(() => setN(null)); }, [version]);
  return (
    <div className="kb-shortcuts">
      <Link href="/tables" className="kb-shortcut"><Table2 size={16} /><span>{t("表格")}</span>{n !== null && <small>{n}</small>}</Link>
      <Link href="/templates" className="kb-shortcut"><LayoutTemplate size={16} /><span>{t("模板")}</span></Link>
      <Link href="/skills" className="kb-shortcut"><Puzzle size={16} /><span>{t("技能")}</span></Link>
    </div>
  );
}
