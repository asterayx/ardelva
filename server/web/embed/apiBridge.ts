// 编辑器里的网页代码照常调 /api/…（NotesAPI 等）：这里把这些请求转给 App，由 App 用本机的笔记库回答。
// 附件原文件（/api/notes/raw）和预览外壳页（/api/preview）直接由 App 的自定义地址提供，不经过这里。
// 一行一个 JSON 的接口（accept: application/x-ndjson，翻译等）请 App 流式转发：apiStart → apiChunk… → apiEnd，边收边交给调用方
import { isTablePurge } from "../lib/tableCommands";
import { post } from "./bridge";

type Reply = { status: number; body: string; base64?: boolean } | { status: number; stream: ReadableStream<Uint8Array> };
type Waiting = { resolve: (r: Reply) => void; cancel: () => void };
const waiting = new Map<number, Waiting>();
/// 正在流式收的请求
const streams = new Map<number, ReadableStreamDefaultController<Uint8Array>>();
let seq = 0;
const TIMEOUT = 60_000;

async function blobBase64(b: Blob): Promise<string> {
  const buf = new Uint8Array(await b.arrayBuffer());
  let s = "";
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(s);
}

type LocalState={remote?:boolean;account?:string;replica?:string;sqlite:string;revision:string};
async function library<T=LocalState>(data:Record<string,string>={}):Promise<T>{
  const id=++seq;
  return new Promise<T>((resolve,reject)=>{
    const timer=setTimeout(()=>{waiting.delete(id);reject(Error("本地表格读取超时"))},TIMEOUT);
    waiting.set(id,{
      resolve:r=>{
        clearTimeout(timer);
        if(r.status!==200||!("body" in r))return reject(Error("本地表格已更新或不可用，请重新打开"));
        try{resolve(JSON.parse(r.body))}catch(e){reject(e)}
      },
      cancel:()=>{
        clearTimeout(timer);
        reject(new DOMException("Aborted","AbortError"));
      },
    });
    post("library",{id,...data});
  });
}
/// 页面是 App 里的内置网页（表格走本机库）。测试里没有 ardelva-embed:// 地址，用 window.ardelvaInApp 顶替。
const inApp=()=>location.protocol==="ardelva-embed:"||(window as {ardelvaInApp?:boolean}).ardelvaInApp===true;
let pending:Promise<unknown>=Promise.resolve();
let pinnedAccount:string|undefined;
export let deviceOnlyTables = false;
export async function nativeTables(path:string,init:RequestInit,expected=pinnedAccount,background=false){
  const seen=localWrites;
  let state=await library<LocalState>(expected?{account:expected}:{});
  if(expected && expected!==state.account)throw Error("登录身份已更新");
  pinnedAccount=state.account;
  deviceOnlyTables = !state.remote && !state.replica;
  if(state.remote)return null;
  const account=state.account;
  const device=await import("../lib/device");
  let replicated=false;
  const store:import("../lib/device").Store={
    nativePages:()=>library<{pages:import("../../src/notes/pages").PageEntry[];exclude:string[]}>({directory:"personal",...(account?{account}:{})}),
    read:async key=>key==="sqlite"&&state.sqlite?Uint8Array.from(atob(state.sqlite),x=>x.charCodeAt(0)):undefined,
    write:(changes,catalog,definitions)=>{
      const write=async()=>{
        // 后台同步用的是开始时的那份库：这期间页面又改过，就放弃这一次（不写回去盖掉新改动），稍后重新同步
        if(background && seen!==localWrites)throw new Outdated();
        const db=changes.get("sqlite") as Uint8Array<ArrayBuffer>;
        if(!db||!catalog)throw Error("表格更新失败");
        await library({replicated:replicated?"1":"0",revision:state.revision,sqlite:await blobBase64(new Blob([db])),catalog,definitions:JSON.stringify(definitions??{}),...(account?{account}:{})});
        const next=await library<LocalState>(account?{account}:{});
        if(next.account!==account)throw Error("登录身份已更新");
        state=next;
        if(!background)localWrites++;
      };
      // 后台同步不排队（见 replicateSoon），只有它写回本机库的这一步排进队里，不会落在别的请求读和写的中间
      return background?queued(write):write();
    },
  };
  async function replicate(){
    replicated=true;
    try { return await device.syncNativeTables(store,input=>library({account:state.replica!,replicate:JSON.stringify(input)})); }
    finally { replicated=false; }
  }
  const refresh=async(required=false)=>{
    if(!state.replica)return;
    try {
      const result=await replicate();
      window.dispatchEvent(new CustomEvent("table-conflict",{detail:result.conflicts}));
      window.dispatchEvent(new CustomEvent("table-sync",{detail:true}));
    } catch(e) {
      if(e instanceof Outdated)throw e;
      // A failed transfer leaves the local sequence ahead of its last acknowledgement.
      // Reopening the table or coming back online retries from that point.
      window.dispatchEvent(new CustomEvent("table-sync",{detail:false}));
      if(required || !state.sqlite) throw e;
    }
  };
  if(path==="/tables/_sync"){
    if(!state.replica) throw Error("请先确认个人库同步");
    await replicate();
    return new Response(null,{status:204});
  }
  if(path===REPLICATE){
    await refresh();
    return new Response(null,{status:204});
  }
  const read=!init.method || init.method==="GET" || /\/(query|view|_selected)$/.test(path);
  if(state.replica && (isTablePurge(init.method, path) || /\/(suggest|suggestions|history)(?:[/?]|$)/.test(path))){
    await refresh(true);
    return null;
  }
  // 读：页面打开后的第一次先和服务器同步再回答（和以前一样）；之后直接用本机库回答，同步排在后面做。
  // 同步带回了变化时 App 会通知页面（tables_changed → window.ardelva.changed），页面重新读一次就是新的。
  // 以前每次读（翻页、汇总、保存后的刷新）都先等一趟网络，后面的请求全排在它后面。
  // /tables/_selected 要把选中的行交给服务器，必须先同步成功。
  const selected=path==="/tables/_selected";
  const first=caughtUp!==state.account;
  if(selected || !state.sqlite || (read && first)){
    await refresh(selected);
    caughtUp=state.account;
  } else if(read && state.replica) replicateSoon();
  const response=await device.executeLocal(store,path,init);
  // 改动已经存进本机库就回答，界面不用等和服务器的那一趟；同步排在后面做（连着改几格只同步一次）。
  // 页面这时关掉也没关系：App 收到写入后自己会再安排一次同步（DeviceLibrary.scheduleTables）。
  if(!read && response.ok && state.replica)replicateSoon();
  return response;
}
const REPLICATE="/tables/_replicate";
class Outdated extends Error {}
/// 这个页面写进本机库的次数：后台同步靠它知道自己手里的那份是不是旧了
let localWrites=0;
let replicating=false, again=false;
/// 这个页面已经和服务器同步过一次的账号（见 nativeTables 里读的处理）
let caughtUp:string|undefined;
let trailing:ReturnType<typeof setTimeout>|undefined;
// 和服务器同步要等网络，不占表格请求的队列：同步的时候照样能读、能改。
// 一次只做一个；做的时候又有新的读写，做完再来一次。
function replicateSoon(){
  clearTimeout(trailing);
  trailing=setTimeout(async()=>{
    if(replicating){ again=true; return; }
    replicating=true;
    let retry=false;
    try { await nativeTables(REPLICATE,{method:"GET"},pinnedAccount,true); }
    catch(e){ retry=e instanceof Outdated; }
    finally {
      replicating=false;
      if(again || retry){ again=false; replicateSoon(); }
    }
  },300);
}
/// 表格请求一个接一个地做：每个请求都要读、写整个本机库
function queued<T>(run:()=>Promise<T>):Promise<T>{
  const result=pending.then(run,run);
  pending=result.then(()=>{},()=>{});
  return result;
}
export async function saveTable(path:string,filename:string){
  if(inApp()){
    const result=await nativeTables(path,{method:"GET"});
    if(result){
      if(!result.ok)throw Error("导出失败");
      path="device:"+await blobBase64(await result.blob());
    }
  }
  post("download",{path,filename});
}
export function installFetchShim() {
  const original = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith("/api/") || url.pathname === "/api/preview" || url.pathname === "/api/notes/raw") {
      return original(input, init);
    }
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    // 上传文件时的类型（服务器按它认图片格式等），App 转发时带上
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const contentType = headers.get("content-type") ?? undefined;
    const speechContext = headers.get("x-speech-context") ?? undefined;
    const stream = /application\/x-ndjson/.test(headers.get("accept") ?? "") || undefined;
    let raw = init?.body;
    if(inApp()){
      const path=url.pathname.slice(4)+url.search;
      if(/^\/tables(?:[/?]|$)/.test(path)||path.endsWith("/copyTables")){
        const copy=path.endsWith("/copyTables");
        const run=()=>nativeTables(copy?"/tables/_selected":path,{...init,method});
        const local=await queued(run);
        if(local){
          if(!copy||!local.ok)return local;
          raw=await local.text();
        }
      }
    }
    let body: string | undefined;
    let base64: string | undefined;
    if (typeof raw === "string") body = raw;
    else if (raw instanceof Blob) base64 = await blobBase64(raw);
    else if (raw instanceof ArrayBuffer) base64 = await blobBase64(new Blob([raw]));
    const id = ++seq;
    // App 没回答（页面被挂起、App 那边出错）时不能一直等：超时后按网络错误处理，调用方会显示错误或重试。
    // 流式的开始回答以后不再计时（长文翻译要好几分钟），取消时告诉 App 停掉
    const signal = init?.signal;
    const r = await new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(id); reject(new TypeError("App did not answer")); }, TIMEOUT);
      signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        const reason = signal.reason ?? new DOMException("Aborted", "AbortError");
        if (waiting.delete(id)) reject(reason);
        const c = streams.get(id);
        if (c) { streams.delete(id); try { c.error(reason); } catch { /* 已经结束 */ } }
        if (stream) post("apiCancel", { id });
      }, { once: true });
      waiting.set(id, {
        resolve: (reply) => { clearTimeout(timer); resolve(reply); },
        cancel: () => { clearTimeout(timer); reject(new DOMException("Aborted", "AbortError")); },
      });
      post("api", { id, method, path: url.pathname.slice("/api".length) + url.search, body, base64, contentType: base64 === undefined ? undefined : contentType, ...(speechContext ? { speechContext } : {}), stream });
    });
    if (inApp() && r.status >= 200 && r.status < 300 && isTablePurge(method, url.pathname.slice(4)+url.search)) {
      // 下一次读目录前等待服务端清除标记下发。
      caughtUp = undefined;
    }
    if ("stream" in r) return new Response(r.stream, { status: r.status, headers: { "content-type": "application/x-ndjson" } });
    // 图片等二进制内容 App 用 base64 送回来
    if (r.base64) return new Response(Uint8Array.from(atob(r.body), (c) => c.charCodeAt(0)), { status: r.status });
    return new Response(r.body, { status: r.status, headers: { "content-type": "application/json" } });
  };
}

