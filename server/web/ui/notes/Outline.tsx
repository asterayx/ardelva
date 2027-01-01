// 大纲：按标题层级列出当前笔记，点击跳转，光标所在的章节高亮。
import { t } from "../../lib/i18n";
import { ListTree } from "lucide-react";

export interface OutlineItem { level: number; text: string; from: number }

export function Outline({ items, active, onJump, compact }: { items: OutlineItem[]; active: number; onJump: (pos: number) => void; compact?: boolean }) {
  const min = items.reduce((m, h) => Math.min(m, h.level), 6);
  return (
    <nav className={`outline ${compact ? "compact" : ""}`}>
      {!compact && <h3><ListTree size={14} />{t("大纲")}</h3>}
      {items.length === 0 ? <p className="muted">{t("这篇还没有标题。用 # 开头的行写标题，就会出现在这里。")}</p> : items.map((h, i) => {
        const label = h.text.replace(/\\([\\`*_<>\[\]])|\*\*|__|`|\[\[|\]\]/g, (_, esc?: string) => esc ?? "");
        return (
          <button key={`${h.from}-${i}`} className={i === active ? "active" : ""} aria-current={i === active ? "location" : undefined} style={{ paddingLeft: 8 + (h.level - min) * 14 }}
            onMouseDown={(e) => e.preventDefault()} onClick={() => onJump(h.from)} title={label || h.text}>
            {label || t("（空标题）")}
          </button>
        );
      })}
    </nav>
  );
}
