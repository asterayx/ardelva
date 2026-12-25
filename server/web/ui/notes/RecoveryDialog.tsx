import { useEffect, useState } from "react";
import { Modal, askConfirm, errorText, formatSize } from "../common";
import { recoveryItems, saveRecoveryCopy, type RecoveryItem } from "../../lib/personalSync";
import { t } from "../../lib/i18n";
import { saveBlob } from "../../lib/api";

export default function RecoveryDialog({close}:{close:()=>void}) {
  const [items,setItems]=useState<RecoveryItem[]>([]);
  const [index,select]=useState(0);
  const [preview,setPreview]=useState("");
  const [busy,setBusy]=useState(true);
  const [error,setError]=useState("");
  const [saved,setSaved]=useState("");
  const item=items[index];
  useEffect(()=>{
    let active=true;
    recoveryItems().then(rows=>{if(active)setItems(rows)}).catch(e=>{if(active)setError(errorText(e))})
      .finally(()=>{if(active)setBusy(false)});
    return ()=>{active=false};
  },[]);
  useEffect(()=>{
    let active=true;
    setPreview("");setSaved("");
    if(item && (item.conflict || /\.md$/i.test(item.name))) {
      void item.blob.slice(0,8192).text().then(value=>{
        if(active)setPreview(value+(item.blob.size>8192?"…":""));
      }).catch(e=>{if(active)setError(errorText(e))});
    }
    return ()=>{active=false};
  },[item]);
  async function act(remove:boolean) {
    if (!item || busy) return;
    if (remove && !(await askConfirm(t("永久删除这份本机恢复稿？此操作无法撤销。"), { confirm: t("删除"), danger: true }))) return;
    setBusy(true);setError("");
    try {
      if (remove) {
        const rows=await recoveryItems(item);
        setItems(rows);select(0);
        if (!rows.length) close();
      } else setSaved(await saveRecoveryCopy(item));
    } catch(e) {setError(errorText(e))}
    finally {setBusy(false)}
  }
  function download() {
    saveBlob(new Blob([item.blob], { type: "application/octet-stream" }), item.conflict ? item.name + ".json" : item.name.split("/").at(-1)!);
  }
  const title=t("本机恢复稿");
  return <Modal title={title} onClose={()=>{if(!busy)close()}} actions={<>
    {item && <button className="btn ghost danger" disabled={busy} onClick={()=>void act(true)}>{t("删除恢复稿")}</button>}
    <button className="btn ghost" onClick={close}>{t("关闭")}</button>
  </>}>
    {error && <p role="alert" className="error-text">{error}</p>}
    {item && <>
      <select className="input" aria-label={title} disabled={busy} value={index}
        onChange={e=>select(Number(e.target.value))}>
        {items.map((x,i)=><option key={x.key} value={i}>{i+1}. {x.conflict?t("表格冲突 · "):""}{x.name}</option>)}
      </select>
      <p className="hint">{formatSize(item.blob.size)} · {t("仅此设备")}</p>
      {preview && <pre className="recovery-preview">{preview}</pre>}
      {saved && <p role="status">{t("已在本机另存为 {name}", { name: saved })}</p>}
      <div className="modal-actions">
        <button className="btn" disabled={busy} onClick={download}>{t("下载")}</button>
        {!item.conflict && <button className="btn primary" disabled={busy||!!saved} onClick={()=>void act(false)}>
          {t("另存为新文件")}</button>}
      </div>
    </>}
  </Modal>;
}
