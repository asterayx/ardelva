import { useEffect, useState } from "react";
import type { AppCopy } from "../../src/apps/types";
import { api } from "../lib/api";
import { canMakeApp } from "../lib/lightApps";
import { t } from "../lib/i18n";
import { errorText } from "./common";

export function CopyPreview({copy}:{copy:AppCopy}) {
  const d=copy.definition;
  const outputs={pdf:"PDF",document:t("文档"),table:t("表格"),drafts:t("邮件草稿")};
  const kinds={text:t("文本"),number:t("数字"),date:t("日期"),multiline:t("多行文本")};
  return <section className="app-copy">
    <strong>{t("轻应用副本")} · v{copy.version} · {outputs[d.output]}</strong>
    <ul>{d.inputs.map(f=><li key={f.label}>{f.label} · {kinds[f.kind]}</li>)}</ul>
    <strong>{t("执行说明")}</strong>
    <div style={{whiteSpace:"pre-wrap"}}>{d.instructions}</div>
    <strong>{t("运行时使用的资源")}</strong>
    <div>
      {d.scenario==="quote"?t("读取你选择的产品表，按目录价计算，不调用模型。"):
        d.scenario==="leads"?t("使用你的搜索服务和模型，按整张客户表查重。不发信，追加客户前需确认。"):
        d.scenario==="weekly"?t("将填写的材料交给你的模型整理为周报。"):
        t("将输入和所选视图的可见数据交给你的模型。写表需另行确认。")}
    </div>
    {copy.tables>0 && <small>{t("需要重新绑定 {n} 张表",{n:copy.tables})}</small>}
    <small>{t("副本独立保存。原版更新或撤销链接不影响已接收的副本。")}</small>
  </section>;
}

import { AppColumns, type AppSources } from "./AppColumns";
import type { Binding } from "../../src/apps/types";

export function ReceiveApp({copy,token,ticket,version}:{copy:AppCopy;token:string;ticket?:string;version:number}) {
  const [choices,setChoices]=useState<AppSources>();
  const [fields,setFields]=useState<Binding["fields"]>();
  const [selection,setSelection]=useState<string[]>(()=>Array(copy.tables).fill(""));
  const [reviewed,setReviewed]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [saved,setSaved]=useState<{id:string;existing:boolean}>();
  const [reload,refresh]=useState(0);
  const allowed=canMakeApp();
  useEffect(()=>{
    if(!allowed || !copy.tables)return;
    let live=true;
    setFields(undefined);setChoices(undefined);setError("");setReviewed(false);setSelection(Array(copy.tables).fill(""));
    api<AppSources>("GET","/light-apps/sources").then(x=>{if(live)setChoices(x);})
      .catch(e=>{if(live)setError(errorText(e));});
    return ()=>{live=false;};
  },[copy,allowed,reload]);
  if(!allowed)return <p>{t("当前账号不支持接收应用")}</p>;
  if(saved)return <div className="app-copy">
    <strong role="status">{saved.existing?t("你已经接收过这个副本"):t("已保存到「我的应用」")}</strong>
    <a className="btn primary" href={"/tables?app="+encodeURIComponent(saved.id)}>{t("打开我的副本")}</a>
  </div>;
  async function receive() {
    if(busy || !reviewed)return;
    setBusy(true);setError("");
    try {
      const bindings=selection.map(choice=>{
        const [id,view]=JSON.parse(choice);
        return {id,view,seq:choices!.seq,fields};
      });
      setSaved(await api("POST","/light-apps/import",{key:token,ticket,version,appVersion:copy.version,reviewed,bindings}));
    } catch(e) {setError(errorText(e));setReviewed(false);}
    finally {setBusy(false);}
  }
  return <fieldset disabled={busy} className="app-copy">
    <strong>{t("保存为我的副本")}</strong>
    {copy.tables>0 && <>
      <small>{t("只能使用你自己的表格。请选择完整视图，原作者的选区不会带入。")}</small>
      {copy.definition.scenario==="quote" && <small>{t("使用名称和目录价两列。运行时选择产品、数量和成交比例。")}</small>}
      {copy.definition.scenario==="leads" && <small>{t("需绑定含客户名称和来源链接的客户表。搜索前确认目标市场和邮件语言。")}</small>}
      {selection.map((value,i)=><label key={i} className="field">
        {t("资料 {n}",{n:i+1})}
        <select className="select" value={value} onChange={e=>{
          setFields(undefined);setSelection(selection.map((s,j)=>j===i?e.target.value:s));setReviewed(false);setError("");
        }}>
          <option value="">{t("选择自己的表格和视图")}</option>
          {choices?.tables.flatMap(a=>a.views.map(v=><option key={a.id+":"+v.id} value={JSON.stringify([a.id,v.id])}>{a.name} · {v.name}</option>))}
        </select>
      </label>)}
      {selection.length===1 && selection[0] && <AppColumns sources={choices} id={JSON.parse(selection[0])[0]}
        view={JSON.parse(selection[0])[1]} scenario={copy.definition.scenario} fields={fields}
        change={next=>{setFields(next);setReviewed(false);}}/>}
      <div className="link-actions">
        <a href="/tables" target="_blank" rel="noopener noreferrer">{t("我的表格")}</a>
        <button className="btn sm" onClick={()=>refresh(n=>n+1)}>{t("刷新表格列表")}</button>
      </div>
    </>}
    <label><input type="checkbox" checked={reviewed} onChange={e=>setReviewed(e.target.checked)}/> {t("我已核对执行说明和资源范围，保存时不运行")}</label>
    {error && <p role="alert" className="error-text">{error}</p>}
    <button className="btn primary" disabled={!reviewed||selection.some(s=>!s)} onClick={()=>void receive()}>{t("确认接收副本")}</button>
  </fieldset>;
}
