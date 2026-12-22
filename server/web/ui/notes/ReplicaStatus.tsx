import { useEffect, useState } from "react";
import RecoveryDialog from "./RecoveryDialog";
import { CloudCheck, CloudUpload, CloudSync, CloudAlert } from "lucide-react";
import { backupDevice, conflictData, synchronize, useReplica } from "../../lib/personalSync";
import { useNotes } from "../../lib/notes";
import { lang } from "../../lib/i18n";
import { askConfirm, toast } from "../common";

export default function ReplicaStatus({ indicator = false }: { indicator?: boolean }) {
  const loaded=useNotes(s=>s.loaded);
  const loadError=useNotes(s=>s.error);
  const {phase, stage, received, error, conflicts, last, pendingItems, recovery, copy}=useReplica();
  const [manage,setManage]=useState(false);
  const waiting=!indicator && phase==="syncing" && (stage==="lock" || stage==="writer");
  const [slowLock,setSlowLock]=useState(false);
  useEffect(()=>{
    if (!waiting) { setSlowLock(false); return; }
    const timer=window.setTimeout(()=>setSlowLock(true),2500);
    return ()=>window.clearTimeout(timer);
  },[waiting]);
  const en=lang==="en";
  const migration=phase==="migration", deletion=phase==="deletion";
  const Icon=phase==="synced"?CloudCheck:phase==="syncing"?CloudSync:phase==="failed"?CloudAlert:CloudUpload;
  const text={
    synced:en?"Synced":"已同步",pending:en?"Saved on device":"已存至本机",
    syncing:en?"Syncing…":"正在同步…",failed:en?"Retry sync":"同步失败，重试",
    migration:en?"Connect this library":"确认同步本机资料",deletion:en?"Review deletions":"确认批量删除",
  }[phase];
  async function run() {
    if (migration && !(await askConfirm(en?
      "Merge this browser’s existing documents, attachments and tables with your account on this server? All devices using this account will see them. Do not proceed on a shared account.":
      "将此浏览器已有的个人文档、附件和表格与当前账号的服务器个人库合并？同账号的其他设备将能看到这些内容。共用账号请勿继续。"))) return;
    if (deletion && !(await askConfirm(error+(en?". Delete on all devices?":"，确认从所有设备删除？"), { danger: true }))) return;
    void synchronize(migration,deletion,false,!migration && !deletion).catch(()=>{});
  }
  async function download(backup=false, drafts=false) {
    try {
    const link=document.createElement("a");
    link.href=URL.createObjectURL(backup?await backupDevice(drafts):new Blob([JSON.stringify(await conflictData(),null,2)],{type:"application/json"}));
    link.download=drafts?"Ardelva-recovery.zip":backup?"Ardelva-personal-library.zip":"Ardelva-table-conflicts.json";
    link.click();
    setTimeout(()=>URL.revokeObjectURL(link.href),1000);
    } catch(e) {toast(String(e));}
  }
  if (indicator) {
    const label = pendingItems && phase !== "synced" ? text + " (" + pendingItems + ")" : text;
    const hint = phase === "synced" ? (en ? "Sync now" : "立即同步") : error;
    const title = [label, hint, last && new Date(last).toLocaleString()].filter(Boolean).join(" · ");
    return <button type="button" className="replica-indicator" data-phase={phase}
      disabled={phase === "syncing"} onClick={() => void run()} title={title} aria-label={title}>
      <Icon size={18} strokeWidth={2.2} aria-hidden />
    </button>;
  }
  if (waiting && slowLock) return <div className="hint" role="status" data-stage={stage}>
    {en ? "Syncing in the background…" : "正在后台同步…"}
  </div>;
  // 第一次同步失败：目录还没有内容，不能只留「正在加载」。说明原因，告诉用户会自动重试
  // 首页已经显示了读取错误和重试时不重复
  if (!loaded && !loadError && phase==="failed") {
    const offline = typeof navigator !== "undefined" && navigator.onLine === false;
    return <div className="hint replica-failed" role="alert">
      <div>{offline ? (en ? "You're offline. The library will sync when you reconnect." : "当前处于离线状态，联网后会自动同步个人库。")
        : (en ? "Couldn't sync your library. Retrying automatically." : "个人库同步失败，正在自动重试。")}</div>
      {!offline && error && <div className="replica-error">{error}</div>}
      <button type="button" className="btn ghost sm" onClick={() => void run()}>{en ? "Retry now" : "立即重试"}</button>
    </div>;
  }
  if (!loaded && phase==="syncing") {
    const status = {
      lock: en ? "Preparing to sync" : "正在准备同步",
      engine: en ? "Starting the local database" : "正在启动本机数据库",
      local: en ? "Reading local library" : "正在读取本机资料",
      manifest: en ? "Fetching the file list" : "正在获取云端文件清单",
      file: en ? "Syncing files" : "正在同步文件",
      tables: en ? "Syncing tables" : "正在同步表格",
      writer: en ? "Waiting to save on this device" : "正在等待写入本机资料",
      commit: en ? "Saving on this device" : "正在保存到本机",
    }[stage];
    return <div className="hint" data-stage={stage}>{status}
      {received > 0 && <div>{en ? `Received ${received} files` : `已接收 ${received} 个文件`}</div>}
    </div>;
  }
  if (!migration && !deletion && !recovery && !conflicts && !copy && !manage) return null;
  return <div className="replica-status">
    {(migration || deletion) && <button type="button" className="btn ghost sm" onClick={() => void run()} title={error || text}>{text}</button>}
    {manage && <RecoveryDialog close={()=>setManage(false)}/>}
    {(recovery>0 || conflicts>0) && <button type="button" className="btn sm ghost" onClick={()=>setManage(true)}>
      {en?"Local recovery":"本机恢复稿"} ({recovery+conflicts})</button>}
    {recovery>0 && <button type="button" className="btn ghost sm" onClick={()=>void download(true,true)}>
      {en?"Export local drafts of deleted files":"导出已删除文件的本机恢复稿"} ({recovery})</button>}
    {migration && <button type="button" className="btn ghost sm" onClick={()=>void download(true)}>
      {en?"Back up local items":"备份本机资料"} ({pendingItems})</button>}
    {copy && <button type="button" className="btn ghost sm" onClick={()=>{toast(copy);useReplica.setState({copy:""});}}>
      {en?"Conflict copy saved":"已另存冲突副本"}</button>}
    {deletion && <button type="button" className="btn ghost sm" onClick={()=>void synchronize(false,false,true).catch(()=>{})}>
      {en?"Restore missing files":"取消删除并重新下载"}</button>}
    {conflicts>0 && <button type="button" className="btn ghost sm" onClick={()=>void download()}>
      {en?"Export table conflicts":"导出表格冲突版本"} ({conflicts})</button>}
  </div>;
}
