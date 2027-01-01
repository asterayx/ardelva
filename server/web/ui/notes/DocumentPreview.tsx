import { ReadingNotes, useReading } from "./ReadingNotes";
import { createPortal } from "react-dom";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, Maximize2, Minimize2, Minus, Plus, Search, Sparkles, FolderInput } from "lucide-react";
import { isInboxDir } from "../../../src/notes/documentBrief";
import { autoArchive, archive, briefKey, currentInbox, loadBrief, recent, useBriefs } from "../../lib/documentImports";
import { openReader, type Reader } from "../../lib/documentReader";
import { watchRemoteProgress, type RemoteProgress } from "../../lib/remoteProgress";
import { t } from "../../lib/i18n";
import { baseName, parentDir, type NoteMeta } from "../../lib/notes";
import { errorText, formatSize, formatTime, toast, useEscape } from "../common";
import "./documentPreview.css";

function Pages({note,page,go,expanded,expand,source}:{source:React.RefObject<Reader|undefined>;note:NoteMeta;page:number;go:(page:number)=>void;expanded:boolean;expand:(v:boolean)=>void}) {
  const [reader,setReader]=useState<Reader>();
  const [failed,setFailed]=useState(false);
  const [zoom,setZoom]=useState(1);
  const [search,setSearch]=useState(false);
  const [query,setQuery]=useState("");
  const [scanned,setScanned]=useState(0);
  const [hits,setHits]=useState<number[]>();
  const [attempt,retry]=useState(0);
  // 网页上只在服务器上的大附件：打开时要先下载，显示进度
  const [download,setDownload]=useState<RemoteProgress>();
  useEffect(()=>reader ? undefined : watchRemoteProgress(note.id,p=>setDownload(p.done?undefined:p)),[note.id,reader]);
  const stage=useRef<HTMLDivElement>(null);
  const start=useRef(0);
  useEffect(()=>{
    let stopped=false, live:Reader|undefined;
    setFailed(false);
    const opening=new AbortController();
    openReader(note,opening).then(doc=>{
      if(stopped) doc.close();
      else { live=doc; source.current=doc; setReader(doc); }
    }).catch(()=>{if(!stopped)setFailed(true);});
    return ()=>{stopped=true;opening.abort();source.current=undefined;live?.close();};
  },[note.id,note.hash,attempt]);
  useEffect(()=>{
    const host=stage.current;
    if(!host || !reader) return;
    if(page>reader.count){go(1);return;}
    let stopped=false;
    const canvas=document.createElement("canvas");
    canvas.setAttribute("aria-label",t("第 {n} 页",{n:page}));
    const slide=document.createElement("div");
    slide.className="doc-slide";
    const pptx=/\.pptx$/i.test(note.path);
    if(pptx) host.replaceChildren(slide);
    else host.replaceChildren();
    setFailed(false);
    const render=new AbortController();
    reader.draw(page-1,canvas,slide,render.signal).then(()=>{
      if(!stopped) { if(!pptx) host.replaceChildren(canvas);host.scrollTo(0,0); }
    }).catch(()=>{if(!stopped)setFailed(true);});
    return ()=>{stopped=true; render.abort(); canvas.width=canvas.height=0; };
  },[reader,page,expanded]);
  useEffect(()=>{
    setHits(undefined);setScanned(0);
    if(!reader || !query.trim() || !search) return;
    let cancelled=false;
    const timer=setTimeout(async()=>{
      const matches:number[]=[];
      for(let i=0;i<reader.count && !cancelled;i++) {
        const text=await reader.text(i).catch(()=>"");
        if(!cancelled && i%5===0)setScanned(i+1);
        if(text.replace(/\s/g,"").toLowerCase().includes(query.replace(/\s/g,"").toLowerCase())) matches.push(i+1);
      }
      if(!cancelled)setHits(matches);
    },320);
    return ()=>{cancelled=true;clearTimeout(timer);};
  },[reader,query,search]);
  useEscape(() => expand(false), expanded);
  useEffect(()=>{
    if(!expanded)return;
    const key=(e:KeyboardEvent)=>{
      if(e.target instanceof HTMLInputElement)return;
      if(e.key==="ArrowLeft" && page>1) go(page-1);
      if(e.key==="ArrowRight" && reader && page<reader.count) go(page+1);
    };
    window.addEventListener("keydown",key);
    return ()=>window.removeEventListener("keydown",key);
  },[expanded,page,reader]);
  const button=(label:string,icon:ReactNode,action:()=>void,disabled=false)=>
    <button type="button" disabled={disabled} title={label} aria-label={label} onClick={action}>{icon}</button>;
  const view=<section className={"doc-reader"+(expanded?" expanded":"")}>
    <div ref={stage} className={"doc-stage"+(zoom>1?" zoomed":"")} style={{"--zoom":zoom} as React.CSSProperties}
      onTouchStart={e=>{start.current=e.touches[0].clientX;}}
      onTouchEnd={e=>{
        const dx=e.changedTouches[0].clientX-start.current;
        if(zoom===1 && reader && Math.abs(dx)>65)go(Math.max(1,Math.min(reader.count,page+(dx>0?-1:1))));
      }} />
    {failed ? <div role="alert">{t("无法预览，请下载原件查看")} <button onClick={()=>{setReader(undefined);retry(attempt+1);}}>{t("重试")}</button></div>
      : !reader && <small className="doc-opening" role="status">{download
        ? download.total ? t("正在从服务器下载 {loaded} / {total}",{loaded:formatSize(download.loaded),total:formatSize(download.total)})
          : t("正在从服务器下载 {loaded}",{loaded:formatSize(download.loaded)})
        : t("正在打开文档…")}</small>}
    <div className="doc-bar">
      {button(t("上一页"),<ChevronLeft/>,()=>go(page-1),page<=1)}
      <span aria-live="polite">{`${page} / ${reader?.count ?? "…"}`}</span>
      {button(t("下一页"),<ChevronRight/>,()=>go(page+1),!reader||page>=reader.count)}
      {button(t("缩小"),<Minus/>,()=>setZoom(zoom-.5),zoom<=1)}
      {button(t("放大"),<Plus/>,()=>setZoom(zoom+.5),zoom>=3)}
      {button(t("搜索"),<Search/>,()=>setSearch(!search))}
      {button(expanded?t("退出全屏"):t("全屏"),expanded?<Minimize2/>:<Maximize2/>,()=>expand(!expanded))}
    </div>
    {search && <div className="doc-search"><input autoFocus value={query} placeholder={t("搜索文档")} onChange={e=>setQuery(e.target.value)} />
      {hits?.map(n=><button key={n} onClick={()=>go(n)}>{t("第 {n} 页",{n})}</button>)}
      {query.trim() && (!hits?scanned+" / "+(reader?.count??"…"):!hits.length?t("未找到匹配内容"):null)}</div>}
  </section>;
  return expanded ? createPortal(view,document.body) : view;
}

