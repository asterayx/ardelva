import {useState,type PointerEvent as ReactPointer} from "react";
import {ArrowUp,ArrowDown,ArrowLeft,ArrowRight,Copy,Move,Maximize2,Pin,PinOff,Plus,Trash2} from "lucide-react";
import {isReadOnlyColumn,Tables,type TableMeta,type Column,type RowOut} from "../lib/tables";
import {Modal,errorText,toast,useContextMenu,type MenuItem} from "./common";
import {t} from "../lib/i18n";

type Axis="row"|"column";
type Destination={title:string;max:number;run:(n:number)=>void};
export type Drop=(axis:Axis,from:number,to:number,after:boolean)=>void;
export function useArrange({id,table,columns,rows,total,selected,ordered,open,remove,inserted,refresh,setMeta,pinnedRows,onTogglePinRow,onUndo}:{
  id:string;table:TableMeta|null;columns:Column[];rows:RowOut[];total:number;selected:Set<string>;ordered:boolean;
  open:(id:string)=>void;remove:(ids:Set<string>)=>void;inserted:(id:string)=>void;refresh:()=>void;setMeta:(m:TableMeta)=>void;
  pinnedRows?:ReadonlySet<string>;onTogglePinRow?:(rowId:string)=>void;onUndo?:(logIds?:number[])=>void;
}){
  const menu=useContextMenu();
  const [target,setTarget]=useState<Destination>();
  const [position,setPosition]=useState(1);
  const ask=(max:number,run:(n:number)=>void)=>{
    setPosition(1);
    setTarget({title:t("移动到指定位置"),max,run});
  };
  const rowIds=(i:number)=>selected.has(rows[i].id)?rows.filter(r=>selected.has(r.id)).map(r=>r.id):[rows[i].id];
  const run=async(fn:()=>Promise<void>)=>{
    try{await fn();refresh()}catch(e){toast(errorText(e),undefined,{error:true})}
  };
  const moveRows=(ids:string[],before:string|null,after?:string,n?:number)=>{
    if(!ordered){toast(t("请先清除排序、筛选和搜索"));return}
    if(ids.includes(before??after??""))return;
    void run(async()=>{await Tables.moveRows(id,ids,before,after,n)});
  };
  const insert=(anchor:string,below:boolean,count:number)=>void run(async()=>{
    const result=await Tables.insert(id,Array.from({length:count},()=>({})),below?anchor:null,below?undefined:anchor);
    onUndo?.(result.logIds);
    inserted(result.rows[0].id);
  });
  const duplicateRow=(row:RowOut)=>{
    if(!table)return;
    const copied:Record<string,unknown>={};
    for(const c of table.columns){
      if(isReadOnlyColumn(c))continue;
      const v=row.values[c.id];
      if(v!==undefined&&v!==null)copied[c.id]=Array.isArray(v)?[...v]:v;
    }
    void run(async()=>{
      const result=await Tables.insert(id,[copied],row.id);
      onUndo?.(result.logIds);
      if(result.rows[0])inserted(result.rows[0].id);
    });
  };
  const rowMenu=(el:HTMLElement,i:number)=>{
    const row=rows[i],ids=rowIds(i);
    const first=rows.findIndex(r=>r.id===ids[0]),last=rows.findIndex(r=>r.id===ids.at(-1));
    const size=ids.length;
    const isPinned=!!pinnedRows?.has(row.id);
    menu.open(el,[
      {label:t("展开这一行"),icon:Maximize2,run:()=>open(row.id)},
      {label:t("复制行"),icon:Copy,run:()=>duplicateRow(row)},
      ...(onTogglePinRow?[{label:isPinned?t("取消锁定这一行"):t("锁定这一行"),icon:isPinned?PinOff:Pin,run:()=>onTogglePinRow(row.id)}]:[]),
      ...(!ordered?[{heading:t("请先清除排序、筛选和搜索")}]:[]),
      {label:size===1?t("在上方插入行"):t("在上方插入 {n} 行",{n:size}),disabled:!ordered||size>1000,icon:Plus,run:()=>insert(ids[0],false,size)},
      {label:size===1?t("在下方插入行"):t("在下方插入 {n} 行",{n:size}),disabled:!ordered||size>1000,icon:Plus,run:()=>insert(ids[size-1],true,size)},
      {label:t("上移一行"),icon:ArrowUp,disabled:!ordered||first===0,run:()=>moveRows(ids,rows[first-1].id)},
      {label:t("下移一行"),icon:ArrowDown,disabled:!ordered||last>=total-1,run:()=>moveRows(ids,null,undefined,last-size+3)},
      {label:t("移动到指定位置"),icon:Move,disabled:!ordered,run:()=>ask(total-size+1,n=>moveRows(ids,null,undefined,n))},
      "-",{label:t("删除 {n} 行",{n:size}),icon:Trash2,danger:true,run:()=>remove(new Set(ids))}
    ]);
  };
  const moveCols=(ids:string[],at:number)=>{
    if(!table)return;
    const rest=table.columns.map(c=>c.id).filter(c=>!ids.includes(c));
    rest.splice(at,0,...ids);
    void run(async()=>setMeta(await Tables.reorderColumns(id,rest)));
  };
  const moveTo=(ids:string[])=>ask((table?.columns.length??0)-ids.length+1,n=>moveCols(ids,n-1));
  const drop:Drop=(axis,from,to,after)=>{
    if(axis==="row"){
      if(rows[from]&&rows[to])moveRows(rowIds(from),after?null:rows[to].id,after?rows[to].id:undefined);
    }else if(columns[from]&&columns[to]&&from!==to&&table){
      const rest=table.columns.filter(c=>c.id!==columns[from].id);
      moveCols([columns[from].id],rest.findIndex(c=>c.id===columns[to].id)+Number(after));
    }
  };
  const columnItems=(c:Column):MenuItem[]=>{
    const i=columns.indexOf(c);
    return [
      {label:t("左移一列"),icon:ArrowLeft,disabled:i<=0,run:()=>drop("column",i,i-1,false)},
      {label:t("右移一列"),icon:ArrowRight,disabled:i>=columns.length-1,run:()=>drop("column",i,i+1,true)},
      {label:t("移动到指定位置"),icon:Move,run:()=>moveTo([c.id])},
    ];
  };
  const valid=target&&Number.isInteger(position)&&position>=1&&position<=target.max;
  const submit=()=>{if(valid&&target){setTarget(undefined);target.run(position)}};
  return {rowMenu,columnItems,drop,moveTo,node:<>{menu.node}{target&&<Modal closeButton title={target.title} onClose={()=>setTarget(undefined)}
    actions={<button className="btn primary" disabled={!valid} onClick={submit}>{t("确定")}</button>}>
    <label className="field"><span>{t("目标位置（1 至 {n}）",{n:target.max})}</span>
      <input autoFocus type="number" min={1} max={target.max} className="input" value={position||""} onFocus={e=>e.target.select()}
        onChange={e=>setPosition(Number(e.target.value))} onKeyDown={e=>{if(e.key==="Enter")submit()}}/>
    </label></Modal>}</>};
}

