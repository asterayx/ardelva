// 输入框旁的执行模式选择：默认 / 只读规划（Plan）/ 写前确认（Confirm）。选择记在本机浏览器里，下次打开沿用。
import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Compass, Shield, ShieldCheck, type LucideIcon } from "lucide-react";
import type { ExecutionMode } from "../../src/protocol";
import { t } from "../lib/i18n";

export const EXECUTION_MODE_OPTIONS: { value: ExecutionMode; label: string; shortLabel: string; hint: string; icon: LucideIcon }[] = [
  {
    value: "default",
    label: t("默认"),
    shortLabel: t("模式：默认"),
    hint: t("可逆笔记与表格自动保存，删除与外部操作需确认"),
    icon: Shield,
  },
  {
    value: "plan",
    label: t("只读规划"),
    shortLabel: t("只读规划"),
    hint: t("只调研与出方案，禁止写入与有副作用的工具"),
    icon: Compass,
  },
  {
    value: "confirm",
    label: t("写前确认"),
    shortLabel: t("写前确认"),
    hint: t("所有修改操作执行前逐项确认"),
    icon: ShieldCheck,
  },
];

const KEY = "ardelva.executionMode";

export function useExecutionMode(): [ExecutionMode, (v: ExecutionMode) => void] {
  const [v, setV] = useState<ExecutionMode>(() => {
    try {
      const s = localStorage.getItem(KEY);
      return EXECUTION_MODE_OPTIONS.some((o) => o.value === s) ? (s as ExecutionMode) : "default";
    } catch {
      return "default";
    }
  });
  return [v, (x) => {
    setV(x);
    try { localStorage.setItem(KEY, x); } catch { /* ignore */ }
  }];
}

/// 随消息发送的执行模式：默认时不带，兼容旧端与默认行为
export function executionModeToSend(value: ExecutionMode): ExecutionMode | null {
  return value === "default" ? null : value;
}

export function ExecutionModePicker({ value, onChange }: { value: ExecutionMode; onChange: (v: ExecutionMode) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const cur = EXECUTION_MODE_OPTIONS.find((o) => o.value === value) ?? EXECUTION_MODE_OPTIONS[0];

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
      <button
        className={`effort-btn ${value !== "default" ? "on" : ""}`}
        onClick={() => setOpen((x) => !x)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={t("执行模式：{label}（{hint}）", { label: cur.label, hint: cur.hint })}
      >
        <cur.icon size={15} strokeWidth={1.9} />
        <span>{cur.shortLabel}</span>
        <ChevronDown size={13} />
      </button>
      {open && (
        <div className="effort-menu" role="menu">
          <div className="effort-menu-title">{t("执行模式")}</div>
          {EXECUTION_MODE_OPTIONS.map((o) => (
            <button
              key={o.value}
              role="menuitemradio"
              aria-checked={o.value === value}
              className="effort-item"
              onClick={() => { onChange(o.value); setOpen(false); }}
            >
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

/// 用户消息上的标记：非默认模式时显示
export function executionModeLabel(m: string | null | undefined): string | null {
  if (!m || m === "default") return null;
  return EXECUTION_MODE_OPTIONS.find((o) => o.value === m)?.label ?? null;
}
