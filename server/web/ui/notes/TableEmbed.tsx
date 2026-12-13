// 笔记里的 ```table 块：嵌入一张表格（或它的一个视图），只读，数据实时来自表格（src/tables/embed.ts 是写法）。
// 表格有变化（tables_changed）时重新取。点标题打开表格页，点关联打开对应的行或笔记（⌘/Ctrl + 点击）
import { useEffect, useState } from "react";
import { Table2 } from "lucide-react";
import { Tables, tableHost, useTablesVersion, type TableEmbedResult } from "../../lib/tables";
import { CellView } from "../TableCells";
import { errorText } from "../common";
import { t as tr } from "../../lib/i18n";

export interface EmbedSource {
  load(query: string): Promise<TableEmbedResult>;
  chart(query: string): Promise<import("../../lib/tables").ChartResult>;
  index(): Promise<import("../../../src/org/spaceTypes").FolderIndex>;
  subscribe(refresh: () => void): () => void;
  open(id: string): void;
}
export function useNetworkRevision(source?: EmbedSource) {
  const [revision, set] = useState(0);
  useEffect(() => source?.subscribe(() => set((r) => r + 1)), [source]);
  return revision;
}
export function TableEmbedView({ query, source }: { query: string; source?: EmbedSource }) {
  const revision = useNetworkRevision(source);
  const version = useTablesVersion((s) => (source ? 0 : s.list));
  const [data, setData] = useState<TableEmbedResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    if (source) setData(null);
    (source ? source.load(query) : Tables.embed(query))
      .then((r) => {
        if (live) {
          setData(r);
          setError(null);
        }
      })
      .catch((e) => {
        if (live) setError(errorText(e));
      });
    return () => {
      live = false;
    };
  }, [query, version, source, revision]);

  const href = data?.table
    ? `/tables/${data.table.id}${data.view ? `?view=${encodeURIComponent(data.view.id)}` : ""}`
    : "/tables";
  const numeric = (type: string) => type === "number" || type === "formula";
  return (
    <div className="todo-query dt-embed">
      <div className="todo-query-head">
        <Table2 size={13} />
        {data?.table?.name ?? tr("表格")}
        {data?.table && (
          <small>
            {data.view ? `${data.view.name} · ` : ""}
            {tr("共 {n} 行", { n: data.total })}
          </small>
        )}
        <span className="spacer" />
        <a
          href={source ? "#" : href}
          onClick={(e) => {
            e.preventDefault();
            if (source) {
              if (data?.table) source.open(data.table.id);
            } else tableHost.open(href);
          }}
        >
          {tr("打开表格")}
        </a>
      </div>
      {error ? (
        <div className="todo-err">{error}</div>
      ) : !data ? (
        <div className="muted">{tr("正在载入…")}</div>
      ) : !data.table ? null : data.rows.length === 0 ? (
        <div className="muted">{tr("没有符合条件的行")}</div>
      ) : (
        <div className="dt-embed-scroll">
          <table>
            <thead>
              <tr>
                {data.columns.map((c) => (
                  <th key={c.id} className={numeric(c.type) ? "num" : ""}>
                    {c.name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r) => (
                <tr key={r.id}>
                  {data.columns.map((c) => (
                    <td key={c.id} className={numeric(c.type) ? "num" : ""}>
                      {source && c.type === "relation" ? (
                        (r.links[c.id] ?? [])
                          .filter((x) => !x.missing)
                          .map((x) => x.title)
                          .join(", ")
                      ) : (
                        <CellView col={c} row={r} />
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {data && data.total > data.rows.length && (
        <div className="dt-embed-more">{tr("还有 {n} 行没显示", { n: data.total - data.rows.length })}</div>
      )}
      {data && data.errors.length > 0 && <div className="todo-err">{data.errors.join(tr("；"))}</div>}
    </div>
  );
}
