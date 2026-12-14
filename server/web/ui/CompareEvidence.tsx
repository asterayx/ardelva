import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { Modal, errorText } from "./common";

type Evidence = {id:string; title:string; text:string; rev?:number; part?:number};
type Result = {personal:Evidence[]; organization:Evidence[]; partial:boolean};

export function CompareEvidence({endpoint,room,close}:{endpoint:string;room:string;close:()=>void}) {
  const [personal,setPersonal]=useState("");
  const [organization,setOrganization]=useState("");
  const [result,setResult]=useState<Result>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const active=useRef<AbortController|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  async function search() {
    if (active.current || !personal.trim() || !organization.trim()) return;
    const controller=active.current=new AbortController();
    setResult(undefined);
    setError("");
    setBusy(true);
    try {
      const data=await api<Result>("POST",endpoint+"/compare",{personal,organization,confirm:true},{signal:controller.signal});
      if (!controller.signal.aborted) setResult(data);
    } catch(e) {
      if (!controller.signal.aborted) setError(errorText(e));
    } finally {
      active.current=null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return <Modal title={t("分开检索个人与组织资料")} onClose={close}
    actions={<><button className="btn" onClick={close}>{t("关闭")}</button>
      <button className="btn primary" disabled={busy||!personal.trim()||!organization.trim()} onClick={()=>void search()}>
        {busy?t("查找资料中…"):t("确认并分开检索")}
      </button></>}>
    <p className="hint">{t("仅按关键词检索。只有第二个问题会发送到当前组织空间。结果仅本次可见，不交给模型或写入历史。")}</p>
    <label>{t("个人记忆与资料")}<input className="input" value={personal} disabled={busy} maxLength={500}
      autoComplete="off" onChange={e=>{setPersonal(e.target.value);setResult(undefined)}}/></label>
    <label>{t("仅当前空间")} · {room}<input className="input" value={organization} disabled={busy} maxLength={500}
      autoComplete="off" onChange={e=>{setOrganization(e.target.value);setResult(undefined)}}/></label>
    {error&&<p className="error-text" role="alert">{error}</p>}
    {result?.partial&&<p className="hint">{t("检索不完整，部分资料待索引或服务不可用")}</p>}
    {result&&<div className="compare-evidence" aria-live="polite">
      {(["personal","organization"] as const).map(domain=><section key={domain}>
        <strong>{domain==="personal"?t("个人记忆与资料"):room}</strong>
        {!result[domain].length&&<p className="hint">{t("没有匹配的证据")}</p>}
        {result[domain].map(row=><article key={row.id+":"+(row.part??0)}>
          <small>{row.title}{row.rev!==undefined?" · v"+row.rev:""}</small>
          <div>{row.text}</div>
        </article>)}
      </section>)}
    </div>}
  </Modal>;
}
