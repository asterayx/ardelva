import { create } from "zustand";
import { destinations, inboxDir, isInboxDir, makeBrief, type Brief } from "../../src/notes/documentBrief";
import { accountKey } from "./account";
import { api, APIError, auth } from "./api";
import { lang, t } from "./i18n";
import { baseName, NotesAPI, parentDir, useNotes, type NoteMeta } from "./notes";

type History = { id:string; movedRev?:number };
type State = { data?: Brief; error?: string; busy?:boolean };
export const useBriefs = create<Record<string, State>>(() => ({}));
export const briefKey = (n:NoteMeta) => accountKey(n.id + ":" + n.hash);
const historyKey = () => accountKey("documents.recent");
const historyFallback = new Map<string,History[]>();
export function recent(): History[] {
  const key=historyKey();
  if (historyFallback.has(key)) return historyFallback.get(key)!;
  try {
    const list=JSON.parse(localStorage.getItem(key) || "[]");
    if (Array.isArray(list)) return list.filter(h=>typeof h?.id==="string");
  } catch { /* Storage may be disabled. */ }
  return historyFallback.get(key) ?? [];
}
function remember(item:History) {
  const list=[item,...recent().filter(h=>h.id!==item.id)].slice(0,100);
  try { localStorage.setItem(historyKey(),JSON.stringify(list)); }
  catch { historyFallback.set(historyKey(),list); }
}
export function autoArchive(value?:boolean) {
  try {
    const key = accountKey("documents.archive");
    if (value !== undefined) localStorage.setItem(key,String(value));
    return localStorage.getItem(key)!=="false";
  } catch { return false; }
}

async function localBrief(n: NoteMeta) {
  // Device-only libraries never send document data to a provider.
  const {openReader} = await import("./documentReader");
  const doc = await openReader(n);
  try {
    const pages = Array<string>(doc.count).fill("");
    for(let j=0;j<Math.min(80,doc.count);j++) {
      const i=doc.count<=80 ? j : Math.round(j*(doc.count-1)/79);
      pages[i] = await doc.text(i);
    }
    return makeBrief(pages,destinations(Object.values(useNotes.getState().notes)));
  } finally { doc.close(); }
}
const active = new Map<string,Promise<Brief>>();
export function loadBrief(n:NoteMeta,retry=false):Promise<Brief> {
  const key = briefKey(n);
  const pending = active.get(key);
  if (pending) return pending;
  const saved = useBriefs.getState()[key]?.data;
  if (saved && !retry) return Promise.resolve(saved);
  useBriefs.setState({[key]:{busy:true,data:saved}});
  const request = auth.localLibrary ? localBrief(n) :
    api<Brief>("POST","/notes/brief",{id:n.id,hash:n.hash,lang,retry});
  const task = request.then(data=>{
    useBriefs.setState({[key]:{data}});
    return data;
  }).catch(e=>{
    // 服务器说明了原因（文件太大、已加密、稍后再试等）就照实显示；其余才是「暂时不可用」。
    const reason = e instanceof APIError && e.status>=400 && e.status<500 && e.status!==401 ? e.message : t("摘要暂时不可用，请稍后重试");
    useBriefs.setState({[key]:{data:saved,error:reason}});
    throw e;
  }).finally(()=>active.delete(key));
  active.set(key,task);
  return task;
}

export function currentInbox(): string {
  const paths = Object.values(useNotes.getState().notes).filter((n) => !n.deleted).map((n) => n.path);
  return inboxDir(lang, paths);
}

export async function archive(n:NoteMeta,folder:string) {
  const notes=useNotes.getState().notes;
  const current=notes[n.id];
  if(auth.changed() || current?.path!==n.path || current.rev!==n.rev || current.hash!==n.hash)
    throw Error(t("文件已变化，请刷新后重试"));
  if(!isInboxDir(folder) && !destinations(Object.values(notes)).includes(folder)) throw Error(t("文件夹不存在"));
  const result=await NotesAPI.move({id:n.id,from:n.path,baseRev:n.rev},folder+"/"+baseName(n.path));
  const moved=result.moved.find(f=>f.id===n.id);
  if(moved) remember({id:moved.id,movedRev:isInboxDir(parentDir(n.path))?moved.rev:undefined});
  return moved;
}

// Serialize background reads to limit memory on phones. Importing the next file stays available.
let queue=Promise.resolve();
export function afterImport(n:NoteMeta,atRoot:boolean,notify:(message:string)=>void) {
  const key=briefKey(n);
  const enabled=autoArchive();
  remember({id:n.id});
  queue=queue.then(async()=>{
    if (!enabled || !autoArchive() || auth.changed() || key!==briefKey(n)) return;
    const brief=await loadBrief(n);
    if (!atRoot || !autoArchive() || !brief.automatic || !brief.folder || !isInboxDir(parentDir(n.path)) || key!==briefKey(n)) return;
    await archive(n,brief.folder);
  }).catch(()=>notify(t("文件已保存，请在附件页检查摘要和归档位置")));
}
