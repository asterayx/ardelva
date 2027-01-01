import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Square } from "lucide-react";
import { writingSettings } from "../../src/notes/writing";
import { splitFrontmatterBlock } from "../../src/notes/properties";
import { Composition, saveEditions } from "../lib/composeRun";
import type { Bundle, Turn } from "../lib/compose";
import { t } from "../lib/i18n";
import { AgentFrame } from "./AgentFrame";
import { askConfirm } from "./common";
import { Markdown } from "../markdown/Markdown";
import "./writing.css";

const modes = {
  web: ["网页翻译","粘贴英文文章网址，逐段翻译并保留来源。","读取并翻译"],
  images: ["图文对照","按文件名顺序识别截图。写入时在同目录创建两份单语文档和 SVG 插图。","识别并翻译"],
  minutes: ["讨论纪要","与助理讨论后，整理决定、建议和待确认事项。","生成并复核纪要"],
  long: ["分章长文","说明主题、读者和写作要求，助理会逐章撰写并检查字数。","开始写作"],
};

type Props = {
  /// 文档的固定身份（个人笔记的 note.id、团队文档的 id）：任务按它找回，改名、移动后还在，同一路径的新文档拿不到旧任务
  id:string;
  path:string;
  settings:NonNullable<ReturnType<typeof writingSettings>>;
  team?:{base:string;id:string;path:string;rev:number;canCreate:boolean};
  current:()=>string|undefined;
  apply:(before:string,after:string)=>Promise<void>;
  close:()=>void;
  standard?:()=>void;
  native?:boolean;
};

// 一次写作流程（读网页、逐段翻译、分章写作……）要跑好几分钟，由网页一步步向服务器要结果。
// 流程和已经得到的内容放在这里（按文档各一份，只在内存里），不跟着面板走：
// 中途去看别的笔记、对话，流程接着跑，回来时进度或结果还在。关掉面板、刷新页面才会丢。
// 什么时候放掉：关掉面板；离开时还没开始或者已经写入文档；文档被删除（pruneWriting）。
type Session={scope:string;doc:string;job:Composition|null;snapshot:string;rev?:number;values:Record<string,unknown>;listeners:Set<()=>void>};
const sessions=new Map<string,Session>();
const PERSONAL="personal";

/// 个人库里已经不在的文档（删除了）：停掉它的流程，放掉内容
export function pruneWriting(alive:(id:string)=>boolean){
  for(const [key,s] of sessions)if(s.scope===PERSONAL&&!alive(s.doc)){s.job?.cancel();sessions.delete(key);}
}
function useField<T>(s:Session,name:string,initial:T):[T,(v:T|((old:T)=>T))=>void]{
  if(!(name in s.values))s.values[name]=initial;
  const value=useSyncExternalStore(cb=>{s.listeners.add(cb);return ()=>{s.listeners.delete(cb);};},()=>s.values[name] as T);
  const set=useCallback((v:T|((old:T)=>T))=>{
    s.values[name]=typeof v==="function"?(v as (old:T)=>T)(s.values[name] as T):v;
    for(const f of [...s.listeners])f();
  },[s,name]);
  return [value,set];
}

