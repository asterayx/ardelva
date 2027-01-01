import { ShareDialog } from "./LinkSharing";
import { AppRunDialog, Rebind, type AppRunDraft } from "./AppRun";
import { useCallback, useEffect, useState } from "react";
import { Link } from "wouter";
import { ArrowRight, Plus, Sparkles, Table2, X } from "lucide-react";
import { customerLimit, specialize, type Scenario, fieldKinds, results, type Definition, type Binding, type SavedApp, type Sources } from "../../src/apps/types";
import type { ActivityPage, TableActivity } from "../../src/tables/types";
import { useCopyFeedback } from "../lib/useCopyFeedback";
import { recipientCode } from "../../src/apps/recipient";
import { APIError, api, auth } from "../lib/api";
import { lang, t } from "../lib/i18n";
import { NotesAPI } from "../lib/notes";
import { type AppStart, type Question, useAppStart } from "../lib/lightApps";
import { Modal, askConfirm, errorText, useDraftClose } from "./common";
import "./light-apps.css";

const kinds = { text:t("文本"), number:t("数字"), date:t("日期"), multiline:t("多行文本") };
const outputs = { table:t("表格"), document:t("文档"), drafts:t("邮件草稿"), pdf:"PDF" };
const key = (a: TableActivity) => a.table + "/" + a.id;
const close = () => useAppStart.setState({start:undefined});

