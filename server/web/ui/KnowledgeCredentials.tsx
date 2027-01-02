import { useRef, useState } from "react";
import { KeyRound } from "lucide-react";
import { api, APIError } from "../lib/api";
import { t } from "../lib/i18n";
import { askConfirm } from "./common";

export type Credential = { blocked: true } | {
  blocked?: false; configured: boolean; repository: string; revision: string;
};
type Operation = "test" | "save" | "remove";

function message(error: unknown) {
  if (error instanceof APIError) {
    switch (error.code) {
      case "access": return t("无法读取私有发布。请检查令牌有效期、仓库授权和 Contents 读取权限。");
      case "limited": return t("GitHub 请求次数已达上限，请稍后重试。");
      case "inventory": return t("发布清单缺少知识包或摘要与审核记录不符。");
      case "asset": return t("已读取发布清单，但无法读取归档内容。");
      case "network": return t("服务器无法连接 GitHub 或下载地址，请检查网络后重试。");
      case "busy": return t("知识包任务进行中，请稍后重试。");
      case "stale": return t("凭据已变更，请刷新后重试。");
      case "input": return t("请检查令牌格式。");
      case "location": return t("请检查服务器的发布源设置和凭据目录权限。");
    }
  }
  return t("操作未确认，请刷新并检查管理权限和连接状态。");
}

export function KnowledgeCredentials({ value, path, locked, setBusy, reload }: {
  value: Credential; path: string; locked: boolean;
  setBusy: (busy: boolean) => void; reload: () => Promise<void>;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState<Operation>();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  if (value.blocked) return <p role="alert" className="error-text">{t("请检查服务器的发布源设置和凭据目录权限。")}</p>;
  const { configured, repository, revision } = value;
  const clear = () => { setNotice(""); setError(""); };
  async function submit(operation: Operation) {
    clear();
    const token = input.current?.value.trim();
    if (editing && !token) { input.current?.focus(); setError(t("请检查令牌格式。")); return; }
    if (operation === "remove" && !await askConfirm(t("移除下载凭据"), {
      body: t("此服务器将停止从私有仓库下载。已安装的知识包和本地缓存会保留。令牌仍可在 GitHub 撤销。"),
      confirm: t("移除"), danger: true,
    })) return;
    setBusy(true);
    setPending(operation);
    try {
      const result = await api<{ tag?: string; count?: number }>("POST", path,
        { action: "credential", operation, revision, token }, { cache: "no-store", redirect: "error" });
      if (operation !== "test") {
        setEditing(false);
        await reload();
      }
      if (operation === "remove") setNotice(t("已移除本机下载凭据。"));
      else setNotice([
        operation === "save" ? t("凭据已验证并保存。") : editing ? t("新凭据测试通过，尚未保存。") : t("已保存的凭据测试通过。"),
        result.tag, t("已核对 {n} 个包的摘要并抽测下载。", { n: result.count ?? 0 }),
      ].join(" "));
    } catch (e) { setError(message(e)); }
    finally { setBusy(false); setPending(undefined); }
  }
  return <div className="km-credential">
    <div className="km-credential-bar">
      <div className="km-credential-info">
        <strong><KeyRound size={15}/>{t("下载凭据")}</strong>
        <span className="hint">{configured ? t("已配置") : t("未配置")}</span>
        <div className="hint">GitHub Releases · {repository}</div>
      </div>
      {!editing && <>
        {configured && <button className="btn sm" disabled={locked} onClick={() => void submit("test")}>
          {pending === "test" ? t("测试中…") : t("测试连接")}</button>}
        <button className="btn sm" disabled={locked || !window.isSecureContext} onClick={() => { clear(); setEditing(true); }}>
          {configured ? t("更换凭据") : t("配置凭据")}</button>
        {configured && <button className="btn ghost sm" disabled={locked} onClick={() => void submit("remove")}>{t("移除凭据")}</button>}
      </>}
    </div>
    {!window.isSecureContext && <p className="hint">{t("请通过 HTTPS 或本机地址配置凭据。")}</p>}
    {editing && <>
      <p className="hint">{t("请使用仅限上方仓库的 GitHub 细粒度令牌，Contents 权限选只读。保存后此服务器共享使用，管理中心不会显示令牌。")}</p>
      <div className="km-credential-bar">
        <input ref={input} type="password" className="input" autoComplete="new-password" spellCheck={false}
          maxLength={4096} disabled={locked} autoFocus aria-label={t("GitHub 只读令牌")}
          placeholder={t("GitHub 只读令牌")} onChange={clear}/>
        <button className="btn sm" disabled={locked} onClick={() => void submit("test")}>
          {pending === "test" ? t("测试中…") : t("测试连接")}</button>
        <button className="btn primary sm" disabled={locked} onClick={() => void submit("save")}>
          {pending === "save" ? t("保存中…") : t("验证并保存")}</button>
        <button className="btn ghost sm" disabled={locked} onClick={() => { clear(); setEditing(false); }}>{t("取消")}</button>
      </div>
    </>}
    {notice && <p role="status" className="hint">{notice}</p>}
    {error && <p role="alert" className="error-text">{error}</p>}
  </div>;
}