/// onMove 没给时（App 里）所在文件夹只显示不能点
export function DocumentPreview({note,onMove,ask,children}:{note:NoteMeta;onMove?:()=>void;ask:()=>void;children:ReactNode}) {
  const reading=useReading(note);
  const {page,go}=reading;
  const source=useRef<Reader|undefined>(undefined);
  const [expanded,expand]=useState(false);
  const state=useBriefs(s=>s[briefKey(note)]);
  const data=state?.data;
  const dir=parentDir(note.path);
  const undo=recent().some(h=>h.id===note.id && h.movedRev===note.rev);
  useEffect(()=>{if(autoArchive()) void loadBrief(note).catch(()=>{});},[note.id,note.hash]);
  const move=(folder:string)=>void archive(note,folder).catch(e=>toast(errorText(e)));
  return <div className="notes-scroll doc-container"><article className="doc-layout">
    <Pages source={source} note={note} page={page} go={go} expanded={expanded} expand={expand}/>
    <section className="doc-detail">
      {onMove ? <button className="doc-path" onClick={onMove}><FolderInput size={16}/>{dir||t("根目录")}</button>
        : <div className="doc-path"><FolderInput size={16}/>{dir||t("根目录")}</div>}
      <h2>{baseName(note.path)}</h2>
      <div className="doc-meta">{formatSize(note.size)} · {formatTime(note.mtime)}</div>
      {undo && <button className="btn ghost" onClick={()=>move(currentInbox())}>{t("撤销归档")}</button>}
      {isInboxDir(dir) && data?.folder && <button className="btn ghost" onClick={()=>move(data.folder!)}>{t("归档至「{dir}」",{dir:data.folder})}</button>}
      <section className="doc-summary">
        <strong><Sparkles size={17}/>{data?.ai?t("AI 摘要"):data?t("原文摘录"):t("文档摘要")}</strong>
        {state?.busy && <p role="status">{t("正在分析文档…")}</p>}
        {state?.error && <p role="alert">{state.error}</p>}
        {data?.ocr && <p className="doc-meta">{t("OCR 已识别 {n} 页，未识别 {m} 页",{n:data.ocr.recognized,m:data.ocr.pending})}</p>}
        {data?.summary && <p>{data.summary}</p>}
        {data && !data.ai && data.points.length>0 && <small>{t("未生成 AI 摘要，以下为原文片段。")}</small>}
        {data && !data.ai && !data.points.length && <p>{t("未提取到文字，请查看原文")}</p>}
        {data?.partial && data.points.length>0 && <small>{t("仅依据部分可读内容生成")}</small>}
        {data?.points.map((p,i)=><button className="doc-point" key={i} onClick={()=>{go(p.page);if(matchMedia("(max-width: 820px)").matches)expand(true);}}>
          <span>{p.text}</span><b>{t("第 {n} 页",{n:p.page})}</b></button>)}
        {!state?.busy && <button className="doc-path" onClick={()=>void loadBrief(note,!!data).catch(()=>{})}>{data?.ocr?.pending?t("补识别并更新摘要"):data?t("重新生成"):t("生成摘要")}</button>}
      </section>
      <div className="file-actions">
        <button className="btn" onClick={()=>expand(true)}>{t("查看原文")}</button>
        <button className="btn primary" onClick={ask}><Sparkles size={16}/>{t("问这份文件")}</button>
      </div>
      <ReadingNotes reading={reading} text={async n=>await source.current?.text(n-1)??""}/>
      {children}
    </section>
  </article></div>;
}
