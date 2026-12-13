import { Link } from "wouter";
import { LayoutTemplate, Puzzle } from "lucide-react";
import { t } from "../../lib/i18n";

export function KnowledgeShortcuts() {
  return (
    <div className="kb-shortcuts">
      <Link href="/templates" className="kb-shortcut"><LayoutTemplate size={16} /><span>{t("模板")}</span></Link>
      <Link href="/skills" className="kb-shortcut"><Puzzle size={16} /><span>{t("技能")}</span></Link>
    </div>
  );
}
