import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation } from "wouter";
import { BookOpen, FilePenLine, Images, Globe, MessagesSquare, ArrowRight, Square, Check, LoaderCircle } from "lucide-react";
import { TopBar } from "./common";
import { api } from "../lib/api";
import { Orgs } from "../lib/orgs";
import { Composition, archive, cleanTitle } from "../lib/composeRun";
import type { Bundle, Turn } from "../lib/compose";
import "./compose.css";

const modes=[
  {name:"网页翻译",icon:Globe,hint:"粘贴英文文章网址，提取正文、分段翻译并保留来源。",action:"读取并翻译"},
  {name:"图文对照",icon:Images,hint:"按顺序识别英文截图，生成中英对照、英文版和中文版。图表将重绘为 SVG。",action:"识别并翻译"},
  {name:"讨论纪要",icon:MessagesSquare,hint:"与助理讨论，再从完整记录中梳理决定、建议和待确认事项。",action:"生成并复核纪要"},
  {name:"分章长文",icon:FilePenLine,hint:"描述写作目标，助理将规划提纲、分节撰写并检查每节字数。",action:"开始写作"},
];

export function ComposePage({menu}:{menu:ReactNode}){
  const [,go]=useLocation();
  const [mode,setMode]=useState(0), [input,setInput]=useState(""), [title,setTitle]=useState("");
  const [files,setFiles]=useState<File[]>([]), [turns,setTurns]=useState<Turn[]>([]);
  const [count,setCount]=useState(6), [min,setMin]=useState(300);
  const [busy,setBusy]=useState(""),[progress,setProgress]=useState(""),[error,setError]=useState("");
  const [result,setResult]=useState<Bundle>(), [index,setIndex]=useState(0);
  const [saved,setSaved]=useState<{name:string;id:string}[]>([]);
  const [rooms,setRooms]=useState<{path:string;name:string}[]>([]),[room,setRoom]=useState("");
  const job=useRef(new Composition(setProgress));
  const panel=useRef<HTMLDivElement>(null);
  useEffect(()=>()=>job.current.cancel(),[]);
  useEffect(()=>{if(turns.length) panel.current?.scrollTo(0,panel.current.scrollHeight);},[turns]);
  const current=modes[mode], doc=result?.docs[index];
  const name=cleanTitle(title)||current.name;
  function clear(next:number){
    if((turns.length||result&&!saved.length)&&!confirm("切换后会清除本次讨论与未保存的草稿，继续吗？"))return;
    job.current.cancel();job.current=new Composition(setProgress);
    setMode(next);setInput("");setTitle("");setFiles([]);setTurns([]);setError("");setProgress("");
    setResult(undefined);setSaved([]);setIndex(0);setRoom("");setRooms([]);
  }
  async function run(action:string){
    if(busy)return;
    setBusy(action);setProgress("");setError("");
    const task=job.current;
    task.resume();
    try {
      if(action==="save"&&result){
        if(room){
          setProgress("正在写入企业知识库");
          const created=await api<{id:string}>("POST",room+"/create",{kind:"note",title:name,text:result.docs[0].body});
          const read=await api<{text:string}>("GET",room+"/version/"+created.id+"/1");
          if(read.text!==result.docs[0].body)throw Error("已提交，请到企业知识库核验正文");
          setSaved([{name,id:created.id}]);
        }else{
          const folder="知识创作/"+name+"-"+crypto.randomUUID().slice(0,8);
          setSaved(await archive(result,name,folder,setProgress));
        }
        return;
      }
      if(action==="rooms"){
        const {orgs}=await Orgs.mine();
        const lists=await Promise.all(orgs.map(async o=>{
          const path="/o/"+encodeURIComponent(o.id)+"/spaces";
          const {spaces}=await api<{spaces:{name:string;id:string;role:string}[]}>("GET",path);
          return spaces.filter(s=>["owner","admin","editor"].includes(s.role)).map(s=>({path:path+"/"+s.id,name:o.name+" / "+s.name}));
        }));
        setRooms(lists.flat());
        if(!lists.flat().length)throw Error("没有可用的企业空间");
        return;
      }
      const q=input.trim();
      if(action==="chat"){
        const answer=await task.chat(turns,q);
        setTurns([...turns,{user:q,answer}]);setInput("");setResult(undefined);setSaved([]);
      } else {
        const bundle=mode===0?await task.web(q):mode===1?await task.pictures(files):mode===2?await task.summarize(turns):await task.write(q,count,min);
        setResult(bundle);setSaved([]);setIndex(0);
      }
    } catch(e){setError((e as Error).name==="AbortError"?"已停止，可从本次完成的步骤继续":(e as Error).message);}
    finally {setBusy("");setProgress("");}
  }
  const disabled=!!busy||(mode===1?!files.length:mode===2?!turns.length||!!input.trim():!input.trim());
  return <>
    <TopBar menu={menu} title="" capsule="知识创作"/>
    <div className="page"><div className="page-inner compose">
      <h1 className="page-title">知识创作</h1>
      <div className="compose-tabs">{modes.map(({icon:Icon,name},i)=><button key={name} disabled={!!busy} aria-pressed={mode===i}
        onClick={()=>{if(mode!==i)clear(i);}}><Icon size={17}/>{name}</button>)}</div>
      <p className="page-sub">{current.hint}</p>
      <fieldset disabled={!!busy}>
        <label>文档标题（可选）<input className="compose-title" value={title} onChange={e=>setTitle(e.target.value)} placeholder="留空自动生成" aria-label="文档标题"/></label>
        {mode===0?<label>文章网址<input type="url" aria-label="文章网址" value={input} onChange={e=>setInput(e.target.value)} placeholder="https://…"/></label>:
          mode===1?<><label>文章截图<input type="file" aria-label="文章截图" multiple accept="image/*" onChange={e=>setFiles(Array.from(e.target.files??[]).sort((a,b)=>a.name.localeCompare(b.name,undefined,{numeric:true})))}/></label>
            {!!files.length&&<details><summary>已选 {files.length} 张 · 按文件名排序</summary>
              {files.map((f,i)=><div key={i}>{i+1}. {f.name}</div>)}</details>}</>:
          <>{mode===2&&turns.length>0&&<div className="compose-chat" ref={panel}>{turns.map((t,i)=><div key={i}><strong>{t.user}</strong><p>{t.answer}</p></div>)}</div>}
            <textarea rows={mode===2?3:5} aria-label="写作内容" placeholder={mode===2?"输入话题或补充意见…":"主题、读者、写作要求…"} value={input} onChange={e=>setInput(e.target.value)}/>
            {mode===3&&<div className="compose-row"><label>章节数 <input type="number" min="2" max="24" value={count} onChange={e=>setCount(+e.target.value)}/></label>
              <label>每节最少汉字 <input type="number" min="50" max="3000" value={min} onChange={e=>setMin(+e.target.value)}/></label></div>}</>}
      </fieldset>
      <div className="compose-row">
        {!busy?<>{mode===2&&<button className="btn" disabled={!input.trim()} onClick={()=>run("chat")}>发送 <ArrowRight size={15}/></button>}
          <button className="btn primary" disabled={disabled} onClick={()=>run("generate")}>{current.action}</button>
          {(result||turns.length>0)&&<button className="btn" onClick={()=>clear(mode)}>重新开始</button>}</>:
          <><span role="status"><LoaderCircle size={15}/>{progress||"处理中…"}</span>
            {busy!=="save"&&busy!=="rooms"&&<button className="btn" onClick={()=>job.current.cancel()}><Square size={14}/>停止</button>}</>}
      </div>
      {error&&<p role="alert">{error}</p>}
      {doc&&result&&<section>
        <div className="compose-row">{result.docs.map((d,i)=><button key={i} aria-pressed={index===i} className="btn" onClick={()=>setIndex(i)}>{d.name}</button>)}
          <small>{doc.body.length} 字符{result.figures.length?" · "+result.figures.length+" 张 SVG":""}</small></div>
        <textarea rows={12} aria-label="正文预览" readOnly={!!busy||!!saved.length||!!result.figures.length} value={doc.body}
          onChange={e=>setResult({...result,docs:result.docs.map((d,i)=>i===index?{...d,body:e.target.value}:d)})}/>
        {result.figures.length>0&&<div className="compose-gallery">{result.figures.filter(f=>f.name.startsWith(["parallel","en","zh"][index]+"-")).map(f=>
          <img key={f.name} alt={f.name} src={"data:image/svg+xml;charset=utf-8,"+encodeURIComponent(f.body)}/>)}</div>}
        {saved.length?<div className="compose-row" role="status"><Check size={16}/>已保存并核验
          {saved.map(s=><button key={s.id} className="btn" onClick={()=>go(room?"/spaces?org="+room.split("/")[2]+"&space="+room.split("/")[4]+"&item="+s.id:"/notes/"+encodeURIComponent(s.id))}><BookOpen size={15}/>{s.name}</button>)}</div>:
          <div className="compose-row">
            <button className="btn primary" disabled={!!busy||!doc.body.trim()} onClick={()=>run("save")}>{room?"保存到企业空间":"保存到个人知识库"}</button>
            {result.docs.length===1&&(rooms.length?<select className="select" aria-label="保存位置" disabled={!!busy} value={room} onChange={e=>setRoom(e.target.value)}>
              <option value="">个人知识库</option>{rooms.map(r=><option key={r.path} value={r.path}>{r.name}</option>)}</select>:
              <button className="btn" disabled={!!busy} onClick={()=>run("rooms")}>选择企业空间</button>)}
          </div>}
      </section>}
    </div></div>
  </>;
}
