// 输入框旁的思考强度选择：自动（服务器按问题判断）或手动固定一档。选择记在本机浏览器里，下次打开沿用。
// 当前服务商不支持思考强度（没设 effort 的非推理模型）时不显示。
import { useEffect, useRef, useState } from "react";
import { Brain, Check, ChevronDown, Gauge, Sparkles, Zap, type LucideIcon } from "lucide-react";
import { API, type UserConfig } from "../lib/api";
import { useStore } from "../lib/store";
import { effortSelectable } from "../../src/llm/effort";
import { t } from "../lib/i18n";

export type EffortChoice = "auto" | "low" | "medium" | "high";

export const EFFORT_OPTIONS: { value: EffortChoice; label: string; hint: string; icon: LucideIcon }[] = [
  { value: "auto", label: t("自动"), hint: t("按问题自动选择，简单的少想、复杂的多想"), icon: Sparkles },
  { value: "low", label: t("快速"), hint: t("少思考，回答最快"), icon: Zap },
  { value: "medium", label: t("均衡"), hint: t("适度思考"), icon: Gauge },
  { value: "high", label: t("深度思考"), hint: t("复杂任务，想得更久更周全"), icon: Brain },
];

const KEY = "ardelva.effort";

export function useEffortChoice(): [EffortChoice, (v: EffortChoice) => void] {
  const [v, setV] = useState<EffortChoice>(() => {
    const s = localStorage.getItem(KEY);
    return EFFORT_OPTIONS.some((o) => o.value === s) ? (s as EffortChoice) : "auto";
  });
  return [v, (x) => { setV(x); localStorage.setItem(KEY, x); }];
}

/// 当前选中的服务商是否支持思考强度（配置变化时重新读取）
export function useEffortSupported(): boolean {
  const version = useStore((s) => s.configVersion);
  const [ok, setOk] = useState(false);
  useEffect(() => {
    API.config().then((c) => setOk(effortSelectable(selectedProvider(c.config)))).catch(() => undefined);
  }, [version]);
  return ok;
}

function selectedProvider(c: UserConfig) {
  return c.providers.find((p) => p.id === c.selectedProviderID) ?? c.providers[0];
}

export function EffortPicker({ value, onChange }: { value: EffortChoice; onChange: (v: EffortChoice) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const cur = EFFORT_OPTIONS.find((o) => o.value === value)!;

  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("pointerdown", down);
    window.addEventListener("keydown", key);
    return () => { window.removeEventListener("pointerdown", down); window.removeEventListener("keydown", key); };
  }, [open]);

  return (
    <div className="effort" ref={box}>
      <button className={`effort-btn ${value !== "auto" ? "on" : ""}`} onClick={() => setOpen((x) => !x)}
        aria-haspopup="menu" aria-expanded={open} title={t("思考强度：{label}（{hint}）", { label: cur.label, hint: cur.hint })}>
        <cur.icon size={15} strokeWidth={1.9} /><span>{value === "auto" ? t("思考：自动") : cur.label}</span><ChevronDown size={13} />
      </button>
      {open && (
        <div className="effort-menu" role="menu">
          <div className="effort-menu-title">{t("思考强度")}</div>
          {EFFORT_OPTIONS.map((o) => (
            <button key={o.value} role="menuitemradio" aria-checked={o.value === value} className="effort-item"
              onClick={() => { onChange(o.value); setOpen(false); }}>
              <o.icon size={16} strokeWidth={1.8} />
              <span className="t"><b>{o.label}</b><small>{o.hint}</small></span>
              {o.value === value && <Check size={15} className="ck" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/// 用户消息上的标记：手动选了档位时显示
export function effortLabel(e: string | null | undefined): string | null {
  return e ? EFFORT_OPTIONS.find((o) => o.value === e)?.label ?? null : null;
}
