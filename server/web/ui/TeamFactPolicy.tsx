import { useState } from "react";
import type { Entry, Item } from "../../src/org/spaceTypes";
import { api } from "../lib/api";
import { locale, t } from "../lib/i18n";
import { errorText, Modal, askConfirm } from "./common";

const labels = () => ({
  fact: t("事实"), decision: t("决定"), rule: t("规则"), experience: t("经验"),
});
function localDate(ms?: number) {
  if (ms === undefined) return "";
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2,"0");
  return date.getFullYear()+"-"+pad(date.getMonth()+1)+"-"+pad(date.getDate())+"T"+
    pad(date.getHours())+":"+pad(date.getMinutes())+":"+pad(date.getSeconds());
}
function timestamp(value: string, original?: number) {
  // Do not round an existing subsecond value when only the category changed.
  if (value === localDate(original)) return original;
  if (!value) return null;
  const ms = new Date(value).getTime();
  if (!Number.isSafeInteger(ms) || ms < 0 || localDate(ms)!==(value.length===16?value+":00":value)) throw Error(t("日期无效"));
  return ms;
}
const key = (i?: {id:string;rev:number}) => i ? i.id + "/" + i.rev : "";

export function TeamFactPolicy({entry, choices, base, close, saved}:{
  entry:Entry; choices:Item[]; base:string; close:()=>void; saved:()=>void;
}) {
  const [type,setType] = useState(entry.factType ?? "fact");
  const [start,setStart] = useState(localDate(entry.effectiveFrom));
  const [end,setEnd] = useState(localDate(entry.effectiveUntil));
  const initialPrior = entry.unavailablePredecessor ? "unavailable" : key(entry.supersedes);
  const [prior,setPrior] = useState(initialPrior);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const candidates = choices.filter(i=>i.kind==="memory" && i.approved && !i.deleted && i.id!==entry.id);
  const changed = type!==(entry.factType??"fact") || start!==localDate(entry.effectiveFrom) ||
    end!==localDate(entry.effectiveUntil) || prior!==initialPrior;
  const save = async () => {
    setBusy(true);
    try {
      const effectiveFrom=timestamp(start,entry.effectiveFrom);
      const effectiveUntil=timestamp(end,entry.effectiveUntil);
      if (effectiveUntil!=null && effectiveUntil <= (effectiveFrom??0))
        throw Error(t("失效时间须晚于生效时间"));
      const target = candidates.find(i=>key(i)===prior);
      if (prior && prior!==initialPrior && !target)
        throw Error(t("空间内容已更新，请刷新重试"));
      await api("POST",base+"/save/"+entry.id,{
        rev:entry.rev, text:entry.text, factType:type, effectiveFrom, effectiveUntil,
        ...(prior===initialPrior?{}:{supersedes:target?{id:target.id,rev:target.rev}:null}),
      });
      saved();
    } catch(e) {
      setError(errorText(e));
    } finally { setBusy(false); }
  };
  return <Modal title={t("记忆设置")} onClose={()=>{if(!busy)close()}} protect actions={<>
    <button className="btn ghost" disabled={busy} onClick={async()=>{if(!changed||await askConfirm(t("放弃未保存的修改？"),{confirm:t("放弃"),danger:true}))close()}}>{t("取消")}</button>
    <button className="btn primary" disabled={busy||!changed} onClick={save}>{t("保存")}</button>
  </>}>
    <p>{entry.title} · v{entry.rev}</p>
    <label className="field"><span>{t("记忆类别")}</span>
      <select className="select" value={type} onChange={e=>setType(e.target.value as typeof type)}>
        {Object.entries(labels()).map(([id,name])=><option key={id} value={id}>{name}</option>)}
      </select>
    </label>
    <label className="field"><span>{t("生效时间")}</span>
      <input type="datetime-local" className="input" step="1" value={start} onChange={e=>setStart(e.target.value)}/>
    </label>
    <label className="field"><span>{t("失效时间")}</span>
      <input type="datetime-local" className="input" step="1" value={end} onChange={e=>setEnd(e.target.value)}/>
    </label>
    <p className="hint">{t("时间使用本地时区，留空表示不限。")}</p>
    <label className="field"><span>{t("替代已批准的记忆")}</span>
      <select className="select" style={{maxWidth:"100%"}} value={prior} onChange={e=>setPrior(e.target.value)}>
        <option value="">{t("不替代")}</option>
        {entry.unavailablePredecessor&&<option value="unavailable">{t("原替代对象已不可用")}</option>}
        {entry.supersedes&&!candidates.some(i=>key(i)===key(entry.supersedes))&&
          <option value={key(entry.supersedes)}>{t("保留原替代记录")}</option>}
        {candidates.map(i=><option key={key(i)} value={key(i)}>{i.title} · v{i.rev}</option>)}
      </select>
    </label>
    <p className="hint">{t("保存后需要重新批准。仅在确认批准替代时，原记忆才会撤批。")}</p>
    {error&&<p role="alert" className="error-text">{error}</p>}
  </Modal>;
}

export function ApprovalSummary({entry,prior}:{entry:Entry;prior?:Entry}) {
  return <>
    <strong>{entry.title} · v{entry.rev} · {labels()[entry.factType??"fact"]}</strong>
    {entry.effectiveFrom!==undefined&&<p>{t("生效时间")} · {new Date(entry.effectiveFrom).toLocaleString(locale)}</p>}
    {entry.effectiveUntil!==undefined&&<p>{t("失效时间")} · {new Date(entry.effectiveUntil).toLocaleString(locale)}</p>}
    {prior&&<p>{t("同时撤销以下记忆的批准")} · {prior.title} · v{prior.rev}</p>}
    <div style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere",maxHeight:"35vh",overflowY:"auto"}}>{entry.text}</div>
  </>;
}
