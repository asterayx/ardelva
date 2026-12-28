import type { EditorView } from "@codemirror/view";
import { pathKey, sha256Hex } from "../../../src/notes/paths";
import { fileLinks } from "../../../src/org/fileLinks";
import { copyLinks, type CopyFile } from "../../../src/notes/copyLinks";
import { api, auth } from "../../lib/api";
import { readFolder } from "../../lib/networkFolder";
import { NotesAPI, useNotes } from "../../lib/notes";
import { t } from "../../lib/i18n";
import { bodyRange } from "./readingSelect";

type Source = {id:string; base?:string; owners?:string[]};
const key = "ardelva.documentCopy";
const normalize = (s:string)=>s.replace(/\r\n?/g,"\n");

// Only an opaque nonce leaves the app. Never accept a file id or URL supplied
// by clipboard HTML. Resolve the source again with the current account on paste.
function marker(text:string, source:Source) {
  if (!auth.userId || !fileLinks(text).length) return;
  try {
    const nonce = crypto.randomUUID();
    localStorage.setItem(key, JSON.stringify({nonce,source,user:auth.userId,library:auth.localLibraryId}));
    const pre = document.createElement("pre");
    pre.dataset.ardelvaCopy = nonce;
    pre.textContent = text;
    return pre.outerHTML;
  } catch { return; }
}

export function copyDocument(text:string, source:Source) {
  const html = marker(text,source);
  if (!html || !window.ClipboardItem || !navigator.clipboard.write) return navigator.clipboard.writeText(text);
  return navigator.clipboard.write([new ClipboardItem({
    "text/plain":new Blob([text],{type:"text/plain"}),
    "text/html":new Blob([html],{type:"text/html"}),
  })]).catch(()=>navigator.clipboard.writeText(text));
}

export function fullSelection(view:EditorView) {
  const {main,ranges}=view.state.selection;
  return ranges.length===1 && main.to===view.state.doc.length && main.from<=bodyRange(view).from;
}

export function copySelection(e:ClipboardEvent, view:EditorView, source:Source, nativeCopy?:(text:string)=>void) {
  if (!e.clipboardData || !fullSelection(view)) return false;
  const {from,to}=view.state.selection.main;
  const text=view.state.sliceDoc(from,to);
  if (nativeCopy) {
    e.preventDefault();
    nativeCopy(text);
    return true;
  }
  const html=marker(text,source);
  if (!html) return false;
  e.clipboardData.setData("text/plain",text);
  e.clipboardData.setData("text/html",html);
  e.preventDefault();
  return true;
}

/// App 里（iOS、Mac）拷贝、剪切一般的选区：交给原生写系统剪贴板，不用 clipboardData.setData。
/// Mac 版的 WKWebView 把网页写的 text/plain 只存成 WebKit 自己的数据（com.apple.WebKit.custom-pasteboard-data），
/// 别的 App、别的输入框都粘不出来。没选中东西（拷贝整行）时照旧交给编辑器自己处理。
export function nativeSelectionCopy(e:ClipboardEvent, view:EditorView, nativeCopy:((text:string)=>void)|undefined, cut=false) {
  if (!nativeCopy) return false;
  const ranges=view.state.selection.ranges.filter(r=>!r.empty);
  if (!ranges.length) return false;
  e.preventDefault();
  nativeCopy(ranges.map(r=>view.state.sliceDoc(r.from,r.to)).join(view.state.lineBreak));
  if (cut && !view.state.readOnly) view.dispatch(view.state.replaceSelection(""),{userEvent:"delete.cut",scrollIntoView:true});
  return true;
}

async function filesOf({id,base,owners=[id]}:Source):Promise<CopyFile[]> {
  if (!base) {
    const notes=useNotes.getState().notes;
    // The native editor uses a path digest until the first sync assigns an id.
    if (notes[id]?.path && !notes[id].deleted) owners=[...owners,await sha256Hex(pathKey(notes[id].path))];
    return Object.values(notes).filter(n=>n.kind==="file" && !n.deleted).map(n=>{
      const parts=n.path.split("/");
      const [dir,parent]=parts;
      return {id:n.id,title:n.path,owned:parts.length===3 && (dir==="附件" || dir==="Attachments") && owners.includes(parent)};
    });
  }
  if (!/^\/o\/[a-zA-Z0-9-]+\/spaces\/[a-zA-Z0-9-]+$/.test(base)) return [];
  const {items}=await readFolder(base,new AbortController().signal);
  const owned=new Set(items.find(i=>i.id===id && !i.deleted)?.ownedAttachmentIds);
  return items.filter(i=>i.kind==="file" && !i.deleted).map(i=>({id:i.id,title:i.title,owned:owned.has(i.id)}));
}

async function readFile(base:string|undefined,file:CopyFile) {
  const name=file.title.split("/").pop()!;
  if (base) {
    const {bytes}=await api<{bytes:string}>("GET",base+"/file/"+file.id);
    return new File([Uint8Array.from(atob(bytes),c=>c.charCodeAt(0))],name);
  }
  const url=await NotesAPI.rawURL(file.id);
  try {
    const blob=await (await fetch(url)).blob();
    return new File([blob],name,{type:blob.type});
  } finally { URL.revokeObjectURL(url); }
}

export function pasteDocument(e:ClipboardEvent,view:EditorView,dest:Source,upload:(file:File)=>Promise<string|null>,error:(msg:string)=>void,native=false) {
  const data=e.clipboardData;
  const nonce=data?.getData("text/html").match(/data-ardelva-copy="([\da-f-]+)"/)?.[1];
  if ((!nonce && !native) || !data || view.state.readOnly) return false;
  const text=normalize(data.getData("text/plain"));
  if (native && (data.files.length || data.getData("text/html") || !fileLinks(text).length)) return false;
  e.preventDefault();
  const {doc,selection}=view.state;
  const insert=(value:string)=>{
    if (!view.dom.isConnected || view.state.readOnly || view.state.doc!==doc) throw Error(t("内容已更改，请重新粘贴"));
    view.dispatch({changes:{from:selection.main.from,to:selection.main.to,insert:value},selection:{anchor:selection.main.from+value.length},userEvent:"input.paste",scrollIntoView:true});
  };
  void (async()=>{
    const saved=native
      ? {source:await api<Source>("POST","/notes/copy-source",{text}),user:auth.userId,nonce,library:auth.localLibraryId}
      : JSON.parse(localStorage.getItem(key) || "null");
    const src:Source|undefined=saved?.source;
    if (!src?.id || saved.nonce!==nonce || saved.user!==auth.userId || saved.library!==auth.localLibraryId ||
        (src.id===dest.id && src.base===dest.base)) return insert(text);
    const files=await filesOf(src);
    const next=await copyLinks(text,files,async file=>{
      const input=await readFile(src.base,file);
      if (auth.changed() || saved.user!==auth.userId || !view.dom.isConnected || view.state.doc!==doc) throw Error(t("内容已更改，请重新粘贴"));
      const path=await upload(input);
      if (!path) throw Error(t("上传「{name}」失败",{name:input.name}));
      return path;
    });
    insert(next);
  })().catch(e=>error(e.message));
  return true;
}
