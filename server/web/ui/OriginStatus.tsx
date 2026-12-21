import { useEffect, useState } from "react";
import { CheckCircle2, AlertTriangle, Info, RefreshCw, Loader2 } from "lucide-react";
import { api } from "../lib/api";
import { embedded } from "../lib/embed";
import { t } from "../lib/i18n";
import { errorText } from "./common";

/// 服务器返回的验证结果（src/originCheck.ts）
interface OriginCheck {
  configured: string | null;
  result: "none" | "ok" | "other" | "foreign" | "redirect" | "unreachable" | "unknown";
  detail?: string;
  checkedAt: number;
}

/// 「对外地址」：私有化部署在 ardelva.env 里填的 PUBLIC_URL，这里只显示和验证，不在网页里改（填错会把所有人的保存都挡住）。
/// 两项检查：服务器从对外地址访问自己（是不是这台）、当前浏览器的地址和它一致吗。没配置 PUBLIC_URL（云端）时不显示。
export function OriginStatus() {
  const [check, setCheck] = useState<OriginCheck | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = (force: boolean) => {
    setBusy(true); setError("");
    api<OriginCheck>(force ? "POST" : "GET", "/origin-check").then(setCheck).catch((e) => setError(errorText(e))).finally(() => setBusy(false));
  };
  useEffect(() => load(false), []);
  if (!check?.configured && !error) return null;
  const origin = check?.configured ? safeOrigin(check.configured) : "";
  // App 内置页面的地址是 App 自己的，不和对外地址比
  const browserOK = embedded() || !origin || location.origin === origin;
  const server = check && serverText(check);
  return (
    <div className="section origin-status">
      <div className="section-head"><h2>{t("对外地址")}</h2>
        <button className="btn sm" disabled={busy} onClick={() => load(true)}>{busy ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}{t("重新验证")}</button>
      </div>
      <div className="list">
        <div className="row"><div className="row-main">
          <div className="row-title mono">{check?.configured ?? "…"}</div>
          <div className="row-meta"><span>{t("在部署配置 ardelva.env 的 PUBLIC_URL 里修改，改完重启服务")}</span></div>
        </div></div>
        {server && <div className="row"><Mark ok={server.ok} /><div className="row-main">
          <div className="row-title">{server.title}</div>
          {server.hint && <div className="row-meta"><span>{server.hint}</span></div>}
          <div className="row-meta"><span>{t("验证于 {time}", { time: new Date(check!.checkedAt).toLocaleTimeString() })}</span></div>
        </div></div>}
        {check?.configured && !embedded() && <div className="row"><Mark ok={browserOK} /><div className="row-main">
          <div className="row-title">{browserOK ? t("当前浏览器用的就是对外地址") : t("当前浏览器的地址 {here} 和对外地址不一致", { here: location.origin })}</div>
          {!browserOK && <div className="row-meta"><span>{t("保存和实时同步会被拒绝。改用对外地址打开；如果大家都用 {here} 访问，就把 PUBLIC_URL 改成它。", { here: location.origin })}</span></div>}
        </div></div>}
      </div>
      {error && <p className="error-text">{error}</p>}
    </div>
  );
}

function Mark({ ok }: { ok: boolean | null }) {
  return <span className={"origin-mark " + (ok === null ? "muted" : ok ? "ok" : "warn")}>{ok === false ? <AlertTriangle size={17} /> : ok ? <CheckCircle2 size={17} /> : <Info size={17} />}</span>;
}

function safeOrigin(s: string) { try { return new URL(s).origin; } catch { return s; } }

function serverText(c: OriginCheck): { ok: boolean | null; title: string; hint?: string } | null {
  switch (c.result) {
    case "none": return null;
    case "ok": return { ok: true, title: t("从对外地址访问到的就是这台服务器") };
    case "other": return { ok: false, title: t("对外地址打到了另一台 Ardelva"), hint: t("检查域名解析、反向代理或隧道指向的机器。") + (c.detail ? " " + t("对方的对外地址：{origin}", { origin: c.detail }) : "") };
    case "foreign": return { ok: false, title: t("对外地址上不是 Ardelva"), hint: t("检查域名解析、反向代理或隧道指向的端口。") };
    case "redirect": return { ok: false, title: t("对外地址跳转到了 {target}", { target: c.detail ?? "" }), hint: t("PUBLIC_URL 要写跳转之后、浏览器地址栏里最终显示的地址。") };
    case "unknown": return { ok: null, title: t("对外地址上是 Ardelva，但无法确认是不是这一台"), hint: t("部署配置里没有 MASTER_KEY。") };
    case "unreachable": return {
      ok: null,
      title: c.detail === "invalid" ? t("PUBLIC_URL 不是有效的地址") : t("服务器访问不到自己的对外地址"),
      hint: c.detail === "invalid" ? undefined : t("内网、隧道环境里常见，不一定是配错；以下面浏览器这一项为准。") + (c.detail ? " (" + (c.detail === "timeout" ? t("5 秒内没有响应") : c.detail) + ")" : ""),
    };
  }
}
