import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { AnswerPreview } from "../lib/answerBlocks";
import { t } from "../lib/i18n";
import { Markdown, MarkdownHost } from "../markdown/Markdown";

// Keep the provider identity stable across deltas so memoized Markdown
// paragraphs, including tables and code blocks, don't get parsed again.
const provisional = {
  image:(alt:string)=><span>{alt}</span>,
  chart:(source:string)=><pre>{source}</pre>,
  openNote:()=>{},
};

export function AnswerReader({preview,children}:{preview?:AnswerPreview;children:ReactNode}){
  const box=useRef<HTMLDivElement>(null);
  const follow=useRef(!!preview);
  const [position,setPosition]=useState<"fit"|"reading"|"end">("fit");
  function measure(el:HTMLDivElement) {
    const max=el.scrollHeight-el.clientHeight;
    follow.current=max-el.scrollTop<24;
    setPosition(max<=2?"fit":follow.current?"end":"reading");
  }
  useLayoutEffect(()=>{
    const el=box.current!;
    const sync=()=>{
      if(follow.current)el.scrollTop=el.scrollHeight;
      measure(el);
    };
    sync();
    const observer=new ResizeObserver(sync);
    observer.observe(el.firstElementChild!);
    return ()=>observer.disconnect();
  },[preview]);
  function jump(end:boolean){
    const el=box.current!;
    el.scrollTop=end?el.scrollHeight:0;
    measure(el);
  }
  return <div className="ent-answer">
    <div className="ent-answer-bar">
      <span role="status">{preview?t("正在回答…"):t("回答")}</span>
      {position!=="fit" && (position==="reading"?
        <button className="btn sm ghost" onClick={()=>jump(true)}><ArrowDown size={14}/>{preview?t("跟随回答"):t("到末尾")}</button>:
        <button className="btn sm ghost" onClick={()=>jump(false)}><ArrowUp size={14}/>{t("回到开头")}</button>)}
    </div>
    <div className={"ent-reader"+(preview?" ent-stream":"")} tabIndex={0} aria-busy={!!preview}
      aria-label={t("回答")} role="region" ref={box} onScroll={e=>measure(e.currentTarget)}>
      {preview?<div className="ent-preview">
        <MarkdownHost.Provider value={provisional}>
          {preview.blocks.map((block,i)=><Markdown key={i} text={block}/>)}
          <div className="ent-answer-tail">{preview.tail}</div>
        </MarkdownHost.Provider>
      </div>:children}
    </div>
  </div>;
}
