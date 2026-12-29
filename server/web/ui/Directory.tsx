import {useState} from "react";
import {ArrowDown,ArrowUp,ChevronLeft,Folder,Table2} from "lucide-react";
import {Link} from "wouter";
import {compareNames,isReadme} from "../lib/libraryOrder";
import {t} from "../lib/i18n";
import {workbookList,type DirectoryTable} from "../lib/tables";
import {formatTime} from "./common";

type Field="name"|"mtime"|"size";
export function useDirectoryOrder(){
  const [sort,set]=useState<{field:Field;sign:number}>({field:"name",sign:1});
  function compare(a:{name:string;mtime:number;size:number;dir:boolean},b:typeof a){
    const rank=(x:typeof a)=>x.dir?1:isReadme(x.name)?0:2;
    return rank(a)-rank(b) || sort.sign*(sort.field==="name"?compareNames(a.name,b.name):a[sort.field]-b[sort.field]) || compareNames(a.name,b.name);
  }
  const header=(books=false)=><div className="directory-line directory-heading">
    {(["name","mtime","size"] as const).map((field,i)=>{
      const Icon=sort.sign===1?ArrowUp:ArrowDown;
      return <button key={field} type="button" className={sort.field===field?"on":undefined} onClick={()=>set({field,sign:field===sort.field?-sort.sign:field==="name"?1:-1})}>
        {[t("名称"),t("修改日期"),books?t("行数"):t("大小")][i]}{sort.field===field && <Icon size={13}/>}
      </button>;
    })}
  </div>;
  return {compare,header,field:sort.field};
}

export function DirectoryBack({path,go}:{path:string;go:(folder:string)=>void}){
  return path?<button className="directory-back" onClick={()=>go(path.split("/").slice(0,-1).join("/"))}>
    <ChevronLeft size={16}/>{t("根目录")} / {path.split("/").join(" / ")}
  </button>:null;
}

export function BookDirectory({tables,path,go,suggestions}:{tables:DirectoryTable[];path:string;go:(s:string)=>void;suggestions?:Record<string,number>}){
  const {compare,header}=useDirectoryOrder();
  const books=workbookList(tables);
  const prefix=path?path+"/":"";
  const folders=new Map<string,{name:string;mtime:number;size:number;dir:true}>();
  const entries=books.filter(b=>{
    const folder=b.workbook?.folder??"";
    if (folder===path) return true;
    if (folder.startsWith(prefix)) {
      const name=folder.slice(prefix.length).split("/")[0];
      const f=folders.get(name)??{name,mtime:0,size:0,dir:true};
      f.mtime=Math.max(f.mtime,b.mtime); f.size+=b.rows;
      folders.set(name,f);
    }
    return false;
  }).map(b=>({...b,size:b.rows,dir:false as const}));
  return <div className="book-directory">
    <DirectoryBack path={path} go={go}/>
    {header(true)}
    {[...folders.values(),...entries].sort(compare).map(b=>{
      const cells=<><span className="directory-name">{b.dir?<Folder size={17}/>:<Table2 size={17}/>}
        <span><b>{b.name}</b>{!b.dir && <small>{b.workbook?t("{n} 张工作表",{n:b.sheets.length}):t("{n} 列",{n:b.columnCount})}
          {b.description && " · "+b.description}{!!suggestions?.[b.id] && " · "+t("{n} 条记录建议",{n:suggestions[b.id]})}</small>}</span></span>
        <span>{formatTime(b.mtime)}</span><span>{b.size.toLocaleString()}</span></>;
      return b.dir?<button key={"folder/"+b.name} className="directory-line" onClick={()=>go(prefix+b.name)}>{cells}</button>:
        <Link key={b.id} className="directory-line dt-home-row" href={`/tables/${b.id}`}>{cells}</Link>;
    })}
  </div>;
}
