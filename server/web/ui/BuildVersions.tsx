import { t } from "../lib/i18n";
import { commitHash, useServerVersion } from "../lib/version";

// 本地值来自加载本页时的 HTML，不能用刚请求到的服务器版本代替。
const local = commitHash(document.querySelector<HTMLMetaElement>('meta[name="ardelva-commit"]')?.content);

export function BuildVersions({ className }: { className: string }) {
  const server = useServerVersion();
  if (!local && !server) return null;
  const builtAt = server?.builtAt && new Date(server.builtAt);
  const title = server && builtAt && Number.isFinite(builtAt.getTime())
    ? t("版本 {hash}，构建于 {time}", { hash: server.hash, time: builtAt.toLocaleString() })
    : server?.hash;
  return <span className={`build-versions ${className}`}>
    <span title={local}>{t("本地")}<code>{local?.slice(0, 7) ?? "—"}</code></span>
    <span title={title}>{t("服务器")}<code>{server?.hash.slice(0, 7) ?? "—"}</code></span>
  </span>;
}
