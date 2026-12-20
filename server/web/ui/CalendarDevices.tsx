// 设置页「日历」里的「在系统日历中使用」：Ardelva 是日历服务器，iPhone、Mac 的「日历」等是它的客户端（CalDAV）。
// 每台设备一个密码（只在建好时显示一次，服务器只存摘要），可以随时断开。连着设备时日程提醒由系统日历发出。
import { useState } from "react";
import { Trash2 } from "lucide-react";
import { CalAPI, type CalDevice } from "../lib/calendar";
import { errorText, formatTime, useConfirm } from "./common";
import { t } from "../lib/i18n";

type Created = { name: string; password: string; url: string };

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/// iPhone、Mac 的描述文件（.mobileconfig）：装上就添加好 CalDAV 账户，不用手动填
export function mobileconfig(c: Created) {
  const u = new URL(c.url);
  const user = /\/api\/dav\/([0-9a-f]{64})\//.exec(u.pathname)?.[1] ?? "";
  const secure = u.protocol === "https:";
  const id = crypto.randomUUID().toUpperCase(),
    outer = crypto.randomUUID().toUpperCase();
  const s = (k: string, v: string) => `<key>${k}</key><string>${xml(v)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>PayloadContent</key><array><dict>
${s("CalDAVAccountDescription", "Ardelva")}
${s("CalDAVHostName", u.hostname)}
<key>CalDAVPort</key><integer>${Number(u.port) || (secure ? 443 : 80)}</integer>
<key>CalDAVUseSSL</key>${secure ? "<true/>" : "<false/>"}
${s("CalDAVPrincipalURL", c.url)}
${s("CalDAVUsername", user)}
${s("CalDAVPassword", c.password)}
${s("PayloadDisplayName", "Ardelva " + t("日历"))}
${s("PayloadIdentifier", "ai.ardelva.caldav." + id)}
${s("PayloadType", "com.apple.caldav.account")}
${s("PayloadUUID", id)}
<key>PayloadVersion</key><integer>1</integer>
</dict></array>
${s("PayloadDisplayName", "Ardelva " + t("日历") + " · " + c.name)}
${s("PayloadIdentifier", "ai.ardelva.profile." + outer)}
${s("PayloadType", "Configuration")}
${s("PayloadUUID", outer)}
<key>PayloadVersion</key><integer>1</integer>
</dict></plist>
`;
}

export function CalendarDevices({ devices, changed }: { devices: CalDevice[]; changed: (d: CalDevice[]) => void }) {
  const confirm = useConfirm();
  const [name, setName] = useState("");
  const [created, setCreated] = useState<Created | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function add() {
    setBusy(true);
    setError("");
    try {
      const r = await CalAPI.addDevice(name.trim() || "iPhone");
      setCreated({ name: r.device.name, password: r.password, url: r.url });
      setName("");
      changed(r.devices);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function remove(d: CalDevice) {
    if (!(await confirm.ask(t("断开「{name}」？", { name: d.name }), { body: t("这个密码马上失效，那台设备不再同步。请在那台设备的设置里删掉这个账户；日程本身不受影响。"), confirm: t("断开"), danger: true }))) return;
    try {
      changed((await CalAPI.removeDevice(d.id)).devices);
    } catch (e) {
      setError(errorText(e));
    }
  }
  function download() {
    if (!created) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([mobileconfig(created)], { type: "application/x-apple-aspen-config" }));
    a.download = "Ardelva.mobileconfig";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  const user = created ? (/\/api\/dav\/([0-9a-f]{64})\//.exec(created.url)?.[1] ?? "") : "";
  return (
    <div className="cal-devices">
      <h4>{t("在系统日历中使用")}</h4>
      <p className="cal-hint">{t("把 Ardelva 日历加到 iPhone、Mac 的「日历」或其他支持 CalDAV 的 App。在那里查看和修改都会同步回来，提醒也由系统日历发出。")}</p>
      {devices.map((d) => (
        <div className="cal-pref-row" key={d.id}>
          <span>{d.name}<small>{d.used ? t("最近同步：{time}", { time: formatTime(d.used) }) : t("还没有同步过")}</small></span>
          <button className="btn sm danger" onClick={() => void remove(d)} aria-label={t("断开「{name}」？", { name: d.name })}><Trash2 size={14} />{t("断开")}</button>
        </div>
      ))}
      {created ? (
        <div className="cal-device-new" role="status">
          <p>{t("已为「{name}」生成密码。密码只显示这一次。", { name: created.name })}</p>
          <button className="btn sm primary" onClick={download}>{t("下载描述文件（iPhone、Mac）")}</button>
          <p className="cal-hint">{t("在 iPhone 上用 Safari 打开这一页下载，然后到「设置」安装。也可以手动添加 CalDAV 账户：")}</p>
          <dl className="cal-device-fields">
            <dt>{t("服务器")}</dt><dd>{new URL(created.url).host}</dd>
            <dt>{t("用户名")}</dt><dd>{user}</dd>
            <dt>{t("密码")}</dt><dd>{created.password}</dd>
            <dt>{t("账户地址")}</dt><dd>{created.url}</dd>
          </dl>
          <button className="btn sm" onClick={() => setCreated(null)}>{t("完成")}</button>
        </div>
      ) : (
        <div className="cal-pref-row">
          <input className="input" value={name} maxLength={60} placeholder={t("设备名称，例如 我的 iPhone")} aria-label={t("设备名称")} onChange={(e) => setName(e.target.value)} />
          <button className="btn sm" disabled={busy} onClick={() => void add()}>{t("添加设备")}</button>
        </div>
      )}
      {error && <p className="error-text">{error}</p>}
      {confirm.node}
    </div>
  );
}