// Capture on the scroll container so virtual row recycling cannot abort a drag.
export function beginMove(e:ReactPointer<HTMLDivElement>,drop:Drop){
  if(e.button!==0||!e.isPrimary)return;
  const handle=(e.target as Element).closest<HTMLElement>(".dt-th,.dt-num");
  if(!handle)return;
  const box=e.currentTarget,axis=handle.classList.contains("dt-num")?"row":"column";
  const tr=handle.closest("tr")!;
  const readColIdx=(el:HTMLElement|null)=>{
    const raw=el?.dataset.colIdx;
    return raw!==undefined&&raw!==""?Number(raw):-1;
  };
  const from=axis==="row"
    ?Number(handle.parentElement!.dataset.gridRow)
    :readColIdx(handle.closest<HTMLElement>("th[data-col-idx]"));
  if(!Number.isFinite(from)||from<0)return;
  const touch=e.pointerType!=="mouse";
  let active=false,marker:HTMLElement|undefined,to=-1,after=false;
  const start=()=>{
    active=true;
    box.setPointerCapture(e.pointerId);
    box.dataset.moving=axis;
  };
  const timer=touch?setTimeout(start,370):undefined;
  const clear=()=>{
    clearTimeout(timer);
    marker?.removeAttribute("data-drop");
    delete box.dataset.moving;
    box.removeEventListener("pointermove",move);
    window.removeEventListener("pointerup",end,true);
    window.removeEventListener("pointercancel",cancel,true);
    window.removeEventListener("blur",clear);
    if(box.hasPointerCapture(e.pointerId))box.releasePointerCapture(e.pointerId);
  };
  const move=(ev:PointerEvent)=>{
    if(ev.pointerId!==e.pointerId)return;
    if(!active){
      if(Math.hypot(ev.clientX-e.clientX,ev.clientY-e.clientY)<6)return;
      if(touch){clear();return}
      start();
    }
    marker?.removeAttribute("data-drop");
    const b=box.getBoundingClientRect();
    const hit=document.elementFromPoint(axis==="row"?b.left+14:ev.clientX,axis==="row"?ev.clientY:b.top+12);
    marker=hit?.closest<HTMLElement>(axis==="row"?"[data-grid-row]":"th[data-col-idx]")??undefined;
    if(!marker||!box.contains(marker)){to=-1;return}
    const r=marker.getBoundingClientRect();
    to=axis==="row"?Number(marker.dataset.gridRow):readColIdx(marker);
    if(!Number.isFinite(to)||to<0){to=-1;return}
    after=axis==="row"?ev.clientY>r.top+r.height/2:ev.clientX>r.left+r.width/2;
    marker.dataset.drop=axis==="row"?(after?"bottom":"top"):(after?"right":"left");
    if(axis==="row")box.scrollTop+=ev.clientY>b.bottom-25?18:ev.clientY<b.top+50?-18:0;
    else box.scrollLeft+=ev.clientX>b.right-25?20:ev.clientX<b.left+65?-20:0;
  };
  const cancel=(ev:PointerEvent)=>{if(ev.pointerId===e.pointerId)clear()};
  const end=(ev:PointerEvent)=>{
    if(ev.pointerId!==e.pointerId)return;
    clear();
    if(active&&to>=0&&from!==to)drop(axis,from,to,after);
  };
  box.addEventListener("pointermove",move);
  window.addEventListener("pointerup",end,true);
  window.addEventListener("pointercancel",cancel,true);
  window.addEventListener("blur",clear);
}
