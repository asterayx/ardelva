import { Link } from "wouter";
import { LayoutTemplate, Puzzle } from "lucide-react";
import { t } from "../../lib/i18n";

export function KnowledgeShortcuts({org}:{org?:string}) {
  return (
    <div className="kb-shortcuts">
      <Link href={org?"/spaces?org="+org+"&tab=templates":"/templates"} className="kb-shortcut"><LayoutTemplate size={16} /><span>{t("模板")}</span></Link>
      <Link href={org?"/spaces?org="+org+"&tab=skills":"/skills"} className="kb-shortcut"><Puzzle size={16} /><span>{t("技能")}</span></Link>
    </div>
  );
}
