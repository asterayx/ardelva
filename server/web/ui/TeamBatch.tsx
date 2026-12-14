import { useState } from "react";
import type { Field, Sheet } from "../../src/org/spaceTypes";
import type { Send } from "./TeamSpaces";
import { Modal, errorText } from "./common";
import { t } from "../lib/i18n";

type Props = { sheet: Sheet; fields: Field[]; submit: Send; admin: boolean; close: () => void };
export function TeamBatch(props: Props) {
  // Pin the identities and versions the user saw, including across background refreshes.
  const [{ sheet, fields }] = useState(props);
  const [start, set] = useState("new"),
    [column, choose] = useState(0),
    [value, change] = useState("");
  const [busy, wait] = useState(false),
    [error, fail] = useState("");
  const cells = value
    .replace(/\r\n?/g, "\n")
    .replace(/\n$/, "")
    .split("\n",501)
    .map((line) => line.split("\t"));
  const append = start === "new",
    index = Number(start);
  const targets = sheet.rows.slice(index, index + cells.length);
  const width = cells.reduce((max,row)=>Math.max(max,row.length),0);
  const count = cells.reduce((n, r) => n + r.length, 0);
  const valid =
    !!value &&
    width + column <= fields.length &&
    cells.every((r) => r.length === width) &&
    (append
      ? cells.length <= 500 && fields.slice(column, column + width).every((f) => props.admin || !f.approval)
      : count <= 100 && targets.length === cells.length && targets.every((r) => !r.deleted));
  const save = async () => {
    if (busy || !valid) return;
    wait(true);
    fail("");
    try {
      if (append)
        await props.submit("append", {
          rows: cells.map((r) => Object.fromEntries(r.map((v, j) => [fields[column + j].id, v]))),
        });
      else
        await props.submit("batch", {
          edits: cells.flatMap((r, i) =>
            r.map((value, j) => {
              const field = fields[column + j].id;
              return { row: targets[i].id, field, value, version: targets[i].versions[field] ?? 0 };
            }),
          ),
        });
      props.close();
    } catch (e) {
      fail(errorText(e));
    } finally {
      wait(false);
    }
  };
  return (
    <Modal protect title={t("批量粘贴")} onClose={()=>{if(!busy)props.close()}} actions={<>
      <button className="btn ghost" disabled={busy} onClick={props.close}>{t("取消")}</button>
      <button className="btn primary" disabled={busy || !valid} onClick={save}>
        {append ? t("批量新增") : t("确认覆盖")}
      </button>
    </>}>
      <div className="modal-scroll sheet-cell-editor">
        <small>
          {t("粘贴制表符分隔的数据。按可编辑列依次填写，跳过公式和关联列。新增最多 500 行，覆盖最多 100 格。")}
        </small>
        <div className="team-line">
          <select aria-label={t("起始行")} className="select" value={start} onChange={(e) => set(e.target.value)}>
            <option value="new">{t("批量新增")}</option>
            {sheet.rows.map((r, i) => (
              <option key={r.id} disabled={!!r.deleted} value={i}>
                #{sheet.offset + i + 1} · {(r.cells[fields[0].id] ?? "").slice(0, 30)}
              </option>
            ))}
          </select>
          <select aria-label={t("起始列")} className="select" value={column} onChange={(e) => choose(+e.target.value)}>
            {fields.map((f, i) => (
              <option key={f.id} value={i}>
                {f.name}
              </option>
            ))}
          </select>
        </div>
        <textarea
          className="textarea"
          rows={6}
          maxLength={300000}
          placeholder={t("粘贴表格数据")}
          value={value}
          onChange={(e) => change(e.target.value)}
        />
        <small>
          {!value?0:cells.length>500?"500+":cells.length} × {!value?0:width} ·{" "}
          {fields
            .slice(column, column + width)
            .map((f) => f.name + (f.approval && !props.admin ? " ◇" : ""))
            .join(" / ")}
        </small>
        {!valid && !!value && <small>{t("请检查行列范围、审批限制和数据量")}</small>}
        {error && (
          <div role="alert" className="error-text">
            {error}
          </div>
        )}
      </div>
    </Modal>
  );
}
