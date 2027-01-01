// 输入框旁的思考强度选择：自动（服务器按问题判断）或手动固定一档。选择记在本机浏览器里，下次打开沿用。
// OpenAI 兼容接口只显示当前配置实际接受的档位。
import { useEffect, useRef, useState } from "react";
import { Brain, BrainCircuit, Check, ChevronDown, Gauge, Sparkles, Zap, type LucideIcon } from "lucide-react";
import { API, api, type UserConfig } from "../lib/api";
import { useStore } from "../lib/store";
import { EFFORT_CHOICES, nearestEffort, type EffortChoiceValue } from "../../src/llm/effort";
import { t } from "../lib/i18n";

export type EffortChoice = "auto" | EffortChoiceValue;

const effortOptions = (): { value: EffortChoice; label: string; hint: string; icon: LucideIcon }[] => [
  { value: "auto", label: t("自动"), hint: t("按问题自动选择，简单的少想、复杂的多想"), icon: Sparkles },
  { value: "none", label: t("不思考"), hint: t("关闭推理"), icon: Zap },
  { value: "minimal", label: t("极简"), hint: t("最低推理强度"), icon: Zap },
  { value: "low", label: t("快速"), hint: t("少思考，回答最快"), icon: Zap },
  { value: "medium", label: t("均衡"), hint: t("适度思考"), icon: Gauge },
  { value: "high", label: t("深度思考"), hint: t("复杂任务，想得更久更周全"), icon: Brain },
  { value: "xhigh", label: t("超深思考"), hint: t("提高推理强度"), icon: BrainCircuit },
  { value: "max", label: t("最深思考"), hint: t("最难的任务，想得最久"), icon: BrainCircuit },
];

const KEY = "ardelva.effort";

export function useEffortChoice(): [EffortChoice, (v: EffortChoice) => void] {
  const [v, setV] = useState<EffortChoice>(() => {
    const s = localStorage.getItem(KEY);
    return effortOptions().some((o) => o.value === s) ? (s as EffortChoice) : "auto";
  });
  return [v, (x) => { setV(x); localStorage.setItem(KEY, x); }];
}

// Only advertise validated levels for the active OpenAI-compatible provider.
export function useEffortChoices(): readonly EffortChoiceValue[] | null {
  const version = useStore((s) => s.configVersion);
  const [choices, setChoices] = useState<readonly EffortChoiceValue[] | null>(null);
  useEffect(() => {
    let closed=false;
    let timer:number;
    setChoices(null);
    async function update() {
      let wait=300000;
      try {
        const p=selectedProvider((await API.config()).config);
        if (closed) return;
        if (!p) {setChoices(null);return;}
        if (p.format!=="openai") {
          setChoices(p.effort?["low","medium","high"]:null);
          return;
        }
        const caps = await api<{ providerId?: string; model?: string; levels: string[] | null }>("POST", "/config/effort", {});
        if (closed) return;
        if (caps.providerId!==p.id || caps.model!==p.model) {setChoices(null);return;}
        if (!caps.levels) wait=65000;
        const levels=EFFORT_CHOICES.filter(v=>caps.levels?.includes(v));
        setChoices(levels.length>0?levels:null);
      } catch {if(!closed)setChoices(null); wait=65000;}
      finally {if(!closed)timer=window.setTimeout(update,wait);}
    }
    void update();
    return ()=>{closed=true;window.clearTimeout(timer);};
  }, [version]);
  return choices;
}

export function effortFor(value: EffortChoice, choices: readonly EffortChoiceValue[] | null): EffortChoice {
  return value === "auto" || !choices ? value : nearestEffort(value, choices) as EffortChoiceValue;
}

/// 随消息发送的档位：自动或服务商不支持时不带
export function effortToSend(value: EffortChoice, choices: readonly EffortChoiceValue[] | null): EffortChoiceValue | null {
  const v = effortFor(value, choices);
  return choices && v !== "auto" ? v : null;
}

function selectedProvider(c: UserConfig) {
  return c.providers.find((p) => p.id === c.selectedProviderID) ?? c.providers[0];
}

export function EffortPicker({ value: stored, choices, onChange }: { value: EffortChoice; choices: readonly EffortChoiceValue[]; onChange: (v: EffortChoice) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const value = effortFor(stored, choices);
  const all = effortOptions();
  const options = all.filter((o) => o.value === "auto" || choices.includes(o.value));
  const cur = all.find((o) => o.value === value)!;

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
          {options.map((o) => (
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
  return e ? effortOptions().find((o) => o.value === e)?.label ?? null : null;
}