export function WritingAssistant({id,path,settings,team,current,apply,close,standard,native}:Props){
  const {mode}=settings;
  const [name,hint,action]=modes[mode];
  const scope=team?.base??PERSONAL;
  const key=[scope,id,mode].join("\n");
  const [session]=useState(()=>{
    let s=sessions.get(key);
    if(!s)sessions.set(key,s={scope,doc:id,job:null,snapshot:"",rev:team?.rev,values:{},listeners:new Set()});
    return s;
  });
  const [input,edit]=useField(session,"input",settings.prompt), [files,choose]=useField<File[]>(session,"files",[]);
  const [turns,remember]=useField<Turn[]>(session,"turns",[]), [count,chapters]=useField(session,"count",6), [min,words]=useField(session,"min",300);
  const [busy,wait]=useField(session,"busy",false),[progress,report]=useField(session,"progress",""),[error,fail]=useField(session,"error","");
  const [result,preview]=useField<Bundle|undefined>(session,"result",undefined),[saved,mark]=useField(session,"saved",false);
  const [index,select]=useField(session,"index",0),[partial,stream]=useField(session,"partial","");
  const job={get current(){return session.job;},set current(v:Composition|null){session.job=v;}};
  const snapshot={get current(){return session.snapshot;},set current(v:string){session.snapshot=v;}};
  const active=useRef(true);
  useEffect(()=>{
    if(session.rev===team?.rev)return;
    session.rev=team?.rev;job.current?.cancel();job.current=null;
  },[team?.rev]);
  const log=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    active.current=true;
    return ()=>{
      active.current=false;
      // 什么都没开始的、已经写入文档的不用留着
      const v=session.values;
      if(v.saved&&!v.busy&&sessions.get(key)===session)sessions.delete(key);
      else if(!v.busy&&!v.result&&!(v.turns as Turn[]).length&&!v.input&&!(v.files as File[]).length&&sessions.get(key)===session)sessions.delete(key);
    };
  },[]);
  useEffect(()=>{
    if(log.current)log.current.scrollTop=result?0:log.current.scrollHeight;
  },[turns,result,index]);
  const leave=async (fn:()=>void)=>{
    if(!saved&&(busy||result||turns.length)&&!(await askConfirm(t("关闭后将丢弃未写入的内容，继续吗？"), { confirm: t("继续"), danger: true })))return;
    job.current?.cancel();
    if(sessions.get(key)===session)sessions.delete(key);
    fn();
  };
  async function run(chat=false){
    if(busy)return;
    wait(true);fail("");mark(false);preview(undefined);select(0);stream("");
    const task=job.current??=new Composition(report,team,mode==="minutes"?(s)=>stream(p=>p+s):undefined);
    task.resume();
    try {
      const doc=current();
      if(doc===undefined)throw Error(t("请等待文档加载完成"));
      snapshot.current=doc;
      const body=doc.slice(splitFrontmatterBlock(doc)?.end??0).trim();
      const context=settings.scope==="document"&&body?"\n当前文档（仅供参考）\n"+body.slice(0,16000):"";
      const q=input.trim()+(settings.format?"\n输出格式："+settings.format:"");
      if(chat){
        const answer=await task.chat(turns,q+context);
        remember([...turns,{user:input.trim(),answer}]);edit("");
      } else {
        const bundle=mode==="web"?await task.web(input.trim()):mode==="images"?await task.pictures(files):
          mode==="minutes"?await task.summarize(turns):await task.write(q+context,count,min);
        preview(bundle);
      }
    } catch(e){fail((e as Error).name==="AbortError"?t("已停止，可继续重试"):(e as Error).message);}
    finally{wait(false);report("");stream("");}
  }
  async function write(){
    if(!result||busy)return;
    wait(true);report(t("正在写入文档"));fail("");
    try{
      const before=snapshot.current;
      if(current()!==before)throw Error(t("文档已修改，请重新生成后再写入"));
      const text=await saveEditions(result,path,team);
      if(!active.current||current()!==before)throw Error(t("文档已修改，未覆盖正文"));
      await apply(before,before.trimEnd()+"\n\n"+text+"\n");
      mark(true);
    }catch(e){fail((e as Error).message);}
    finally{wait(false);report("");}
  }
  useEffect(()=>{
    if(!busy && (!result || saved)) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  },[busy, result, saved]);
  const disabled=busy||(mode==="images"?!files.length:mode==="minutes"?(!turns.length||!!input.trim()):!input.trim());
  const panel=<div className="writing-assistant">
    <div className="writing-log" ref={log}>
      <p className="hint">{t(hint)}</p>
      {team&&<small>{t("当前模型 · 当前文档")}</small>}
      {settings.skill&&<small>{t("推荐技能 · {skill}", { skill: settings.skill })}</small>}
      {turns.map((turn,i)=><div key={i}><strong>{turn.user}</strong><p>{turn.answer}</p></div>)}
      {partial&&progress!==t("核对更正、数字与未决事项")&&progress!==t("梳理讨论记录")&&<p>{partial}</p>}
      {result&&<>
        {result.docs.length>1&&<div className="writing-actions">{result.docs.map((d,i)=>
          <button key={i} className="btn sm" aria-pressed={index===i} onClick={()=>select(i)}>{d.name}</button>)}</div>}
        {result.docs[index].body.split(/(!\[[^\n]*?\]\(figures\/[\w-]+\.svg\))/g).map((part,i)=>{
          const file=/^!\[([^\n]*)\]\(figures\/([\w-]+\.svg)\)$/.exec(part);
          const figure=file&&result.figures.find(f=>f.name===file[2]);
          return figure?<img key={i} loading="lazy" alt={file![1]} src={"data:image/svg+xml;charset=utf-8,"+encodeURIComponent(figure.body)}/>:<Markdown key={i} text={part}/>;
        })}
      </>}
    </div>
    <div className="composer-wrap">
      {progress&&<p role="status">{progress}</p>}
      {error&&<p role="alert">{error}</p>}
      {saved&&<p role="status">{t("已写入当前文档")}</p>}
      {result&&!saved&&<button className="btn primary" disabled={busy} onClick={()=>void write()}>{t("追加到当前文档")}</button>}
      <div className="composer">
        {mode==="images"?<input aria-label={t("文章截图")} type="file" disabled={busy} multiple accept="image/*" onChange={e=>{
          choose(Array.from(e.target.files??[]).sort((a,b)=>a.name.localeCompare(b.name,undefined,{numeric:true})));preview(undefined);
        }}/>:<textarea rows={3} disabled={busy} aria-label={mode==="web"?t("文章网址"):t("写作内容")} value={input}
          placeholder={mode==="web"?"https://…":mode==="minutes"?t("输入话题或补充意见…"):t("主题、读者、写作要求…")}
          onChange={e=>edit(e.target.value)} onKeyDown={e=>{
            if(e.key==="Enter"&&!e.shiftKey&&!e.nativeEvent.isComposing&&mode==="minutes"&&input.trim()){
              e.preventDefault();void run(true);
            }
          }}/>}
        {mode==="long"&&<div className="writing-actions">
          <label>{t("章节数")} <input disabled={busy} type="number" min="2" max="24" value={count} onChange={e=>chapters(+e.target.value)}/></label>
          <label>{t("每节最少汉字")} <input disabled={busy} type="number" min="50" max="3000" value={min} onChange={e=>words(+e.target.value)}/></label>
        </div>}
        <div className="writing-actions">
          {busy?progress!==t("正在写入文档")&&<button className="btn sm" onClick={()=>job.current?.cancel()}><Square size={14}/>{t("停止")}</button>:<>
            {mode==="minutes"&&<button className="btn sm primary" disabled={!input.trim()} onClick={()=>void run(true)}>{t("发送")}</button>}
            <button className="btn sm" disabled={disabled} onClick={()=>void run()}>{t(action)}</button>
          </>}
        </div>
      </div>
      {standard&&<button className="btn sm ghost" onClick={()=>void leave(standard)}>{t("切换到文档问答")}</button>}
    </div>
  </div>;
  return native?panel:<AgentFrame title={<span className="agent-title">{t("助理 · {name}", { name: t(name) })}</span>} onClose={()=>void leave(close)}>{panel}</AgentFrame>;
}
