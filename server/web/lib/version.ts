import { useEffect, useState } from "react";

interface BuildVersion { hash: string; builtAt?: string }

export function commitHash(value: unknown): string | undefined {
  return typeof value === "string" && /^[0-9a-f]{7,64}$/i.test(value) ? value : undefined;
}

// 桌面和手机菜单同时挂载，共用正在进行的请求。回到旧标签页时重新查询部署版本。
let pending: Promise<BuildVersion | null> | undefined;
function readServerVersion() {
  return pending ??= fetch("/version.json", { cache: "no-store" })
    .then(async r => {
      if (!r.ok) return null;
      const data = await r.json();
      const hash = commitHash(data?.hash);
      return hash ? { hash, builtAt: data.builtAt } : null;
    })
    .catch(() => null)
    .finally(() => { pending = undefined; });
}

export function useServerVersion() {
  const [version, setVersion] = useState<BuildVersion | null>(null);
  useEffect(() => {
    let live = true;
    function refresh() {
      if (!document.hidden) void readServerVersion().then(v => { if (live) setVersion(v); });
    }
    refresh();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("online", refresh);
    return () => {
      live = false;
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("online", refresh);
    };
  }, []);
  return version;
}
