import { auth } from "../../lib/api";
import { Link } from "wouter";
import { LayoutTemplate, Puzzle } from "lucide-react";
import { t } from "../../lib/i18n";

export function KnowledgeShortcuts({ org }: { org?: string }) {
  const base = org ? "/spaces?org=" + org + "&tab=" : "/";
  return (
    <div className="kb-shortcuts">
      <Link href={base + "templates"} className="kb-shortcut" title={t("模板")} aria-label={t("模板")}>
        <LayoutTemplate size={16} />
      </Link>
      {(!auth.demoReader || org) && <Link href={base + "skills"} className="kb-shortcut" title={t("技能")} aria-label={t("技能")}>
        <Puzzle size={16} />
      </Link>}
    </div>
  );
}
