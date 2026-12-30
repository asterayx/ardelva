// iPhone / iPad / Mac App 里的表格页：就是网页端的表格页（web/ui/Tables.tsx），操作和网页完全一样。
// /api/tables/… 的请求交给 App（apiBridge.ts），App 带上登录信息转给服务器；
// 跳到表格以外的地方（关联的笔记）、下载导出的文件交给 App。表格页之间的跳转用内存里的地址（不改网页地址）。
import "../styles.css";
import "./embed.css";
import { useEffect, useState } from "react";
import { initI18n, lang } from "../lib/i18n";
import { createRoot } from "react-dom/client";
import { Route, Router, Switch } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { TablesPage } from "../ui/Tables";
import { ConfirmHost, ToastHost } from "../ui/common";
import { tableHost, useTablesVersion } from "../lib/tables";
import { applyLook, post, type Look } from "./bridge";
import { apiReply, deviceOnlyTables, installFetchShim, saveTable } from "./apiBridge";
import { installClipboardShim, speechHooks } from "./nativeSpeech";

installFetchShim();
installClipboardShim();

const mem = memoryLocation({ path: "/tables", record:true });

/// 表格页以内的地址在这里切换；别的（/notes/<id> 等）交给 App
function go(to: string, opts?: { replace?: boolean }) {
  if (to === "/tables" || to.startsWith("/tables/") || to.startsWith("/tables?")) mem.navigate(to, opts);
  else post("nav", { href: to });
}

const useLocation = (): [string, (to: string, opts?: { replace?: boolean }) => void] => {
  const [path] = mem.hook();
  return [path, go];
};

tableHost.open = (href) => go(href);
tableHost.save = saveTable;
tableHost.agent = false;
tableHost.canShare = () => !deviceOnlyTables;
tableHost.share = source => post("shareTable", { source });
// 助理在 App 自己的界面里：点 ✨ 告诉 App 是哪张表、哪个视图、勾选了哪些行
tableHost.askAgent = (ctx) => post("agent", ctx);

function refresh(id:string|null=null) {
  const path=mem.history.at(-1)??"/tables";
  const active=/^\/tables\/([^/?]+)/.exec(path)?.[1];
  useTablesVersion.getState().bump(id??active??null);
}
function SyncStatus() {
  const [pending,setPending]=useState(false);
  const [conflicts,setConflicts]=useState<unknown[]>([]);
  useEffect(()=>{
    const status=(e:Event)=>setPending(!(e as CustomEvent).detail);
    const conflict=(e:Event)=>setConflicts((e as CustomEvent).detail);
    const resume=()=>{ if (!document.hidden) refresh(); };
    window.addEventListener("table-sync",status);
    window.addEventListener("table-conflict",conflict);
    window.addEventListener("online",resume);
    document.addEventListener("visibilitychange",resume);
    return ()=>{
      window.removeEventListener("table-sync",status);
      window.removeEventListener("table-conflict",conflict);
      window.removeEventListener("online",resume);
      document.removeEventListener("visibilitychange",resume);
    };
  },[]);
  if(!pending && !conflicts.length)return null;
  const save=()=>{
    const reader=new FileReader();
    reader.onload=()=>post("download",{path:"device:"+String(reader.result).split(",")[1],filename:"Ardelva-table-conflicts.json"});
    reader.readAsDataURL(new Blob([JSON.stringify(conflicts,null,2)],{type:"application/json"}));
  };
  return <div className="replica-status">
    {pending && <button className="btn ghost sm" onClick={()=>refresh()}>{lang==="en"?"Saved locally · Retry sync":"已保存到本机 · 重试同步"}</button>}
    {!!conflicts.length && <button className="btn ghost sm" onClick={save}>{lang==="en"?"Export table conflicts":"导出表格冲突版本"} ({conflicts.length})</button>}
  </div>;
}

function App() {
  return (
    <Router hook={useLocation} searchHook={mem.searchHook}>
      <SyncStatus />
      <Switch>
        <Route path="/tables/:id">{(p) => <TablesPage id={p.id} menu={null} />}</Route>
        <Route><TablesPage menu={null} /></Route>
      </Switch>
      <ToastHost />
      <ConfirmHost />
    </Router>
  );
}

const mount = () => createRoot(document.getElementById("root")!).render(<App />);
if (lang === "en") void initI18n().then(mount);
else mount();

Object.assign(window, {
  ardelva: {
    /// 打开某个表格页（/tables 或 /tables/<id>?view=…&row=…）
    go: (path: string) => mem.navigate(path),
    look: (l: Look) => applyLook(l),
    /// 服务器上的表格变了（App 收到 tables_changed）
    changed: refresh,
    apiReply,
    /// 剪贴板里的文字（回答 paste）
    clipboardText: speechHooks.clipboardText,
    /// App 菜单的「拷贝」（⌘C），没选中文字时：交给表格按 ⌘C 的处理（拷贝选中的格子，见 ui/Tables.tsx 的 keyDown）
    copyCells: () => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "c", metaKey: true, bubbles: true, cancelable: true })),
    /// App 菜单的「粘贴」（⌘V），不在输入框里时：当作粘贴到选中的格子（多行多列按 TSV 填，见 ui/Tables.tsx 的 onPaste）
    pasteCells: (text: string) => {
      const data = new DataTransfer();
      data.setData("text/plain", text);
      document.activeElement?.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    },
  },
});
post("ready");
