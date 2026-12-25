import { useEffect, useState } from "react";
import RecoveryDialog from "./RecoveryDialog";
import { CloudCheck, CloudUpload, CloudSync, CloudAlert } from "lucide-react";
import { backupDevice, conflictData, synchronize, useReplica } from "../../lib/personalSync";
import { useNotes } from "../../lib/notes";
import { t } from "../../lib/i18n";
import { saveBlob } from "../../lib/api";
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
  const migration=phase==="migration", deletion=phase==="deletion";
  const Icon=phase==="synced"?CloudCheck:phase==="syncing"?CloudSync:phase==="failed"?CloudAlert:CloudUpload;
  const text={
    synced:t("已同步"),pending:t("已存至本机"),
    syncing:t("正在同步…"),failed:t("同步失败，重试"),
    migration:t("确认同步本机资料"),deletion:t("确认批量删除"),
  }[phase];
  async function run() {
    if (migration && !(await askConfirm(t("将此浏览器已有的个人文档、附件和表格与当前账号的服务器个人库合并？同账号的其他设备将能看到这些内容。共用账号请勿继续。")))) return;
    if (deletion && !(await askConfirm(t("{error}，确认从所有设备删除？", { error: error ?? "" }), { danger: true }))) return;
    void synchronize(migration,deletion,false,!migration && !deletion).catch(()=>{});
  }
  async function download(backup=false, drafts=false) {
    try {
      const blob = backup ? await backupDevice(drafts) : new Blob([JSON.stringify(await conflictData(), null, 2)], { type: "application/json" });
      const filename = drafts ? "Ardelva-recovery.zip" : backup ? "Ardelva-personal-library.zip" : "Ardelva-table-conflicts.json";
      saveBlob(blob, filename);
    } catch(e) {toast(String(e));}
  }
  if (indicator) {
    const label = pendingItems && phase !== "synced" ? text + " (" + pendingItems + ")" : text;
    const hint = phase === "synced" ? t("立即同步") : error;
    const title = [label, hint, last && new Date(last).toLocaleString()].filter(Boolean).join(" · ");
    return <button type="button" className="replica-indicator" data-phase={phase}
      disabled={phase === "syncing"} onClick={() => void run()} title={title} aria-label={title}>
      <Icon size={18} strokeWidth={1.75} aria-hidden />
    </button>;
  }
  if (waiting && slowLock) return <div className="hint" role="status" data-stage={stage}>
    {t("正在后台同步…")}
  </div>;
  // 第一次同步失败：目录还没有内容，不能只留「正在加载」。说明原因，告诉用户会自动重试
  // 首页已经显示了读取错误和重试时不重复
  if (!loaded && !loadError && phase==="failed") {
    const offline = typeof navigator !== "undefined" && navigator.onLine === false;
    return <div className="hint replica-failed" role="alert">
      <div>{offline ? t("当前处于离线状态，联网后会自动同步个人库。")
        : t("个人库同步失败，正在自动重试。")}</div>
      {!offline && error && <div className="replica-error">{error}</div>}
      <button type="button" className="btn ghost sm" onClick={() => void run()}>{t("立即重试")}</button>
    </div>;
  }
  if (!loaded && phase==="syncing") {
    const status = {
      lock: t("正在准备同步"),
      engine: t("正在启动本机数据库"),
      local: t("正在读取本机资料"),
      manifest: t("正在获取云端文件清单"),
      file: t("正在同步文件"),
      tables: t("正在同步表格"),
      writer: t("正在等待写入本机资料"),
      commit: t("正在保存到本机"),
    }[stage];
    return <div className="hint" data-stage={stage}>{status}
      {received > 0 && <div>{t("已接收 {n} 个文件", { n: received })}</div>}
    </div>;
  }
  if (!migration && !deletion && !recovery && !conflicts && !copy && !manage) return null;
  return <div className="replica-status">
    {(migration || deletion) && <button type="button" className="btn ghost sm" onClick={() => void run()} title={error || text}>{text}</button>}
    {manage && <RecoveryDialog close={()=>setManage(false)}/>}
    {(recovery>0 || conflicts>0) && <button type="button" className="btn sm ghost" onClick={()=>setManage(true)}>
      {t("本机恢复稿")} ({recovery+conflicts})</button>}
    {recovery>0 && <button type="button" className="btn ghost sm" onClick={()=>void download(true,true)}>
      {t("导出已删除文件的本机恢复稿")} ({recovery})</button>}
    {migration && <button type="button" className="btn ghost sm" onClick={()=>void download(true)}>
      {t("备份本机资料")} ({pendingItems})</button>}
    {copy && <button type="button" className="btn ghost sm" onClick={()=>{toast(copy);useReplica.setState({copy:""});}}>
      {t("已另存冲突副本")}</button>}
    {deletion && <button type="button" className="btn ghost sm" onClick={()=>void synchronize(false,false,true).catch(()=>{})}>
      {t("取消删除并重新下载")}</button>}
    {conflicts>0 && <button type="button" className="btn ghost sm" onClick={()=>void download()}>
      {t("导出表格冲突版本")} ({conflicts})</button>}
  </div>;
}
