import {useState,type CSSProperties} from "react";
import {Palette,Check} from "lucide-react";
import {hex,paintLimit,resolvePaint,type Paint,type PaintMap} from "../../src/tables/paint";
import {t} from "../lib/i18n";
import {Modal,toast} from "./common";

export function paintStyle(map:PaintMap|undefined,row:string,col:string):CSSProperties|undefined {
  const p=resolvePaint(map,row,col);
  if (!p) return;
  const fill=hex(p.fill)?p.fill:undefined;
  let color=hex(p.ink)?p.ink:undefined;
  if (fill && !color) {
    const [r,g,b]=[1,3,5].map(n=>parseInt(fill.slice(n,n+2),16)/255)
      .map(x=>x<=0.04045?x/12.92:((x+0.055)/1.055)**2.4);
    color=0.2126*r+0.7152*g+0.0722*b>0.179?"#000000":"#ffffff";
  }
  return {backgroundColor:fill,color,textAlign:p.align};
}
const palette={
  fill:["#ffffff","#e2e8f0","#fecaca","#fed7aa","#fef08a","#bbf7d0","#99f6e4","#bfdbfe","#ddd6fe","#fbcfe8"],
  ink:["#111827","#475569","#b91c1c","#c2410c","#854d0e","#166534","#0f766e","#1d4ed8","#6d28d9","#be185d"]
};
export type PaintTarget={row?:string;col?:string;rows?:string[];label:string};
type Scope="s"|"r"|"c";
export function useTablePaint(map:PaintMap|undefined,save:(next:PaintMap)=>void,selected?:Set<string>,onActivate?:()=>void) {
  const [active,toggle]=useState(false);
  const [target,set]=useState<PaintTarget>();
  const open=(x:PaintTarget)=>{toggle(false);set(x);};
  const close=()=>set(undefined);
  const trigger=()=>{
    if(selected?.size)open({rows:[...selected],label:t("已选 {n} 行",{n:selected.size})});
    else {
      const next=!active;
      if(next)onActivate?.();
      toggle(next);
    }
  };
  return {active,setActive:toggle,trigger,open,control:<button type="button" className="icon-btn dt-paint" aria-pressed={active}
    title={t("颜色与对齐")} aria-label={t("颜色与对齐")} onClick={trigger}><Palette size={16}/></button>,
    dialog:<>{active && <button className="paint-hint" onClick={()=>toggle(false)}>{t("点选单元格或列标题设置颜色和对齐，点此取消")}</button>}
      {target && <PaintDialog {...{target,map,save,close}}/>}</>};
}
function PaintDialog({target,map,save,close}:{target:PaintTarget;map?:PaintMap;save:(next:PaintMap)=>void;close:()=>void}){
  const {row,col,rows,label}=target;
  const [scope,setScope]=useState<Scope>(row&&col?"s":col?"c":"r");
  const keys=scope==="s"?["s/"+row+"/"+col]:scope==="c"?["c/"+col]:(rows??[row]).map(id=>"r/"+id);
  const [patch,update]=useState<Paint>({});
  const value={...map?.[keys[0]],...patch};
  const preview={...map,[keys[0]]:value};
  function apply(){
    const next={...map};
    for(const k of keys) {
      const p={...next[k],...patch};
      if (!p.fill) delete p.fill;
      if (!p.ink) delete p.ink;
      if (!p.align) delete p.align;
      if (p.fill||p.ink||p.align) next[k]=p; else delete next[k];
    }
    if(Object.keys(next).length>paintLimit){toast(t("颜色设置过多，请先清除部分颜色"));return;}
    save(next);close();
  }
  return <Modal title={t("颜色与对齐")} onClose={close} actions={<>
    <button className="btn ghost" onClick={close}>{t("取消")}</button>
    <button className="btn primary" onClick={apply}>{t("保存")}</button></>}>
    {row && col && <div className="dt-types">{(["s","r","c"] as const).map(k=>
      <button key={k} aria-pressed={scope===k} className={"dt-type "+(scope===k?"on":"")} onClick={()=>{setScope(k);update({});}}>
        {k==="s"?t("单元格"):k==="r"?t("整行"):t("整列")}</button>)}</div>}
    <div className="paint-example" style={paintStyle(preview,scope==="c"?"":row??rows?.[0]??"",scope==="r"?"":col??"")}>{label}</div>
    <div className="field"><span>{t("水平对齐")}</span>
      <div className="segmented">
        {([[undefined,t("默认")],["left",t("左对齐")],["center",t("居中")],["right",t("右对齐")]] as const).map(([align,name])=>
          <button type="button" key={name} className={value.align===align?"on":""} aria-pressed={value.align===align}
            onClick={()=>update({...patch,align})}>{name}</button>)}
      </div>
    </div>
    {(["fill","ink"] as const).map(k=>{
      const title=k==="fill"?t("背景色"):t("文字颜色");
      const choose=(v:string)=>update({...patch,[k]:v});
      return <div className="field" key={k}><div className="paint-head">{title}
        <button className="btn sm ghost" onClick={()=>choose("")}>{t("默认")}</button></div>
        <div className="paint-list">{palette[k].map(v=><button key={v} type="button" aria-label={title+" "+v}
          style={paintStyle({"s/a/b":{fill:v}},"a","b")} aria-pressed={value[k]===v} onClick={()=>choose(v)}>
          {value[k]===v && <Check size={16}/>}</button>)}
          <input type="color" aria-label={title} value={value[k]||palette[k][0]} onChange={e=>choose(e.target.value)}/>
        </div></div>;
    })}
    <p className="hint">{t("单元格设置优先，其次是行、列。恢复默认后沿用下层设置。")}</p>
  </Modal>;
}
