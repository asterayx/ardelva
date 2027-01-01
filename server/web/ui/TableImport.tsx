// 导入 CSV / Excel 前的预览：表头在哪一行、每列叫什么、什么类型、要不要；看着文件的前几行调整。
// 「让助理整理」请模型提一个方案（跳过标题行和合计行、起列名、选类型、去掉空列），用户看过、改过再导入。
// 方案只描述结构，服务器按方案确定地处理数据（src/tables/importPlan.ts）。
import { useMemo, useState } from "react";
import { Sparkles, Upload } from "lucide-react";
import { Tables, type ColumnType, type ImportPlan, type ImportPreview, type TableMeta } from "../lib/tables";
import { Modal, errorText,askConfirm } from "./common";
import { t } from "../lib/i18n";

const TYPES: ColumnType[] = ["text", "number", "date", "select", "multi", "checkbox", "url", "email", "phone", "rating", "progress"];
const typeName = (k: ColumnType): string => ({
  text: t("文本"), number: t("数字"), date: t("日期"), select: t("单选"), multi: t("多选"), checkbox: t("勾选"), relation: t("关联"), formula: t("公式"),
  url: t("链接"), email: t("邮箱"), phone: t("电话"), rating: t("评分"), progress: t("进度"), attachment: t("附件"),
  auto_number: t("自动编号"), created_time: t("创建时间"), updated_time: t("更新时间"), lookup: t("查找"), rollup: t("汇总"),
})[k] ?? k;

const SHOW = 10;

