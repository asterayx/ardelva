import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Pencil, Plus, Trash2 } from "lucide-react";
import { useLocation } from "wouter";
import { t } from "../lib/i18n";
import { Tables, type TableMeta } from "../lib/tables";
import { Modal, errorText, toast, useConfirm, useContextMenu } from "./common";

export function SheetTabs({ current, sheets, refresh, status }: {
  current: TableMeta; sheets: TableMeta[]; refresh: (table: TableMeta) => void; status?: ReactNode;
}) {
  const [, navigate] = useLocation();
  const ctx = useContextMenu();
  const confirm = useConfirm();
  const active = useRef<HTMLButtonElement>(null);
  const [edit, setEdit] = useState<"new" | "rename">();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { active.current?.scrollIntoView({block:"nearest",inline:"nearest"}); }, [current.id,sheets.length]);
  const label = (s:TableMeta) => s.workbook?.sheet ?? "Sheet1";
  const begin = (mode:"new"|"rename") => {
    let n = sheets.length + 1;
    while (sheets.some(s=>label(s).toLowerCase() === "sheet"+n)) n++;
    setName(mode==="new" ? "Sheet"+n : label(current));
    setError(""); setEdit(mode);
  };
  const save = async () => {
    if (busy || !name.trim()) return;
    setError("");
    setBusy(true);
    try {
      if (edit==="new") {
        const added = await Tables.addSheet(current.id,name.trim());
        navigate("/tables/"+added.id);
      } else refresh(await Tables.renameSheet(current.id,name.trim()));
      setEdit(undefined);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const remove = async () => {
    const next = sheets.find(s=>s.id!==current.id);
    if (!next || !await confirm.ask(t("删除工作表「{name}」？",{name:label(current)}), {
      body:t("工作表会移入回收站，工作簿内的关联会保留。其他工作簿中指向它的关联列会删除，引用它的轻应用可能无法运行。"),
      confirm:t("删除"),danger:true
    })) return;
    try { await Tables.remove(current.id); navigate("/tables/"+next.id,{replace:true}); }
    catch(e) { toast(errorText(e)); }
  };
  return <>
    {ctx.node}{confirm.node}
    <nav className="sheet-bar" aria-label={t("工作表")}>
      <div className="sheet-strip">
        {sheets.map(s => s.id===current.id ?
          <button key={s.id} ref={active} aria-current="page" aria-haspopup="menu" onClick={e=>ctx.open(e.currentTarget,[
            {label:t("重命名工作表"),icon:Pencil,run:()=>begin("rename")},
            {label:t("删除工作表"),icon:Trash2,run:remove,danger:true,disabled:sheets.length<2},
          ])}><span>{label(current)}</span><ChevronDown size={15}/></button> :
          <button key={s.id} onClick={()=>navigate("/tables/"+s.id)}><span>{label(s)}</span></button>)}
      </div>
      <button className="icon-btn" title={t("新建工作表")} aria-label={t("新建工作表")} onClick={()=>begin("new")}><Plus size={18}/></button>
      {status}
    </nav>
    {edit && <Modal title={edit==="new"?t("新建工作表"):t("重命名工作表")} onClose={()=>{if(!busy)setEdit(undefined)}} actions={<>
      <button className="btn ghost" disabled={busy} onClick={()=>setEdit(undefined)}>{t("取消")}</button>
      <button className="btn primary" disabled={busy||!name.trim()} onClick={()=>void save()}>{edit==="new"?t("新建"):t("保存")}</button>
    </>}>
      <label className="field"><span>{t("名称")}</span><input className="input" autoFocus onFocus={e=>e.target.select()} value={name}
        onChange={e=>{setName(e.target.value);if(error)setError("");}} onKeyDown={e=>{if(e.key==="Enter"&&!e.nativeEvent.isComposing)void save()}}/></label>
      {error && <p role="alert" className="error-text">{error}</p>}
    </Modal>}
  </>;
}
