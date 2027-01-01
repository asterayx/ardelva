import { useState, useLayoutEffect, useMemo, useRef } from "react";
import type { Sheet } from "../../src/org/spaceTypes";
import { toCSV } from "../../src/tables/csv";
import { TableGrid, useGridDensity } from "./TableGrid";
import { t } from "../lib/i18n";

type Condition = { column: string; op: string; value: string };
export type AnalysisPage = {
  query: string;
  offset: number;
  sort: string;
  desc: boolean;
  view: string;
  filters?: Condition[];
  after?: unknown;
};

export function AnalyticsSheet({
  sheet,
  params,
  patch,
  loading,
  invalidFilter,
}: {
  sheet: Sheet;
  params: AnalysisPage;
  patch: (change: Partial<AnalysisPage>) => void;
  loading: boolean;
  invalidFilter: boolean;
}) {
  const density = useGridDensity();
  const [widths, resize] = useState<Record<string, number>>({});
  const [search, setSearch] = useState(params.query);
  const [conditions, setConditions] = useState<Condition[]>(params.filters ?? []);
  const { fields, rows, offset, limit, total } = sheet;
  const viewport = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (viewport.current) viewport.current.scrollTop = 0;
  }, [offset]);
  const body = useMemo(
    () =>
      rows.map((r, i) => (
        <tr key={i}>
          <td>{r.id}</td>
          {fields.map((f) => (
            <td key={f.id} title={r.cells[f.id]}>
              {r.cells[f.id]}
            </td>
          ))}
        </tr>
      )),
    [fields, rows],
  );
  const pages = Math.ceil(total / limit);
  const update = (index: number, values: Partial<Condition>) =>
    setConditions((old) => old.map((c, i) => (i === index ? { ...c, ...values } : c)));
  const download = () => {
    const csv = toCSV([fields.map((f) => f.name), ...rows.map((r) => fields.map((f) => r.cells[f.id]))]);
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    link.download = sheet.analytics!.revision.slice(0, 12) + "-" + (offset + 1) + ".csv";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  };
  return (
    <section className="network-grid" aria-busy={loading}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          patch({ query: search, filters: conditions });
        }}
      >
        <div className="team-line">
          {fields.some((c) => c.type === "text") && (
            <input
              type="search"
              className="input"
              placeholder={t("搜索")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          )}
          <button
            type="button"
            className="btn sm"
            disabled={!fields.length || conditions.length >= 10}
            onClick={() => setConditions([...conditions, { column: fields[0].id, op: "eq", value: "" }])}
          >
            + {t("筛选")}
          </button>
          <button className="btn sm" disabled={loading}>
            {t("应用")}
          </button>
          <button className="btn sm" type="button" disabled={loading || invalidFilter || !rows.length} onClick={download}>
            {t("导出当前页 CSV")}
          </button>
          {density.control}
        </div>
        {conditions.map((f, i) => (
          <div className="team-line" key={i}>
            <select
              value={f.column}
              aria-label={t("字段")}
              onChange={(e) => update(i, { column: e.target.value, op: "eq", value: "" })}
            >
              {fields.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            <select value={f.op} aria-label={t("筛选")} onChange={(e) => update(i, { op: e.target.value })}>
              {Object.entries({
                eq: "=",
                ne: "≠",
                gt: ">",
                gte: "≥",
                lt: "<",
                lte: "≤",
                ...(fields.some((c) => c.id === f.column && c.type === "text")
                  ? { contains: t("包含") }
                  : {}),
                empty: t("为空"),
                not_empty: t("不为空"),
              }).map(([op, label]) => (
                <option key={op} value={op}>
                  {label}
                </option>
              ))}
            </select>
            {!f.op.endsWith("empty") && (
              <input
                required
                className="input"
                value={f.value}
                onChange={(e) => update(i, { value: e.target.value })}
              />
            )}
            <button
              type="button"
              aria-label={t("删除")}
              onClick={() => setConditions(conditions.filter((_, j) => j !== i))}
            >
              ×
            </button>
          </div>
        ))}
      </form>
      <small title={sheet.analytics!.revision}>
        {t("只读快照")} · {sheet.analytics!.revision.slice(0, 12)} · {sheet.analytics!.source}
      </small>
      <div
        inert={invalidFilter}
        className="team-table"
        ref={viewport}
        data-density={density.mode}
        style={{ "--dt-height": density.height + "px" } as React.CSSProperties}
      >
        <TableGrid
          columns={fields}
          rows={rows}
          indexWidth={90}
          endWidth={0}
          indexHeader={<th>#</th>}
          view={{
            id: "",
            name: "",
            hidden: [],
            filters: [],
            sorts: params.sort ? [{ column: params.sort, desc: params.desc }] : [],
            widths,
          }}
          onResize={(id, w) => resize((old) => ({ ...old, [id]: w }))}
          onColumnMenu={(_, f) => patch({ sort: f.id, desc: params.sort === f.id && !params.desc })}
          body={body}
          row={() => null}
        />
      </div>
      <div className="team-line" inert={invalidFilter}>
        <button
          className="btn sm"
          disabled={loading || !offset}
          onClick={() => patch({ offset: Math.max(0, offset - limit) })}
        >
          {t("上一页")}
        </button>
        <input
          className="input team-jump"
          type="number"
          aria-label={t("跳至页码")}
          min={1}
          max={pages}
          key={offset}
          defaultValue={offset / limit + 1}
          onKeyDown={(e) => {
            if (e.key === "Enter" && e.currentTarget.validity.valid && e.currentTarget.value)
              patch({ offset: (Number(e.currentTarget.value) - 1) * limit });
          }}
        />
        <small>
          {rows.length ? offset + 1 : 0}–{offset + rows.length} / {total}
        </small>
        <button
          className="btn sm"
          disabled={loading || offset + limit >= total}
          onClick={() => patch({ offset: offset + limit, after: sheet.analytics!.after })}
        >
          {t("下一页")}
        </button>
      </div>
    </section>
  );
}
