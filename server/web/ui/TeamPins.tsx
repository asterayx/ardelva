import { useEffect, useState } from "react";
import { Link } from "wouter";
import { api, auth } from "../lib/api";
import { t } from "../lib/i18n";
import { NoteIcon } from "./notes/NoteIcon";
import type { Item } from "../../src/org/spaceTypes";
export function TeamPins({org,open}:{org:string;open?:(space:string,item?:string)=>void}) {
  const [items,set]=useState<(Item & {space:string})[]>([]);
  useEffect(()=>{
    if(auth.demoReader){set([]);return}
    let controller:AbortController|undefined;
    const refresh=()=>{controller?.abort();controller=new AbortController();const signal=controller.signal;
      api<{items:(Item & {space:string})[]}>("GET",`/o/${org}/spaces/pins`,undefined,{signal}).then(r=>{if(!signal.aborted)set(r.items)}).catch(()=>{if(!signal.aborted)set([])});
    };
    refresh(); window.addEventListener("ardelva:team-pins",refresh);window.addEventListener("focus",refresh);
    return()=>{controller?.abort();window.removeEventListener("ardelva:team-pins",refresh);window.removeEventListener("focus",refresh)};
  },[org]);
  if(!items.length)return null;
  return <div className="side-recent"><div className="side-group-label">{t("已置顶")}</div>{items.map(item=>{
    const body=<><NoteIcon icon={item.icon} size={15}/><span className="name">{item.title.split("/").at(-1)?.replace(/\.md$/i,"")}</span></>;
    return open?<button className="library-file" key={item.id} onClick={()=>open(item.space,item.id)}>{body}</button>:<Link className="library-file" key={item.id} href={`/spaces?org=${encodeURIComponent(org)}&space=${encodeURIComponent(item.space)}&item=${encodeURIComponent(item.id)}`}>{body}</Link>;
  })}</div>;
}