export function ImportDialog({ file, preview, onClose, onDone, assistant = true }: {
  file: File;
  preview: ImportPreview;
  onClose: () => void;
  onDone: (t: TableMeta & { importResult?:{changed:number;kept:number}; skippedCells?: number }, workbook?: ImportPreview["workbook"]) => void;
  /// 显示「让助理整理」
  assistant?: boolean;
}) {
  const book = preview.workbook;
  const [mode,setMode]=useState<"merge"|"copy"|"restore">("merge");
  const archive=preview.archive;
  const [linked, setLinked] = useState(!!book);
  const [plan, setPlan] = useState<ImportPlan>(preview.plan);
  const [busy, setBusy] = useState<"suggest" | "import" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const setCol = (source: number, patch: Partial<ImportPlan["columns"][number]>) =>
    setPlan((p) => ({ ...p, columns: p.columns.map((c) => (c.source === source ? { ...c, ...patch } : c)) }));

  const header = preview.sample.find((r) => r.index === plan.headerRow);
  // 表头下面的几行：标出会跳过的（和服务器的规则一样：空行、skipRows、某格正好是 skipWhen 里的文字）
  const body = useMemo(() => {
    const skip = new Set(plan.skipRows);
    const words = new Set(plan.skipWhen);
    // 表头下面的前几行，加上文件最后几行（合计行多在最后）
    const after = preview.sample.filter((r) => r.index > plan.headerRow);
    const head = after.slice(0, SHOW);
    const tail = after.slice(SHOW).slice(-5);
    return [...head, ...tail].map((r) => ({
      ...r,
      skipped: skip.has(r.index) || r.cells.every((c) => !c.trim()) || r.cells.some((c) => words.has(c.trim())),
    }));
  }, [preview.sample, plan.headerRow, plan.skipRows, plan.skipWhen]);
  const gap = (i: number) => i > 0 && body[i].index !== body[i - 1].index + 1;

  const suggest = async () => {
    setBusy("suggest");
    setError(null);
    try { setPlan(await Tables.suggestImport({ ...preview, plan })); } catch (e) { setError(errorText(e)); } finally { setBusy(null); }
  };
  const run = async () => {
    setBusy("import");
    setError(null);
    try {
      if(archive){
        if(mode==="restore"&&!await askConfirm(t("覆盖同一工作簿中的匹配记录和格式？本地修改会被替换。"),{danger:true})){setBusy(null);return}
        onDone(await Tables.importArchive(file,mode));
      }else if (linked) onDone(await Tables.importWorkbook(file,mode==="copy"), book);
      else onDone(await Tables.importPlan(file, plan,mode==="copy"));
    } catch (e) { setError(errorText(e)); setBusy(null); }
  };

  const kept = plan.columns.filter((c) => c.keep).length;
  const [editedCols, setEditedCols] = useState<Set<number>>(() => new Set());
  if(archive)return <Modal closeButton title={file.name} onClose={()=>{if(!busy)onClose()}} actions={<>
    <button className="btn ghost" disabled={!!busy} onClick={onClose}>{t("取消")}</button>
    <button className="btn primary" disabled={!!busy} onClick={run}>{busy?t("正在导入…"):t("导入")}</button>
  </>}>
    <p style={{overflowWrap:"anywhere"}}>{archive.names.join(" · ")} · {t("共 {n} 行",{n:archive.rows})}</p>
    <label className="field"><span>{t("导入方式")}</span>
      <select className="input" disabled={!!busy} value={mode} onChange={e=>setMode(e.target.value as typeof mode)}>
        <option value="merge">{t("合并，保留较新的本地修改")}</option>
        <option value="copy">{t("导入为独立副本")}</option>
        <option value="restore">{t("覆盖匹配记录和格式")}</option>
      </select>
    </label>
    <p className="hint">{t("合并和覆盖保留原轻应用绑定，副本不接管绑定。仅本地存在的记录会保留。")}</p>
    {error&&<p role="alert" className="error-text">{error}</p>}
  </Modal>;
  return (
    <Modal title={t("导入「{name}」", { name: file.name })} onClose={() => { if (busy !== "import") onClose(); }} actions={<>
      <button className="btn ghost" disabled={busy === "import"} onClick={onClose}>{t("取消")}</button>
      <button className="btn primary" disabled={!!busy || (!linked && (!kept || !plan.name.trim()))} onClick={() => void run()}><Upload size={15} />{busy === "import" ? t("正在导入…") : t("导入")}</button>
    </>}>
      <fieldset disabled={!!busy} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
      {/\.xlsx$/i.test(file.name)&&<>
        <p className="hint">{t("普通 Excel 按文件内容去重。外部另存的文件可能无法恢复原绑定和格式。")}</p>
        <label><input type="checkbox" checked={mode==="copy"} onChange={e=>setMode(e.target.checked?"copy":"merge")}/> {t("导入为独立副本")}</label>
      </>}
      {book && <>
        <label><input type="checkbox" checked={linked} onChange={e => setLinked(e.target.checked)} /> {t("导入全部可见工作表并关联数据")}</label>
        {linked ? <>
          <p style={{overflowWrap:"anywhere"}}>{book.sheets.join(" · ")}</p>
          <p className="hint">{t("非空工作表将导入同一个工作簿，首个非空行作为列名。整列查找包含新增行，固定范围只关联原有行。")}</p>
          <p>{t("可转换 {n} 个公式", { n: book.linked })}</p>
          {book.staticCells > 0 && <p role="alert">{t("{n} 个公式无法联动，将保留已保存的值或公式文本。", { n: book.staticCells })}</p>}
        </> : <p className="hint">{t("仅导入第一张非空可见工作表，不保留公式联动。")}</p>}
      </>}
      {!linked && <>
      <div className="dt-imp-top">
        <label className="field"><span>{t("表名")}</span><input className="input" value={plan.name} onChange={(e) => setPlan({ ...plan, name: e.target.value })} /></label>
        <label className="field"><span>{t("表头在")}</span>
          <select className="select" value={plan.headerRow} onChange={(e) => {
            const nextRow = Number(e.target.value);
            const rowCells = preview.sample.find((r) => r.index === nextRow)?.cells;
            setPlan({
              ...plan,
              headerRow: nextRow,
              skipRows: plan.skipRows.filter((x) => x > nextRow),
              columns: plan.columns.map((c) => {
                if (editedCols.has(c.source)) return c;
                const label = rowCells?.[c.source]?.trim();
                return { ...c, name: label || t("列 {n}", { n: c.source + 1 }) };
              }),
            });
          }}>
            {preview.sample.filter((r) => r.index < Math.min(10, preview.totalRows)).map((r) => <option key={r.index} value={r.index}>{t("第 {n} 行", { n: r.index + 1 })}</option>)}
          </select>
        </label>
        {assistant && <button className="btn" disabled={!!busy} onClick={() => void suggest()}><Sparkles size={15} />{busy === "suggest" ? t("助理正在看…") : t("让助理整理")}</button>}
      </div>
      {plan.note && <p className="dt-imp-note"><Sparkles size={13} />{plan.note}</p>}
      {(plan.skipWhen.length > 0 || plan.skipRows.length > 0) && (
        <p className="hint dt-imp-skip">
          {[plan.skipRows.length ? t("跳过第 {rows} 行", { rows: plan.skipRows.map((x) => x + 1).join(", ") }) : "", plan.skipWhen.length ? t("跳过含有「{words}」的行", { words: plan.skipWhen.join("」「") }) : ""].filter(Boolean).join(t("；"))}
          <button className="btn sm ghost" onClick={() => setPlan({ ...plan, skipRows: [], skipWhen: [] })}>{t("都不跳过")}</button>
        </p>
      )}
      <div className="dt-imp-scroll">
        <table className="dt-imp">
          <thead>
            <tr>
              <th className="dt-imp-n" />
              {plan.columns.map((c) => (
                <th key={c.source} className={c.keep ? "" : "off"}>
                  <div className="dt-imp-col">
                    <label className="dt-imp-keep" title={c.keep ? t("导入这一列") : t("不导入这一列")}>
                      <input type="checkbox" checked={c.keep} onChange={(e) => setCol(c.source, { keep: e.target.checked })} />
                      <small>{header?.cells[c.source] || t("（空）")}</small>
                    </label>
                    <input className="input sm" value={c.name} disabled={!c.keep} onChange={(e) => { setEditedCols((prev) => new Set(prev).add(c.source)); setCol(c.source, { name: e.target.value }); }} />
                    <select className="select sm" value={c.type} disabled={!c.keep} onChange={(e) => setCol(c.source, { type: e.target.value as ColumnType })}>
                      {TYPES.map((k) => <option key={k} value={k}>{typeName(k)}</option>)}
                    </select>
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {body.map((r, i) => (
              <tr key={r.index} className={`${r.skipped ? "skipped" : ""} ${gap(i) ? "gap" : ""}`} title={r.skipped ? t("这一行不导入") : undefined}>
                <td className="dt-imp-n">{r.index + 1}</td>
                {plan.columns.map((c) => <td key={c.source} className={c.keep ? "" : "off"}>{r.cells[c.source]}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="hint">{t("文件共 {n} 行，这里显示表头下面的前几行和最后几行。导入后还可以改列名、类型。", { n: preview.totalRows })}</p>
      </>}
      {error && <p className="error-text">{error}</p>}
      </fieldset>
    </Modal>
  );
}
