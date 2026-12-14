import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, X } from "lucide-react";
import { api } from "../lib/api";
import { readFolder, type Page } from "../lib/networkFolder";
import { t } from "../lib/i18n";
import type { Entry } from "../../src/org/spaceTypes";
import type { KnowledgeAnswer } from "../../src/org/knowledgeHistoryTypes";
import { NetworkNote } from "./NetworkNote";
import { errorText } from "./common";

export type KnowledgeSource = KnowledgeAnswer["sources"][number];

export function KnowledgeSourcePane({base,source,close,open}: {
  base: string; source: KnowledgeSource; close: () => void; open: (space: string,id: string) => void;
}) {
  const [content,setContent] = useState<{room:Page; item:Entry}>();
  const [error,setError] = useState("");
  const [attempt,retry] = useState(0);
  const pane = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const endpoint = base+"/"+source.space;
  useEffect(()=>{
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButton.current?.focus({preventScroll:true});
    return ()=>{if(trigger?.isConnected)trigger.focus({preventScroll:true});};
  },[]);
  useEffect(()=>{
    const controller = new AbortController();
    setContent(undefined);setError("");
    async function load() {
      // Both requests check current authorization. Never render text cached in the answer as a document.
      const [room,item] = await Promise.all([
        readFolder(endpoint,controller.signal),
        api<Entry>("GET",endpoint+"/detail/"+source.id,undefined,{signal:controller.signal}),
      ]);
      const version = item.rev===source.rev ? item : {...item,rev:source.rev,
        ...(await api<{text:string}>("GET",endpoint+"/version/"+source.id+"/"+source.rev,undefined,{signal:controller.signal}))};
      if(!controller.signal.aborted)setContent({room,item:version});
    }
    void load().catch(e=>{if(!controller.signal.aborted)setError(errorText(e));});
    return ()=>controller.abort();
  },[endpoint,source.id,source.rev,attempt]);
  return <aside ref={pane} className="knowledge-source-pane" aria-label={t("引用文件")} onKeyDown={event=>{
    if(event.key==="Escape"){event.preventDefault();event.stopPropagation();close();}
    // On narrow screens this pane covers the conversation; keep keyboard focus inside it.
    if(event.key==="Tab"&&pane.current && getComputedStyle(pane.current).position==="fixed"){
      const targets=Array.from(pane.current?.querySelectorAll<HTMLElement>('button:not([disabled]),a[href],textarea:not([disabled]),input:not([disabled]),[tabindex="0"]')??[])
        .filter(el=>el.getClientRects().length>0);
      const first=targets[0],last=targets.at(-1);
      if(event.shiftKey&&document.activeElement===first){event.preventDefault();last?.focus();}
      else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first?.focus();}
    }
  }}>
    <div className="knowledge-source-head">
      <div><strong>{source.title}</strong><small>{source.room} · v{source.rev}</small></div>
      <button className="icon-btn sm" title={t("打开完整页面")} aria-label={t("打开完整页面")} onClick={()=>open(source.space,source.id)}><ArrowUpRight size={16}/></button>
      <button ref={closeButton} className="icon-btn sm" title={t("关闭预览")} aria-label={t("关闭预览")} onClick={close}><X size={16}/></button>
    </div>
    <div className="knowledge-source-content">
      {error?<p className="error-text" role="alert">{error} <button className="btn sm" onClick={()=>retry(n=>n+1)}>{t("重试")}</button></p>
        :!content?<p role="status">{t("正在加载…")}</p>
        :<NetworkNote preview s={content.room} base={endpoint} item={content.item} go={id=>open(source.space,id)}/>}
    </div>
  </aside>;
}