export function LightApps({ start }: {start:AppStart}) {
  const [sharing,setSharing]=useState(false);
  const [running,setRunning]=useState(false);
  const [runDrafts,setRunDrafts]=useState<Record<string,AppRunDraft>>({});
  const [apps,setApps] = useState<SavedApp[]>();
  const [current,setCurrent] = useState<SavedApp>();
  const [def,setDef] = useState<Definition>();
  const [bindings,setBindings] = useState<Binding[]>(start.kind==="table" ? [start.binding] : []);
  const [questions,setQuestions] = useState<Question[]>(start.kind==="chat" ? start.questions : []);
  const [activities,setActivities] = useState<TableActivity[]>([]);
  const [picked,setPicked] = useState<string[]>([]);
  const [request,setRequest] = useState("");
  const [error,setError] = useState("");
  const [loadFailed,setLoadFailed] = useState(false);
  const [loadKey,setLoadKey] = useState(0);
  const [modelRequired,setModelRequired] = useState(false);
  const [busy,setBusy] = useState(false);
  const [saved,setSaved] = useState(false);
  const library = start.kind==="library" && !def;
  const dirty = !library && (!!request.trim() || (!!def && !saved));
  const guardClose = useDraftClose(dirty, busy, close);
  const runDraftKey = current ? `${current.id}:${current.version}` : "";
  const saveRunDraft = useCallback((d: AppRunDraft) => {
    if (!runDraftKey) return;
    setRunDrafts((prev) => ({ ...prev, [runDraftKey]: d }));
  }, [runDraftKey]);
  useEffect(()=>{
    let live=true;
    setError("");
    setLoadFailed(false);
    async function load() {
      if (start.kind==="library") {
        const data = await api<{items:SavedApp[]}>("GET","/light-apps");
        if(!live)return;
        setApps(data.items);
        if (loadKey === 0) {
          const item=data.items.find(a=>a.id===start.id);
          if(item){setCurrent(item);setDef(item.definition);setBindings(item.bindings);setSaved(true);}
        }
      } else if(start.kind==="journal") {
        const [chats, page] = await Promise.all([
          NotesAPI.journalChats(start.noteId),
          auth.localLibrary?{items:[]}:api<ActivityPage>("GET","/journal/table-activity?day="+start.day),
        ]);
        if(!live) return;
        setQuestions(chats.items.map(q=>({conv:q.convId,id:q.id,text:q.text,selected:start.questions?.some(p=>p.id===q.id)??false})));
        setActivities(page.items);
      }
    }
    load().catch(e=>{if(live){setError(errorText(e));setLoadFailed(true);}});
    return ()=>{live=false;};
  },[start,loadKey]);

  const {copy,result}=useCopyFeedback();
  const [code,setCode]=useState("");
  useEffect(()=>{if(auth.demoReader)void recipientCode(auth.userId).then(setCode);},[]);
  const selected = questions.filter(q=>q.selected);
  const edits = activities.filter(a=>picked.includes(key(a)));
  const needsRule = edits.some(a=>a.removed||a.updated);
  const sources: Sources = {
    questions: selected.map(({conv,id})=>({conv,id})),
    tables:bindings,
    activities:start.kind==="journal" ? edits.map(a=>({day:start.day,table:a.table,id:a.id})) : [],
  };
  function edit(patch:Partial<Definition>) {
    if(def) setDef({...def,...patch});
    setSaved(false);
  }
  function field(i:number, patch:Partial<Definition["inputs"][number]>) {
    if(def) edit({inputs:def.inputs.map((f,n)=>n===i?{...f,...patch}:f)});
  }
  async function backToLibrary() {
    if (busy) return;
    if (dirty && !(await askConfirm(t("放弃未保存的修改？"), { confirm: t("放弃"), danger: true }))) return;
    setCurrent(undefined);
    setDef(undefined);
    setBindings([]);
    setRequest("");
    setError("");
    setLoadFailed(false);
    setModelRequired(false);
    setSaved(false);
  }
  async function submit(action:"generate"|"save"|"copy") {
    if(busy) return;
    setBusy(true); setError(""); setLoadFailed(false); setModelRequired(false);
    try {
      if (action==="generate") {
        const data = await api<Pick<SavedApp,"definition"|"bindings">>("POST","/light-apps/generate", {
          sources:def ? {questions:[],activities:[],tables:bindings} : sources, previous:def, request, language:lang,
        });
        setDef(data.definition); setBindings(data.bindings); setRequest(""); setSaved(false);
      } else {
        const base = action==="copy" ? undefined : current;
        const app=await api<SavedApp>("POST","/light-apps",{id:base?.id,version:base?.version,definition:def,bindings});
        setCurrent(app); setBindings(app.bindings); setDef(app.definition); setSaved(true);
        if (start.kind==="library") {
          setApps(prev => prev ? [app, ...prev.filter(item => item.id !== app.id)] : [app]);
        }
      }
    } catch(e) {
      setModelRequired(e instanceof APIError && e.code === "model_required");
      setError(errorText(e));
    }
    finally { setBusy(false); }
  }
  async function removeApp(app:SavedApp) {
    if(busy || !(await askConfirm(t("删除「{name}」的全部版本和运行记录？原表、对话、分享链接及已领取副本会保留。",{name:app.definition.name}),{confirm:t("删除"),danger:true})))return;
    setBusy(true);setError("");setLoadFailed(false);
    try {
      await api("DELETE","/light-apps?id="+encodeURIComponent(app.id)+"&version="+app.version);
      setApps(list=>list?.filter(item=>item.id!==app.id));
    } catch(e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  const title = library ? t("我的应用") : def ? t("应用预览") : t("做成小应用");
  const requiresTable=def?.scenario==="quote" || def?.scenario==="leads";
  const missingTable=requiresTable && bindings.length!==1;
  const canGenerate = !!(selected.length||bindings.length||edits.length) && (!needsRule||!!request.trim());
  if(sharing && current)return <ShareDialog target={{kind:"app",source:current.id,appVersion:current.version}} close={()=>setSharing(false)}/>;
  if(running && current) return <AppRunDialog app={current} close={close} back={()=>setRunning(false)} draft={runDrafts[runDraftKey]} onDraft={saveRunDraft}/>;
  return <Modal title={title} onClose={guardClose} actions={<>
    <button className="btn" disabled={busy} onClick={guardClose}>{t("关闭")}</button>
    {start.kind==="library" && def && <button className="btn" disabled={busy} onClick={()=>void backToLibrary()}>{t("返回列表")}</button>}
    {def && current && <button className="btn" disabled={busy||missingTable||!!request.trim()} onClick={()=>void submit("copy")}>{t("另存为")}</button>}
    {saved && current && <button className="btn primary" disabled={busy||!!request.trim()} onClick={()=>setRunning(true)}>{t("填写并运行")}</button>}
    {def ? !saved && <button className="btn primary" disabled={busy||missingTable||saved||!!request.trim()} onClick={()=>void submit("save")}>{current?t("更新应用"):t("保存应用")}</button>
      : !library && <button className="btn primary" disabled={busy||!canGenerate} onClick={()=>void submit("generate")}><Sparkles size={15}/>{busy?t("正在生成…"):t("生成预览")}</button>}
  </>}>
    <div className="modal-scroll light-app">
      {auth.localLibrary && <small>{t("应用和运行记录仅保存在本机浏览器。")}</small>}
      {library && <>
        {code && <div className="field">
          <label>{t("我的轻应用接收码")}
            <input className="input" readOnly value={code} onFocus={e=>e.target.select()}/>
          </label>
          <button className="btn sm" onClick={()=>void copy(code)}>{result==="copied"?t("已复制"):result==="failed"?t("复制失败，请手动选择接收码"):t("复制接收码")}</button>
          <small>{t("把接收码发给同事，让对方与你分享轻应用。")}</small>
        </div>}
        {!apps && !error && t("加载中…")}
        {apps?.length===0 && (
          <div>
            <p>{t("可以从助理回答下方、表格的更多菜单，或日记的表格动态与笔记助理中选择「做成小应用」。")}</p>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
              <Link href="/" className="btn sm" onClick={close}>{t("前往对话")}</Link>
              <Link href="/tables" className="btn sm" onClick={close}>{t("前往表格")}</Link>
            </div>
          </div>
        )}
        {apps?.map(a=><div key={a.id} className="la-choice"><button disabled={busy} className="la-card" onClick={()=>{setCurrent(a);setDef(a.definition);setBindings(a.bindings);setSaved(true);}}>
          <strong>{a.definition.name}</strong><small>{outputs[a.definition.output]} · v{a.version}</small><ArrowRight size={16}/>
        </button><button className="btn" disabled={busy} onClick={()=>void removeApp(a)}>{t("删除应用")}</button></div>)}
      </>}
      {!library && <fieldset disabled={busy}>
        {!def && <>
          {questions.length>0 && <strong>{t("选作素材的问答")}</strong>}
          {questions.map((q,i)=><label className="la-choice" key={q.id}>
            <input type="checkbox" checked={q.selected} onChange={()=>setQuestions(questions.map((v,n)=>i===n?{...v,selected:!v.selected}:v))}/>
            <span>{q.text}</span>
          </label>)}
          {activities.length>0 && <strong>{t("表格动态")}</strong>}
          {activities.map(a=><label className="la-choice" key={key(a)}>
            <input type="checkbox" checked={picked.includes(key(a))} onChange={()=>setPicked(picked.includes(key(a))?picked.filter(k=>k!==key(a)):[...picked,key(a)])}/>
            <span>{a.start} · {a.name} · {a.created && t("新建表格")} +{a.added} / {t("修改 {n} 条",{n:a.updated})} / {t("删除 {n} 条",{n:a.removed})}</span>
          </label>)}
          {start.kind==="journal" && !questions.length && !activities.length && <small>{t("没有可用的问答或表格动态")}</small>}
          <small>{t("生成时会将选中的问答、活动摘要和表结构交给当前模型，不发送表格单元格内容。")}</small>
        </>}
        {def?.scenario!=="weekly" && bindings.map(b=><div key={b.id} className="la-source"><Table2 size={16}/>{b.name}
          {start.kind==="table" && b.id===start.binding.id && b.view===start.binding.view && " · "+start.viewName}
          {b.rows.length>0 && " · "+t("已选 {n} 行",{n:b.rows.length})}
          {def && !def.scenario && <button className="btn sm" onClick={()=>{setBindings(bindings.filter(item=>item!==b));setSaved(false);}}>{t("移除绑定")}</button>}
        </div>)}
        {saved && current && <button className="btn" disabled={!!request.trim()} onClick={()=>setSharing(true)}>{t("分享给同事")}</button>}
        {def && def.scenario!=="weekly" && <Rebind scenario={def.scenario} bindings={missingTable?[]:bindings} change={next=>{setBindings(next);setSaved(false);}}/>}
        {def && <>
          <label className="field">{t("应用名称")}<input aria-label={t("应用名称")} className="input" maxLength={80} value={def.name} onChange={e=>edit({name:e.target.value})}/></label>
          <label className="field">{t("应用类型")}<select className="input" value={def.scenario??""} onChange={e=>{
            setBindings(bindings.map(({fields,...b})=>b));
            setDef(specialize(def,e.target.value as Scenario || undefined,lang));setSaved(false);
          }}>
            <option value="">{t("通用应用")}</option>
            <option value="quote">{t("产品报价")}</option>
            <option value="weekly">{t("行政周报")}</option>
            <option value="leads">{t("搜索获客")}</option>
          </select></label>
          {def.scenario==="quote" && <small>{t("使用名称和目录价两列。运行时选择产品、数量和成交比例。")}</small>}
          {def.scenario==="weekly" && <small>{t("每个多行输入对应一个栏目。空白栏目会列入缺失材料。")}</small>}
          {def.scenario==="leads" && <small>{t("需绑定含客户名称和来源链接的客户表。搜索前确认目标市场和邮件语言。")}</small>}
          <strong>{t("每次使用时填写")}</strong>
          {def.inputs.map((f,i)=><div key={i} className="la-param">
            <input className="input" disabled={!!def.scenario && !(def.scenario==="weekly" && i>0)} aria-label={t("参数名")} maxLength={60} value={f.label} onChange={e=>field(i,{label:e.target.value})}/>
            <select className="input" disabled={!!def.scenario} aria-label={t("类型")} value={f.kind} onChange={e=>field(i,{kind:e.target.value as typeof f.kind,value:""})}>
              {fieldKinds.map(k=><option key={k} value={k}>{kinds[k]}</option>)}
            </select>
            <button className="icon-btn" disabled={def.scenario?def.scenario!=="weekly"||!i||def.inputs.length===2:def.inputs.length===1} aria-label={t("删除")} onClick={()=>edit({inputs:def.inputs.filter((_,n)=>n!==i)})}><X size={15}/></button>
            {f.kind==="multiline" ? <textarea className="textarea" maxLength={def.scenario==="quote"?customerLimit:1500} aria-label={f.label} placeholder={t("默认值（可选）")} value={f.value} onChange={e=>field(i,{value:e.target.value})}/> :
              <input className="input" aria-label={f.label} placeholder={t("默认值（可选）")} type={f.kind} value={f.value} onChange={e=>field(i,{value:e.target.value})}/>}
          </div>)}
          <button className="btn sm" disabled={def.inputs.length>=16 || (!!def.scenario && def.scenario!=="weekly")} onClick={()=>edit({inputs:[...def.inputs,{label:"",kind:def.scenario==="weekly"?"multiline":"text",value:""}]})}><Plus size={14}/>{t("添加参数")}</button>
          <label className="field">{t("执行说明")}<textarea readOnly={def.scenario==="quote"} aria-label={t("执行说明")} className="textarea" rows={5} value={def.instructions} onChange={e=>edit({instructions:e.target.value})}/></label>
          <label className="field">{t("输出格式")}<select disabled={!!def.scenario} className="input" value={def.output} onChange={e=>edit({output:e.target.value as Definition["output"]})}>
            {results.map(k=><option key={k} value={k}>{outputs[k]}</option>)}
          </select></label>
          <small>{t("请检查默认值与说明中是否含有私人信息。")}</small>
        </>}
        <label className="field">{def?t("请助理修改"):needsRule?t("请补充手动整理时使用的规则"):t("你希望这个应用做什么？")}
          <textarea className="textarea" rows={2} value={request} maxLength={1500} onChange={e=>setRequest(e.target.value)}/>
        </label>
        {def && <button className="btn" disabled={!request.trim()} onClick={()=>void submit("generate")}>{busy?t("处理中…"):t("按要求修改")}</button>}
      </fieldset>}
    </div>
    {saved && current && <p role="status">{t("已保存到「我的应用」")} · v{current.version}</p>}
    {error && <p className="error-text" role="alert">
      {error}
      {loadFailed && <>{" "}<button type="button" className="btn sm" disabled={busy} onClick={() => setLoadKey((n) => n + 1)}>{t("重试")}</button></>}
      {modelRequired && <>{" "}<Link href="/settings#providers" onClick={close}>{t("前往设置 → 模型服务商")}</Link></>}
    </p>}
  </Modal>;
}
