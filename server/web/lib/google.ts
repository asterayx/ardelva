import { t } from "./i18n";

// Google 授权回来（/settings?google=ok|error&msg=…#calendar 或 #mail）：交给发起连接的那一节显示结果。
// 旧的回调地址没有 #，按日历算。

export function takeGoogleResult(section: "calendar" | "mail"): { ok: boolean; message: string } | null {
  const q = new URLSearchParams(location.search);
  const g = q.get("google");
  if (g === null) return null;
  const from = location.hash === "#mail" ? "mail" : "calendar";
  if (from !== section) return null;
  const msg = q.get("msg");
  history.replaceState(null, "", location.pathname + "#" + section);
  if (g === "ok") return { ok: true, message: msg || t("已连接") };
  return { ok: false, message: t("连接 Google 失败：{msg}", { msg: msg || g }) };
}
