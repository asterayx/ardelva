import { TeamInput, AddColumn } from "./TeamColumns";
import { TeamInsights } from "./TeamInsights";
import { TeamCalendar } from "./TeamCalendar";
import { TYPE_ICON, CellView } from "./TableCells";
import { useEffect, useState, useRef } from "react";
import type { SpaceData, Entry, Field, Sheet } from "../../src/org/spaceTypes";
import type { Send } from "./TeamSpaces";
import { api, APIError } from "../lib/api";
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
type Props = {
  base: string;
  item: Entry;
  s: SpaceData;
  submit: Send;
  admin: boolean;
  editor: boolean;
  counter: number;
};
type PageOptions = { query: string; offset: number; sort: string; desc: boolean; view: string };
type Change =
  | Sheet
  | { unchanged: true; cursor: Sheet["cursor"] }
  | { delta: true; cursor: Sheet["cursor"]; rows: Sheet["rows"]; changes: Sheet["changes"] };
function reconcile(prev: Sheet | undefined, d: Change): Sheet {
  if ("unchanged" in d) return prev!;
  if (!("delta" in d)) return d;
  const updated = new Map(d.rows.map((r) => [r.id, r]));
  return {
    ...prev!,
    cursor: d.cursor,
    rows: prev!.rows.map((r) => updated.get(r.id) ?? r),
    changes: [...d.changes, ...prev!.changes].slice(0, 100),
  };
}
export function TeamSheet(props: Props) {
  const { base, item, s, counter } = props;
  const [page, show] = useState<Sheet>();
  const [params, change] = useState<PageOptions>({ query: "", offset: 0, sort: "", desc: false, view: "" });
  const [refresh, reload] = useState(0);
  const [error, fail] = useState("");
  const [loading, load] = useState(false);
  const [rev, remember] = useState("");
  const identity = [s.actor, s.role, s.version, item.rev].join(":");
  const last = useRef<{ page: Sheet; identity: string } | undefined>(undefined);
  useEffect(() => {
    const c = new AbortController();
    const prev = last.current?.identity === identity ? last.current.page : undefined;
    load(true);
    api<Change>("POST", base + "/page/" + item.id, { ...params, cursor: prev?.cursor }, { signal: c.signal })
      .then((r) => {
        if (c.signal.aborted) return;
        const next = reconcile(prev, r);
        last.current = { page: next, identity };
        show(next);
        remember(identity);
        fail("");
        if (!prev && next.view && !params.query) change({ ...params, query: next.view });
      })
      .catch((e) => {
        if (!c.signal.aborted) {
          fail(errorText(e));
          if (e instanceof APIError && [403, 404].includes(e.status)) {
            last.current = undefined;
            show(undefined);
          }
        }
      })
      .finally(() => {
        if (!c.signal.aborted) load(false);
      });
    return () => c.abort();
  }, [params, refresh, counter, identity]);
  const patch = (options: Partial<PageOptions>) => change((p) => ({ ...p, offset: 0, ...options }));
  const submit: Send = async (op, data) => {
    if (["columns", "addField", "view"].includes(op)) await props.submit(op, data);
    else await api("POST", base + "/" + op + "/" + item.id, data);
    if (op === "addRow")
      patch({ query: "", view: "", sort: "", offset: Math.floor((page?.total ?? 0) / 50) * 50 });
    reload((r) => r + 1);
  };
  return (
    <>
      {error && (
        <p className="error-text" role="alert">
          {error}{" "}
          <button className="btn sm" onClick={() => reload((r) => r + 1)}>
            {t("重试")}
          </button>
        </p>
      )}
      {page && rev === identity ? (
        <SheetEditor {...props} sheet={page} {...{ params, patch, loading, submit }} />
      ) : (
        !error && <small>{t("正在加载…")}</small>
      )}
    </>
  );
}
function SheetEditor({
  base,
  item,
  s,
  sheet,
  editor,
  admin,
  submit,
  params,
  patch,
  loading,
}: Props & { sheet: Sheet; params: PageOptions; patch: (p: Partial<PageOptions>) => void; loading: boolean }) {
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
  const [q, filter] = useState(params.query);
  useEffect(() => {
    if (q !== params.query) {
      const timer = setTimeout(() => patch({ query: q }), 300);
      return () => clearTimeout(timer);
    }
  }, [q, params.query]);
  const [remind, reminder] = useState(sheet.remind ?? "");
  const [approval, requires] = useState<Record<string, boolean>>(
    Object.fromEntries(sheet.fields.map((f) => [f.id, !!f.approval])),
  );
  const [own, toggle] = useState(sheet.ownOnly);
  const [access, setAccess] = useState<Record<string, Field["access"]>>(
    Object.fromEntries(sheet.fields.map((f) => [f.id, f.access])),
  );
  useEffect(() => {
    toggle(sheet.ownOnly);
    reminder(sheet.remind ?? "");
    requires(Object.fromEntries(sheet.fields.map((f) => [f.id, !!f.approval])));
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
  const rows = sheet.rows;
  const visibleFields = sheet.fields.filter(
    (f) => !sheet.views.find((v) => v.id === params.view)?.hidden.includes(f.id),
  );
  const cell = (r: Sheet["rows"][number], f: Field) => r.display?.[f.id] ?? r.cells[f.id];
  const editable = (f: Field) => editor && f.type !== "formula" && !f.reverse && (admin || f.access === "edit");
  const [layout, mode] = useState("grid");
  const [group, groupBy] = useState("");
  const groupField =
    visibleFields.find((f) => f.id === group) ??
    visibleFields.find((f) => (layout === "calendar" ? f.type === "date" : f.type === "select")) ??
    visibleFields[0];
  const groups = new Map<string, Sheet["rows"]>();
  if (groupField)
    for (const r of rows)
      if (!r.deleted) {
        const key = cell(r, groupField) || "—";
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push(r);
      }
  const edit = (r: Sheet["rows"][number], f: Field) =>
    setDraft({ row: r.id, field: f.id, value: r.cells[f.id] ?? "", version: r.versions[f.id] ?? 0 });
  const column = (id: string) => sheet.fields.find((f) => f.id === id)!;
  const who = (id: string) => s.people.find((p) => p.id === id)?.name ?? id;
  return (
    <section className="team-card">
      {node}
      <div className="team-line">
        <strong>{t("共 {n} 行", { n: sheet.total })}</strong>
        <div className="team-tabs">
          {[
            ["grid", t("表格")],
            ["board", t("看板")],
            ["calendar", t("日历")],
            ["stats", t("仪表盘")],
          ].map(([k, n]) => (
            <button
              key={k}
              aria-pressed={layout === k}
              onClick={() => {
                mode(k);
                groupBy("");
              }}
            >
              {n}
            </button>
          ))}
        </div>
      </div>
      <div className="team-line">
        {!!sheet.views.length && (
          <select
            className="select"
            value={params.view}
            aria-label={t("视图")}
            onChange={(e) => patch({ view: e.target.value })}
          >
            <option value="">{t("全部")}</option>
            {sheet.views.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </select>
        )}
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
      {admin && <AddColumn {...{ s, item, busy }} save={(field) => run("addField", { field, rev: item.rev })} />}
      {layout === "stats" ? (
        <TeamInsights {...{ base, item, sheet, params }} />
      ) : layout !== "grid" ? (
        <>
          <div className="team-line">
            <small>{t("按当前页分组")}</small>
            <select
              className="select"
              aria-label={t("分组字段")}
              value={groupField?.id ?? ""}
              onChange={(e) => groupBy(e.target.value)}
            >
              {visibleFields
                .filter((f) => layout !== "calendar" || f.type === "date")
                .map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
            </select>
          </div>
          {layout === "calendar" ? (
            groupField?.type !== "date" ? (
              <small>{t("请先添加日期字段")}</small>
            ) : (
              <TeamCalendar
                key={groupField.id}
                rows={rows}
                date={groupField}
                title={visibleFields[0]}
                editable={editable(groupField)}
                edit={(r) => edit(r, groupField)}
              />
            )
          ) : (
            <div className={"team-lanes " + layout}>
              {[...groups]
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([k, list]) => (
                  <div className="team-lane" key={k}>
                    <strong>
                      {k} · {list.length}
                    </strong>
                    {list.map((r) => (
                      <button
                        className="team-lane-row"
                        key={r.id}
                        disabled={!groupField || !editable(groupField)}
                        onClick={() => edit(r, groupField)}
                      >
                        {cell(r, visibleFields[0]) || "—"}
                        <small>{who(r.owner)}</small>
                      </button>
                    ))}
                  </div>
                ))}
            </div>
          )}
        </>
      ) : (
        <div className="team-table">
          <table>
            <thead>
              <tr>
                <th>{t("创建人")}</th>
                {visibleFields.map((f) => {
                  const Icon = TYPE_ICON[f.type];
                  return (
                    <th key={f.id}>
                      <button onClick={() => patch({ sort: f.id, desc: params.sort === f.id && !params.desc })}>
                        <Icon size={14} /> {f.name}
                        {params.sort === f.id ? (params.desc ? " ↓" : " ↑") : ""}
                        {f.approval ? " ◇" : ""}
                      </button>
                    </th>
                  );
                })}
                {admin && <th />}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={r.id}>
                  <td>{who(r.owner)}</td>
                  {visibleFields.map((f) => (
                    <td key={f.id}>
                      <button
                        aria-label={f.name + " " + (i + 1)}
                        disabled={!!r.deleted || !editable(f)}
                        className={f.format?.style === "percent" && Number(r.cells[f.id]) < 0.5 ? "team-low" : ""}
                        onClick={() => edit(r, f)}
                      >
                        {["select", "multi", "checkbox"].includes(f.type) ? (
                          <CellView
                            col={f}
                            row={{
                              id: r.id,
                              rev: 0,
                              seq: 0,
                              mtime: 0,
                              created: 0,
                              links: {},
                              values: {
                                [f.id]:
                                  f.type === "checkbox"
                                    ? r.cells[f.id] === "true"
                                    : f.type === "multi"
                                      ? JSON.parse(r.cells[f.id] || "[]")
                                      : (r.cells[f.id] ?? null),
                              },
                            }}
                          />
                        ) : (
                          cell(r, f) || "—"
                        )}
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
      )}
      {layout !== "stats" && sheet.total > sheet.limit && (
        <div className="team-line">
          <button
            className="btn sm"
            disabled={loading || !sheet.offset}
            onClick={() => patch({ offset: sheet.offset - sheet.limit })}
          >
            {t("上一页")}
          </button>
          <small>
            {sheet.offset + 1}–{sheet.offset + rows.length} / {sheet.total}
          </small>
          <button
            className="btn sm"
            disabled={loading || sheet.offset + sheet.limit >= sheet.total}
            onClick={() => patch({ offset: sheet.offset + sheet.limit })}
          >
            {t("下一页")}
          </button>
        </div>
      )}
      {!!sheet.pending.length && (
        <div className="team-card">
          <strong>{t("待审批")}</strong>
          {sheet.pending.map((p) => (
            <div className="team-line" key={p.id}>
              {who(p.author)} · {column(p.field).name} ·{" "}
              {rows.find((r) => r.id === p.rowId)?.cells[p.field] || "—"} → {p.value || "—"}
              {admin && (
                <>
                  <button className="btn sm" disabled={busy} onClick={() => run("acceptCell", { id: p.id })}>
                    {t("批准")}
                  </button>
                  <button className="btn sm" disabled={busy} onClick={() => run("rejectCell", { id: p.id })}>
                    {t("拒绝")}
                  </button>
                </>
              )}
            </div>
          ))}
        </div>
      )}
      {!rows.length && <small>{t("这里暂无内容")}</small>}
      {!draft && failure}
      {admin && (
        <details>
          <summary>{t("行列权限")}</summary>
          {sheet.fields.some((f) => f.type === "date") && (
            <label>
              {t("提前七天提醒记录创建人")}
              <select value={remind} className="select" onChange={(e) => reminder(e.target.value)}>
                <option value="">{t("关闭")}</option>
                {sheet.fields
                  .filter((f) => f.type === "date" && access[f.id] !== "hidden")
                  .map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
              </select>
            </label>
          )}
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
              {f.type !== "formula" && f.type !== "relation" && (
                <label>
                  <input
                    type="checkbox"
                    checked={!!approval[f.id]}
                    onChange={(e) => requires({ ...approval, [f.id]: e.target.checked })}
                  />{" "}
                  {t("修改需审批")}
                </label>
              )}
            </div>
          ))}
          <button
            className="btn"
            disabled={busy}
            onClick={() => run("columns", { ownOnly: own, access, approval, remind, rev: item.rev })}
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
      {draft && column(draft.field) && editable(column(draft.field)) && (
        <Modal title={column(draft.field)?.name ?? t("编辑")} onClose={() => setDraft(undefined)}>
          <div className="team-card">
            {draft.latest !== undefined && (
              <>
                <strong>{t("当前值")}</strong>
                <pre>{draft.latest || "—"}</pre>
                <small>{t("请核对后再覆盖当前值，取消将保留当前值。")}</small>
              </>
            )}
            <TeamInput
              base={base}
              field={column(draft.field)}
              value={draft.value}
              change={(value) => setDraft({ ...draft, value })}
            />
            {column(draft.field).approval && !admin && <small>{t("修改需审批")}</small>}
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