/// 网页放回复用池时取消尚未收到回复的桥接请求，避免空转 60 秒超时
export function cancelPending() {
  const entries = [...waiting.entries()];
  waiting.clear();
  for (const [, entry] of entries) entry.cancel();
  const activeStreams = [...streams.entries()];
  streams.clear();
  for (const [, c] of activeStreams) {
    try { c.error(new DOMException("Aborted", "AbortError")); } catch { /* 已经结束 */ }
  }
}

/// App 回答了第 id 个请求
export function apiReply(id: number, status: number, body: string, base64 = false) {
  const done = waiting.get(id);
  waiting.delete(id);
  done?.resolve({ status, body, base64 });
}

const encoder = new TextEncoder();

/// 流式：服务器开始回答了
export function apiStart(id: number, status: number) {
  const done = waiting.get(id);
  if (!done) return;
  waiting.delete(id);
  done.resolve({ status, stream: new ReadableStream<Uint8Array>({ start: (c) => { streams.set(id, c); } }) });
}

/// 流式：收到一段
export function apiChunk(id: number, text: string) {
  try { streams.get(id)?.enqueue(encoder.encode(text)); } catch { /* 已经取消 */ }
}

/// 流式：结束（服务器说完了，或者连接断了：调用方按收到的内容判断）
export function apiEnd(id: number) {
  const c = streams.get(id);
  streams.delete(id);
  try { c?.close(); } catch { /* 已经取消 */ }
}
