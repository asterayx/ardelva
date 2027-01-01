import { useEffect, useState } from "react";
import { BookOpen, Library } from "lucide-react";
import { Link } from "wouter";
import { api } from "../lib/api";
import { lang, t } from "../lib/i18n";
import { Modal, errorText } from "./common";
import type { ReadingPack } from "../../src/org/packScope";

type Collection = {org:string;space:string;packs:ReadingPack[]};
type Props = {org?:string; select?:(prefix:string)=>void; disabled?:boolean};

function Shelf({org,select,close}:Props & {close:()=>void}) {
  const [libraries,set]=useState<Collection[]>();
  const [error,fail]=useState("");
  const [ids,pick]=useState<string[]>([]);
  useEffect(()=>{
    const controller=new AbortController();
    api<{libraries:Collection[]}>("GET","/skills/knowledge",undefined,{signal:controller.signal,cache:"no-store"})
      .then(r=>set(r.libraries.filter(l=>!org||l.org===org)))
      .catch(e=>{if(!controller.signal.aborted)fail(errorText(e));});
    return ()=>controller.abort();
  },[org]);
  const packs=libraries?.flatMap(l=>l.packs)??[];
  function send(prefix:string){select?.(prefix);close();}
  return <Modal title={t("知识包")} onClose={close} closeButton actions={select && <>
    <button className="btn ghost sm" onClick={()=>send("")}>{t("清除范围")}</button>
    <button className="btn primary sm" disabled={!ids.length} onClick={()=>send(ids.map(id=>"@"+id).join(" "))}>
      {t("使用所选知识包")} · {ids.length}
    </button></>}>
    {select && <>
      <div className="team-line">
        <button className="btn sm" onClick={()=>send(lang==="zh"?"@个人库":"@personal")}>{t("个人知识库")}</button>
        <button className="btn sm" disabled={!packs.length} onClick={()=>send(lang==="zh"?"@公共库":"@public")}>{t("公共知识包")}</button>
        <button className="btn sm" disabled={!packs.length} onClick={()=>send(lang==="zh"?"@自动匹配":"@auto")}>{t("自动匹配")}</button>
      </div>
      <p className="hint">{t("仅本条消息生效。公共范围按组织策略检索，不自动查找个人笔记。自动匹配根据问题关键词选择已安装的包。")}</p>
    </>}
    {error?<p role="alert" className="error-text">{error}</p>:!libraries?<p role="status">{t("正在载入…")}</p>:
      !packs.length?<p className="hint">{t("暂无可访问的知识包，请确认组织成员资格和安装状态。")}</p>:
      libraries.map(l=><div className="pack-shelf" key={l.org}>{l.packs.map(p=>{
        const name=lang==="zh"?p.zh:p.name;
        return <section key={p.id}>
          <label>{select && <input type="checkbox" checked={ids.includes(name)} onChange={e=>pick(e.target.checked?[...ids,name]:ids.filter(x=>x!==name))}/>}
            <strong>{p.id} · {name}</strong>
          </label>
          {lang==="zh"&&<p className="hint">{p.example}</p>}
          <div className="team-line">{p.entries.map(item=>
            <Link key={item.id} className="link-btn" onClick={close}
              href={"/spaces?"+new URLSearchParams({org:l.org,space:l.space,item:item.id})}>
              <BookOpen size={14}/> {item.source} · {t("阅读")}
            </Link>)}</div>
        </section>;
      })}</div>)}
  </Modal>;
}

export function DailyPacks(props:Props){
  const [open,show]=useState(false);
  return <>
    <button type="button" disabled={props.disabled} className={props.select?"circle plain":"btn sm ghost"}
      title={t("知识包")} aria-label={t("知识包")} onClick={()=>show(true)}>
      <Library size={17}/>{!props.select&&t("知识包")}
    </button>
    {open&&<Shelf {...props} close={()=>show(false)}/>}
  </>;
}
