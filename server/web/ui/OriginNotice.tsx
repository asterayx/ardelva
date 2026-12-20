import { useEffect, useState } from "react";
import { API } from "../lib/api";
import { embedded } from "../lib/embed";
import { t } from "../lib/i18n";

/// 地址栏里的地址和服务器认的对外地址（PUBLIC_URL）不一致时，浏览器会话的保存和实时连接都会被同源检查拒绝，
/// 页面只会显示断线、保存失败。在页面顶部直接说明原因和两种改法。App 内置页面不经过浏览器会话，不检查。
export function OriginNotice() {
  const [expected, setExpected] = useState("");
  useEffect(() => {
    if (embedded()) return;
    let active = true;
    API.health().then((h) => { if (active && h.origin && h.origin !== location.origin) setExpected(h.origin); }).catch(() => undefined);
    return () => { active = false; };
  }, []);
  if (!expected) return null;
  return <div className="origin-notice" role="alert">
    <span>{t("当前访问地址 {here} 和服务器配置的对外地址 {origin} 不一致，保存和实时同步会被拒绝。请改用对外地址打开，或请管理员把 PUBLIC_URL 改成当前地址。", { here: location.origin, origin: expected })}</span>
    <a className="btn sm" href={expected + location.pathname + location.search + location.hash}>{t("用对外地址打开")}</a>
  </div>;
}
