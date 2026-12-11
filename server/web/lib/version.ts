// 线上部署的版本（提交 hash，构建时写进 /version.json，见 vite.config.ts）：侧栏底部、手机主菜单的设置旁边显示。读不到或没有 git 信息时不显示
import { useEffect, useState } from "react";

export interface BuildVersion { hash: string; builtAt: string }

let versionPromise: Promise<BuildVersion | null> | null = null;

export function useBuildVersion() {
  const [v, setV] = useState<BuildVersion | null>(null);
  useEffect(() => {
    versionPromise ??= fetch("/version.json", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    let live = true;
    void versionPromise.then((x) => { if (live && x?.hash) setV(x); });
    return () => { live = false; };
  }, []);
  return v;
}
