import { useEffect, useState } from "react";
import type { SpaceData, Entry, Field, Sheet } from "../../src/org/spaceTypes";
import type { Send } from "./TeamSpaces";
import { APIError } from "../lib/api";
import { Modal, errorText, formatTime, useConfirm } from "./common";
import { t } from "../lib/i18n";

type Draft = {
  row: string;
  field: string;
  value: string;
  version: number;
  latest?: string;
  latestVersion?: number;
};
export function TeamSheet({
  item,
  s,
  sheet,
  submit,
  admin,
  editor,
}: {
  item: Entry;
  s: SpaceData;
  sheet: Sheet;
  submit: Send;
  admin: boolean;
  editor: boolean;
}) {
  const [draft, setDraft] = useState<Draft>();
  useEffect(() => {
    if (
      draft &&
      (!editor ||
        !sheet.rows.some((r) => r.id === draft.row && !r.deleted) ||
        !sheet.fields.some((f) => f.id === draft.field && (admin || f.access === "edit")))
    )
      setDraft(undefined);
  }, [sheet, admin, editor, draft]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [q, filter] = useState(sheet.view || sheet.sharedView);
  const [own, toggle] = useState(sheet.ownOnly);
  const [access, setAccess] = useState<Record<string, Field["access"]>>(
    Object.fromEntries(sheet.fields.map((f) => [f.id, f.access])),
  );
  useEffect(() => {
    toggle(sheet.ownOnly);
    setAccess(Object.fromEntries(sheet.fields.map((f) => [f.id, f.access])));
  }, [item.rev, admin]);
  const { node, ask } = useConfirm();
  const run = async (op: string, data: object = {}) => {
    setError("");
    setBusy(true);
    try {
      await submit(op, data);
      setDraft(undefined);
    } catch (e) {
      if (draft && e instanceof APIError && e.conflict?.version !== undefined) {
        setDraft({ ...draft, latest: e.conflict.current, latestVersion: e.conflict.version });
      } else setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const failure = error && (
    <p className="error-text" role="alert">
      {error}
    </p>
  );
  const rows = sheet.rows.filter(
    (r) => !q || Object.values(r.cells).some((v) => v.toLowerCase().includes(q.toLowerCase())),
  );
  const column = (id: string) => sheet.fields.find((f) => f.id === id)!;
  const who = (id: string) => s.people.find((p) => p.id === id)?.name ?? id;
  return (
    <section className="team-card">
      {node}
      <div className="team-line">
        <input
          type="search"
          className="input"
          value={q}
          placeholder={t("筛选记录")}
          onChange={(e) => filter(e.target.value)}
        />
        <button className="btn sm" onClick={() => run("view", { query: q })}>
          {t("保存个人筛选")}
        </button>
        {admin && (
          <button className="btn sm" onClick={() => run("view", { query: q, shared: true, rev: item.rev })}>
            {t("设为共享筛选")}
          </button>
        )}
        {editor && (
          <button
            className="btn primary"
            disabled={busy}
            onClick={() => {
              filter("");
              void run("addRow");
            }}
          >
            {t("添加记录")}
          </button>
        )}
      </div>
      <div className="team-table">
        <table>
          <thead>
            <tr>
              <th>{t("创建人")}</th>
              {sheet.fields.map((f) => (
                <th key={f.id}>{f.name}</th>
              ))}
              {admin && <th />}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={r.id}>
                <td>{who(r.owner)}</td>
                {sheet.fields.map((f) => (
                  <td key={f.id}>
                    <button
                      aria-label={f.name + " " + (i + 1)}
                      disabled={!!r.deleted || !editor || (!admin && f.access !== "edit")}
                      onClick={() =>
                        setDraft({
                          row: r.id,
                          field: f.id,
                          value: r.cells[f.id] ?? "",
                          version: r.versions[f.id] ?? 0,
                        })
                      }
                    >
                      {r.cells[f.id] || "—"}
                    </button>
                  </td>
                ))}
                {admin && (
                  <td>
                    <button
                      className="btn sm"
                      disabled={busy}
                      onClick={async () => {
                        if (!r.deleted && !(await ask(t("删除记录"), { danger: true }))) return;
                        await run(r.deleted ? "restoreRow" : "deleteRow", {
                          row: r.id,
                          deleted: r.deleted,
                          rev: Math.max(0, ...Object.values(r.versions)),
                        });
                      }}
                    >
                      {r.deleted ? t("恢复") : t("删除")}
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!rows.length && <small>{t("这里暂无内容")}</small>}
      {!draft && failure}
      {admin && (
        <details>
          <summary>{t("行列权限")}</summary>
          <label>
            <input type="checkbox" checked={own} onChange={(e) => toggle(e.target.checked)} />{" "}
            {t("普通成员仅可查看自己创建的行")}
          </label>
          {sheet.fields.map((f) => (
            <div className="team-line" key={f.id}>
              {f.name}
              <select
                className="select"
                aria-label={f.name}
                value={access[f.id]}
                onChange={(e) => setAccess({ ...access, [f.id]: e.target.value as Field["access"] })}
              >
                <option value="edit">{t("可编辑")}</option>
                <option value="read">{t("只读")}</option>
                <option value="hidden">{t("仅管理员")}</option>
              </select>
            </div>
          ))}
          <button
            className="btn"
            disabled={busy}
            onClick={() => run("columns", { ownOnly: own, access, rev: item.rev })}
          >
            {t("保存权限")}
          </button>
        </details>
      )}
      <details>
        <summary>{t("修改记录")}</summary>
        {sheet.changes.map((c) => {
          const row = sheet.rows.find((r) => r.id === c.rowId);
          return (
            <div className="team-line" key={c.seq}>
              <small>
                {formatTime(c.created)} · {who(c.author)}
              </small>
              {column(c.field).name} · {c.old || "—"} → {c.value || "—"}
              {editor && row && !row.deleted && (admin || column(c.field).access === "edit") && (
                <button
                  className="btn sm"
                  onClick={() =>
                    setDraft({
                      row: row.id,
                      field: c.field,
                      value: c.old,
                      version: row.versions[c.field] ?? 0,
                      latest: row.cells[c.field] ?? "",
                      latestVersion: row.versions[c.field] ?? 0,
                    })
                  }
                >
                  {t("恢复")}
                </button>
              )}
            </div>
          );
        })}
      </details>
      {draft && (
        <Modal title={column(draft.field)?.name ?? t("编辑")} onClose={() => setDraft(undefined)}>
          <div className="team-card">
            {draft.latest !== undefined && (
              <>
                <strong>{t("当前值")}</strong>
                <pre>{draft.latest || "—"}</pre>
                <small>{t("请核对后再覆盖当前值，取消将保留当前值。")}</small>
              </>
            )}
            <textarea
              rows={4}
              className="textarea"
              aria-label={t("单元格内容")}
              autoFocus
              value={draft.value}
              onChange={(e) => setDraft({ ...draft, value: e.target.value })}
            />
            {failure}
            <div className="team-line">
              <button
                className="btn"
                onClick={() => {
                  setDraft(undefined);
                  setError("");
                }}
              >
                {t("取消")}
              </button>
              <button
                className="btn primary"
                disabled={busy}
                onClick={() =>
                  run("cell", {
                    row: draft.row,
                    field: draft.field,
                    value: draft.value,
                    version: draft.latestVersion ?? draft.version,
                  })
                }
              >
                {draft.latest === undefined ? t("保存") : t("确认覆盖")}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </section>
  );
}
