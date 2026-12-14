import { api } from "./api";
import { readFolder } from "./networkFolder";
import { documentName, formatOf, type Entry, type Item } from "../../src/org/spaceTypes";
import { printableMarkdown, withTitle } from "../../src/notes/print";
import { localToday } from "./todo";
/** Reuse the personal-library print renderer with exclusively authorized space sources. */
export async function loadTeamPrint(org:string,space:string,id:string) {
  if(!org||!space||!id)throw Error("文档不存在");
  const base=`/o/${encodeURIComponent(org)}/spaces/${encodeURIComponent(space)}`;
  const item=await api<Entry>("GET",base+"/detail/"+encodeURIComponent(id));
  if(formatOf(item.kind)!=="markdown")throw Error("这不是一篇笔记");
  let items:Item[]=[item];
  // A directly shared document need not grant access to the whole folder.
  try {items=(await readFolder(base,new AbortController().signal)).items.filter(i=>!i.deleted)} catch { /* print this authorized document only */ }
  const byPath=new Map(items.map(i=>[documentName(i.title,i.kind),i]));
  const read=async(path:string)=>{
    const entry=byPath.get(path);
    return entry ? (await api<Entry>("GET",base+"/detail/"+entry.id)).text : null;
  };
  const image=async(path:string)=>{
    const entry=byPath.get(path);if(!entry||entry.kind!=="file")return null;
    const {bytes}=await api<{bytes:string}>("GET",base+"/file/"+entry.id);
    const ext=path.split(".").pop()?.toLowerCase();
    const mime=ext==="jpg"||ext==="jpeg"?"image/jpeg":ext==="svg"?"image/svg+xml":`image/${ext}`;
    return URL.createObjectURL(new Blob([Uint8Array.from(atob(bytes),c=>c.charCodeAt(0))],{type:mime}));
  };
  const path=documentName(item.title,item.kind);
  const md=await printableMarkdown(item.text,path,{paths:[...byPath.keys()],today:localToday(),read,image,
    view:async spec=>{
      const table=items.find(i=>i.kind==="table"&&(i.id===spec.source.tableId||i.title===spec.source.tableId));
      if(!table)throw Error("找不到文档或无权访问");
      return api("POST",base+"/renderView/"+table.id,{spec,page:{offset:0}});
    }});
  // Check the document is still readable after resolving embedded sources.
  await api("GET",base+"/detail/"+item.id);
  return {...withTitle(md,path),path,updated:item.modified,brand:null};
}
