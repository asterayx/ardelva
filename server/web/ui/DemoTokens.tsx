import { useState } from "react";
import { API, type Session } from "../lib/api";
import { t } from "../lib/i18n";
import { useCopyFeedback } from "../lib/useCopyFeedback";
import { errorText, formatTime, Modal, useConfirm } from "./common";

export function DemoTokens({ items, canCreate, reload }: { items: Session[]; canCreate: boolean; reload: () => void }) {
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [hours, setHours] = useState(24);
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  const { ask, node } = useConfirm();
  const { copy, result } = useCopyFeedback();

  async function create() {
    if (busy || !name.trim()) return;
    setBusy(true);
    setError("");
    try {
      const { token } = await API.createTestToken(name.trim(),hours);
      reload();
      setName("");
      setSecret(token);
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }

  async function revoke(item: Session) {
    if (!await ask(t("撤销「{name}」？",{name:item.name}),{
      body:t("此令牌将立即失效。已保存的测试数据会保留。"),confirm:t("撤销令牌"),danger:true
    })) return;
    setBusy(true);
    setError("");
    try {
      await API.revokeSession(item.id);
      reload();
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }

  return <>
    <div className="section-head" style={{marginTop:22}}><h2>{t("个人测试令牌")}</h2></div>
    <div className="list">
      <div className="row">
        <div className="row-main">
          <div className="hint">{t("令牌可登录 Demo 并使用你账号的全部业务权限，包括读取、修改和删除数据。请像保护密码一样保管。")}</div>
          {canCreate ? <div style={{display:"flex",gap:8,flexWrap:"wrap",marginTop:12}}>
            <input className="input" style={{flex:"2 1 160px",minWidth:0}} aria-label={t("令牌名称")} placeholder={t("令牌名称")}
              maxLength={40} value={name} disabled={busy} onChange={e => setName(e.target.value)} />
            <select className="select" style={{flex:"1 1 108px"}} aria-label={t("有效期")} value={hours} disabled={busy}
              onChange={e => setHours(Number(e.target.value))}>
              <option value={1}>{t("1 小时")}</option>
              <option value={24}>{t("24 小时")}</option>
              <option value={168}>{t("7 天")}</option>
              <option value={720}>{t("30 天")}</option>
            </select>
            <button className="btn primary" disabled={busy || !name.trim()} onClick={create}>{t("生成令牌")}</button>
          </div> : <div className="hint">{t("生成新令牌需要通过 SSO 登录。")}</div>}
          {error && <div className="error-text" role="alert">{error}</div>}
        </div>
      </div>
      {items.map(item => <div key={item.id} className="row" style={{alignItems:"center"}}>
        <div className="row-main">
          <div className="row-title" style={{overflowWrap:"anywhere"}}>{item.name} {item.current && <span className="chip accent">{t("当前设备")}</span>}</div>
          <div className="row-meta">
            <span>{t("{time} 到期",{time:formatTime(item.expires!)})}</span>
            <span>{item.lastSeen > item.created ? t("最近使用 {time}",{time:formatTime(item.lastSeen)}) : t("尚未使用")}</span>
          </div>
        </div>
        <button className="btn sm danger" disabled={busy} onClick={() => void revoke(item)}>{t("撤销令牌")}</button>
      </div>)}
    </div>
    {node}
    {secret && <Modal title={t("令牌仅显示一次")} onClose={() => setSecret("")} actions={<>
      <button className="btn" onClick={() => setSecret("")}>{t("关闭")}</button>
      <button className="btn primary" onClick={() => void copy(secret)}>{result === "copied" ? t("已复制") : t("复制令牌")}</button>
    </>}>
      <p className="hint">{t("请保存到密钥管理器，关闭后无法再次查看。请勿粘贴到聊天中。")}</p>
      <textarea className="textarea mono" rows={5} readOnly value={secret} aria-label={t("测试令牌")} spellCheck={false}
        onFocus={event => event.currentTarget.select()} />
      {result === "failed" && <p role="alert">{t("请手动复制")}</p>}
    </Modal>}
  </>;
}
