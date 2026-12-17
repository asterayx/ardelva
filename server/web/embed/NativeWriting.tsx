import { useSearch } from "wouter";
import { useEffect,useState } from "react";
import { NotesAPI } from "../lib/notes";
import { writingSettings } from "../../src/notes/writing";
import { WritingAssistant } from "../ui/WritingAssistant";

export function NativeWriting(){
  const path=new URLSearchParams(useSearch()).get("path")??"";
  const [source,set]=useState<Awaited<ReturnType<typeof NotesAPI.read>>>();
  const [error,fail]=useState("");
  useEffect(()=>{
    let live=true;
    NotesAPI.read(path).then(n=>{if(live)set(n);},()=>{if(live)fail("读取文档失败");});
    return ()=>{live=false;};
  },[path]);
  const settings=writingSettings(source?.content??"");
  if(!source||source.note.path!==path||!settings)return <p>{error||(source?"请重新打开文档":"正在加载…")}</p>;
  return <WritingAssistant native key={source.note.id} id={source.note.id} path={path} settings={settings} close={()=>{}}
    current={()=>source.content??undefined} apply={async(before,after)=>{
      const latest=await NotesAPI.read(path);
      if(latest.content!==before)throw Error("文档已修改，未覆盖正文");
      const result=await NotesAPI.save({path,id:latest.note.id,baseRev:latest.note.rev,content:after});
      const stored=await NotesAPI.read(path);
      if(result.conflict||stored.content!==after)throw Error("请检查文档保存状态");
      set(stored);
    }}/>;
}
