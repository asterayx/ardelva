import { useEffect, useState } from "react";
import { API } from "../lib/api";
import { useStore } from "../lib/store";

const TARGET_KEY = "ardelva.translateTarget";

export function useTranslateTarget() {
  const configVersion = useStore((s) => s.configVersion);
  const [settingsTarget, setSettingsTarget] = useState<string | null>(null);
  const [target, setTarget] = useState(() => localStorage.getItem(TARGET_KEY) ?? "");
  // 默认目标语言跟账号设置（iOS 翻译扩展里选的也存在这里）；在这页改过就用这里的
  useEffect(() => {
    API.config().then((c) => setSettingsTarget(c.config.settings.translateTarget ?? null)).catch(() => undefined);
  }, [configVersion]);

  const chooseTarget = (v: string) => { setTarget(v); localStorage.setItem(TARGET_KEY, v); };

  return { lang: target || settingsTarget || "auto", chooseTarget };
}
