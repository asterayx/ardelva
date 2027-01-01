import { useState, type ReactNode } from "react";
import { Sparkles, Maximize2, Minimize2, X } from "lucide-react";
import { t } from "../lib/i18n";
import { useEscape } from "./common";

export function AgentFrame({
  title,
  children,
  onClose,
  embedded = false,
}: {
  title: ReactNode;
  children: ReactNode;
  onClose?: () => void;
  embedded?: boolean;
}) {
  const [full, setFull] = useState(false);
  useEscape(() => {
    if (document.querySelector(".modal-scrim, .lightbox, .palette-backdrop, .ctx-menu, .pop-menu")) return;
    onClose?.();
  }, !embedded && !!onClose);
  return (
    <aside className={`agent-panel ${full ? "full" : ""} ${embedded ? "agent-main" : ""}`}>
      <div className="agent-head">
        <Sparkles size={15} strokeWidth={1.75} />
        {title}
        {!embedded && <button
          className="icon-btn sm mobile-only"
          onClick={() => setFull((v) => !v)}
          title={full ? t("收成半屏") : t("展开")}
          aria-label={full ? t("收成半屏") : t("展开")}
        >
          {full ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </button>}
        {onClose && <button className="icon-btn sm" onClick={onClose} title={t("关闭（⌘L）")} aria-label={t("关闭助理")}>
          <X size={15} />
        </button>}
      </div>
      {children}
    </aside>
  );
}
