import { downloadResult } from "../lib/appFile";
import { useEffect, useState } from "react";
import { customerLimit } from "../../src/apps/types";
import type { QuoteLine, Product, AppRows, AppRun, Binding, SavedApp } from "../../src/apps/types";
import { api, auth } from "../lib/api";
import { t } from "../lib/i18n";
import { Modal, errorText } from "./common";

import { AppColumns, type AppSources } from "./AppColumns";

export function Rebind({bindings,change,scenario}:{bindings:Binding[];change:(b:Binding[])=>void;scenario?:SavedApp["definition"]["scenario"]}) {
  const [sources,setSources]=useState<AppSources>();
  const [error,setError]=useState("");
  async function load() {
    setError("");
    try { setSources(await api<AppSources>("GET","/light-apps/sources")); }
    catch(e) { setError(errorText(e)); }
  }
  const showColumns=scenario==="quote" || scenario==="leads";
  const [opened,setOpened]=useState(false);
  useEffect(()=>{if(showColumns)void load();},[showColumns]);
  return <>
    <button className="btn sm" onClick={()=>{setOpened(true);void load();}}>{bindings.length?t("重新绑定表格"):t("绑定表格")}</button>
    {error && <small role="alert">{error}</small>}
    {bindings.length===1 && <AppColumns sources={sources} {...bindings[0]} scenario={scenario}
      change={fields=>change([{...bindings[0],fields}])}/>}
    {opened && sources && <>
      {bindings.length>0 && <small>{t("刷新原选区或改用整个视图，更新应用后生效。")}</small>}
      {!sources.tables.length && <small>{t("请先创建表格")}</small>}
      {(bindings.length?bindings:[null]).map((b,i)=><label className="field" key={i}>{b?.name??t("选择来源")}
        <select className="input" value="" onChange={e=>{
          if(!e.target.value)return;
          const refresh=b && e.target.value==="refresh";
          const [id,view]=refresh?[b.id,b.view]:JSON.parse(e.target.value);
          const table=sources.tables.find(x=>x.id===id)!;
          const next={id,name:table.name,seq:sources.seq,view,rows:refresh?b.rows:[],fields:refresh?b.fields:undefined};
          change(b?bindings.map((v,n)=>n===i?next:v):[next]);
        }}>
          <option value="">{t("选择来源")}</option>
          {b && <option disabled={!sources.tables.some(a=>a.id===b.id)} value="refresh">{t("刷新原选区")}</option>}
          {sources.tables.map(a=>a.views.map(v=><option key={a.id+v.id} value={JSON.stringify([a.id,v.id])}>{a.name} · {v.name}</option>))}
        </select>
      </label>)}
    </>}
  </>;
}

function printResult(title:string,text:string) {
  const frame=document.createElement("iframe");
  frame.hidden=true;
  document.body.append(frame);
  const doc=frame.contentDocument!;
  doc.title=title;
  const pre=doc.createElement("pre");
  pre.style.cssText="white-space:pre-wrap;overflow-wrap:anywhere;font:12pt/1.65 sans-serif";
  pre.textContent=text;
  doc.body.append(pre);
  const win=frame.contentWindow!;
  win.onafterprint=()=>frame.remove();
  win.print();
}

export interface AppRunDraft {
  values: string[];
  lines: QuoteLine[];
  filter: string;
  search: boolean;
}

export function AppRunDialog({app,back,close,draft:initialDraft,onDraft}:{app:SavedApp;back:()=>void;close:()=>void;draft?:AppRunDraft;onDraft?:(d:AppRunDraft)=>void}) {
  const {id,version,definition:def}=app;
  const [values,setValues]=useState(()=>initialDraft && initialDraft.values.length===def.inputs.length ? initialDraft.values : def.inputs.map(f=>f.value));
  const [lines,setLines]=useState<QuoteLine[]>(()=>initialDraft?.lines?.length ? initialDraft.lines : [{product:"",quantity:"1",percent:"100"}]);
  const [filter,setFilter]=useState(()=>initialDraft?.filter ?? "");
  const [products,setProducts]=useState<Product[]>([]);
  const [search,setSearch]=useState(()=>initialDraft?.search ?? false);
  const [result,setResult]=useState<AppRun>();
  const [draft,setDraft]=useState<AppRows>([]);
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(true);
  const [previous,setPrevious]=useState(true);
  useEffect(()=>{onDraft?.({values,lines,filter,search});},[values,lines,filter,search,onDraft]);
  const p=result?.proposal;
  const invalid=def.scenario==="weekly"?(!values[0]||!values.slice(1).some(v=>v.trim())):
    values.some(v=>!v.trim()) || (def.scenario==="quote" && lines.some(l=>!l.product||!l.quantity||!l.percent)) ||
    (def.scenario==="leads" && !search);
  const modified=!result?.leads && p && JSON.stringify(draft)!==JSON.stringify(p.rows);
  function show(r:AppRun) {
    setResult(r);
    setDraft(r.leads && !r.proposal?.committed?[]:r.proposal?.rows??[]);
  }
  useEffect(()=>{
    if(!previous)return;
    let live=true;
    let timer:number;
    async function read() {
      try {
        const {item}=await api<{item:AppRun|null}>("GET","/light-apps/runs?id="+encodeURIComponent(id)+"&version="+version);
        if(!live)return;
        if(item)show(item);
        if(def.scenario==="quote"){
          const list=await api<{products:Product[]}>("GET","/light-apps/runs?products=1&id="+encodeURIComponent(id)+"&version="+version);
          if(!live)return;
          setProducts(list.products);
        }
        if(item?.status==="running") {
          setBusy(false);
          timer=window.setTimeout(read,2000);
          return;
        }
      } catch(e) { if(live)setError(errorText(e)); }
      if(live)setBusy(false);
    }
    void read();
    return ()=>{ live=false;window.clearTimeout(timer); };
  },[id,version,previous]);
  async function submit(action:"run"|"trial"|"edit"|"confirm") {
    if(busy)return;
    setError("");setBusy(true);
    try {
      if(action==="run" || action==="trial") {
        setResult(undefined);setPrevious(false);setSearch(false);
        show(await api<AppRun>("POST","/light-apps/runs",{run:crypto.randomUUID(),id,version,values,trial:action==="trial",lines:def.scenario==="quote"?lines:undefined,search}));
      } else if(p && result) {
        show(await api<AppRun>("POST","/light-apps/review",{run:result.run,token:p.token,rows:draft,confirm:action==="confirm"}));
      }
    } catch(e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  return <Modal title={def.name+" · v"+version} onClose={close} actions={<>
    <button className="btn" onClick={close}>{t("关闭")}</button>
    <button disabled={busy} className="btn" onClick={back}>{t("编辑应用")}</button>
  </>}>
    <div className="modal-scroll light-app">
      <fieldset disabled={busy}>
        {def.scenario==="quote"?<small>{t("使用已绑定产品的目录价。成交比例填 90 表示九折。")}</small>:def.scenario==="leads"?<small>{t("市场和客户类型会发送给搜索服务。模型只接收搜索结果和本次输入，客户表在本地查重。")}</small>:<small>{t("本次填写不会更改默认值。当前模型会收到输入和绑定范围内的可见数据，可能产生模型费用。")}</small>}
        {app.bindings.map((b,i)=><strong key={i}>{b.name} · {b.rows.length?t("已选 {n} 行",{n:b.rows.length}):t("当前视图")}</strong>)}
        {def.inputs.map((f,i)=>{
          const props={required:!(def.scenario==="weekly" && i>0),value:values[i],maxLength:def.scenario==="quote"?customerLimit:1500,"aria-label":f.label,onChange:(e:React.ChangeEvent<HTMLInputElement|HTMLTextAreaElement>)=>{
            setValues(values.map((v,n)=>i===n?e.target.value:v));setResult(undefined);setError("");
          }};
          return <label key={i} className="field">{f.label}{def.scenario==="quote" && <small>{values[i].length} / {customerLimit}</small>}
            {f.kind==="multiline"?<textarea {...props} className="textarea" rows={5}/>:<input {...props} className="input" type={f.kind} step={f.kind==="number"?"any":undefined}/>}
          </label>;
        })}
        {def.scenario==="quote" && <>
          {products.length>20 && <label className="field">{t("搜索产品")}<input className="input" type="search" value={filter} onChange={e=>setFilter(e.target.value)}/></label>}
          {lines.map((line,i)=>{
            const change=(patch:Partial<QuoteLine>)=>{setResult(undefined);setLines(lines.map((l,n)=>i===n?{...l,...patch}:l));};
            return <div className="la-line" key={i}>
              <select aria-label={t("产品")+" "+(i+1)} className="input" value={line.product} onChange={e=>change({product:e.target.value})}>
                <option value="">{t("选择产品")}</option>
                {products.filter(v=>v.id===line.product || v.name.toLowerCase().includes(filter.trim().toLowerCase())).map(v=><option key={v.id} value={v.id}>{v.name} · ¥{(v.cents/100).toFixed(2)}</option>)}
              </select>
              <label>{t("数量")}<input className="input" type="number" min="1" value={line.quantity} onChange={e=>change({quantity:e.target.value})}/></label>
              <label>{t("成交比例 %")}<input className="input" type="number" min="0" max="100" step="0.01" value={line.percent} onChange={e=>change({percent:e.target.value})}/></label>
              <button className="btn sm" disabled={lines.length===1} onClick={()=>{setResult(undefined);setLines(lines.filter((_,n)=>i!==n));}}>{t("删除")}</button>
            </div>;
          })}
          <button className="btn sm" disabled={lines.length>=30} onClick={()=>{setResult(undefined);setLines([...lines,{product:"",quantity:"1",percent:"100"}]);}}>{t("添加产品")}</button>
        </>}
        {def.scenario==="leads"?<label className="la-choice"><input type="checkbox" checked={search} onChange={e=>setSearch(e.target.checked)}/>{t("允许本次联网搜索。仅生成草稿，不发信。")}</label>:auth.localLibrary?<small>{t("应用和运行记录仅保存在本机浏览器。")}</small>:<small>{t("试跑仅预览。正式运行会保存结果到新对话。两种模式均不联网搜索、不发信，写表需另行确认。")}</small>}
        <div className="la-actions">
          <button className="btn" disabled={invalid} onClick={()=>void submit("trial")}>{t("试跑")}</button>
          <button className="btn primary" disabled={invalid} onClick={()=>void submit("run")}>{t("运行")}</button>
        </div>
        {busy && <small role="status">{t("处理中…")}</small>}
        {error && <div role="alert" className="error-text">{error}</div>}
        {previous && result?.status==="running" && <small role="status">{t("上次运行仍在进行，可以另行运行。")}</small>}
        {result?.status==="failed" && <small>{t("上次运行失败，请重试")}</small>}
        {result?.status==="done" && <>
          <strong>{previous?t("上次运行结果"):result.trial?t("试跑结果"):t("运行结果")} · {new Date(result.started).toLocaleString()}</strong>
          {result.leads?.length?result.leads.map((l,i)=><div className="la-result" key={l.url+" "+l.name}>
            <label className="la-choice">
              {p && !p.committed && <input type="checkbox" checked={draft.includes(p.rows[i])} onChange={e=>setDraft(e.target.checked?[...draft,p.rows[i]]:draft.filter(r=>r!==p.rows[i]))}/>}
              <strong>{l.name}</strong>
            </label>
            <a href={l.url} target="_blank" rel="noopener noreferrer">{l.url}</a>
            {l.mixedLanguage && <strong role="alert" className="error-text">{t("草稿可能混入其他语言，请核对后再使用。")}</strong>}
            <p>{l.draft}</p>
          </div>):def.output==="table"?<Grid numericColumns={p?.numericColumns} rows={p?draft:JSON.parse(result.text!)} change={p && !p.committed ? setDraft : undefined}/>:<div className="la-result">{result.text}</div>}
          {result.appendIssue && <small role="status">{result.appendIssue}</small>}
          {result.file?<button className="btn" onClick={()=>downloadResult(result.file!)}>{t("下载")} · {result.file.name}</button>:def.output==="pdf" && <button className="btn" onClick={()=>printResult(def.name,result.text!)}>{t("打印或另存为 PDF")}</button>}
          {result.conv && <a href={"/c/"+result.conv}>{t("查看运行对话")}</a>}
          {p && (p.committed?<strong>{t("已追加到表格")}</strong>:<>
            <strong>{t("待追加到「{name}」",{name:p.name})}</strong>
            <button className="btn" disabled={!draft.length} onClick={()=>void submit(modified?"edit":"confirm")}>{modified?t("更新待写入内容"):t("确认追加 {n} 行",{n:draft.length})}</button>
          </>)}
        </>}
      </fieldset>
    </div>
  </Modal>;
}

function Grid({rows,change,numericColumns}:{rows:AppRows;numericColumns?:string[];change?:(next:AppRows)=>void}) {
  const keys=[...new Set(rows.flatMap(row=>Object.keys(row)))];
  return <div className="la-grid"><table>
    <thead><tr>{keys.map(k=><th key={k}>{k}</th>)}</tr></thead>
    <tbody>{rows.map((row,i)=><tr key={i}>{keys.map(k=>{
      const value=Object.hasOwn(row,k)?row[k]:undefined;
      const isNumber=numericColumns?.includes(k)??typeof value==="number";
      return <td key={k}>{!change || value===undefined ? value :
        <input aria-label={k+" "+(i+1)} className="input" type={isNumber?"number":"text"} step={isNumber?"any":undefined}
          value={value} onChange={e=>{
            const next=isNumber && e.target.value!==""?e.target.valueAsNumber:e.target.value;
            if(typeof next==="number" && !Number.isFinite(next))return;
            change(rows.map((r,n)=>n===i?{...row,[k]:next}:r));
          }}/>}</td>;
    })}</tr>)}</tbody>
  </table></div>;
}
