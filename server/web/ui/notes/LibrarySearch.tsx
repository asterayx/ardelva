import { useEffect, useState } from "react";
import { Link } from "wouter";
import { FileText, Table2 } from "lucide-react";
import { api } from "../../lib/api";
import { Tables, type TableMeta } from "../../lib/tables";
import { t } from "../../lib/i18n";
import { errorText } from "../common";

type Name = { id: string; space: string; room: string; filename: string; kind: string; tags?: string[] };
export function LibraryMatches({ query, org, noNotes }: { query: string; org?: string; noNotes?: boolean }) {
  const [items, set] = useState<Name[]>();
  const [tables, list] = useState<TableMeta[]>();
  const [error, fail] = useState<string | null>(null);
  const [attempt, retry] = useState(0);
  const [limit, more] = useState(50);
  useEffect(() => {
    const c = new AbortController();
    fail(null);
    if (org) {
      list(undefined);
      api<Name[]>("GET", "/o/" + org + "/spaces/names", undefined, { signal: c.signal })
        .then(rows => { if (!c.signal.aborted) set(rows); })
        .catch(e => { if (!c.signal.aborted) fail(errorText(e)); });
    } else {
      set(undefined);
      Tables.list().then(r => { if (!c.signal.aborted) list(r.tables); }).catch(e => { if (!c.signal.aborted) fail(errorText(e)); });
    }
    return () => c.abort();
  }, [org, attempt]);
  const q = query.toLowerCase().replace(/^#|^tag:/, "");
  const hits =
    items?.filter(
      (x) =>
        (x.room + "/" + x.filename).toLowerCase().includes(q) ||
        x.tags?.some((tag) => tag.toLowerCase().includes(q)),
    ) ?? [];
  const local = (tables ?? []).filter((x) => x.name.toLowerCase().includes(q));
  return (
    <div className="library-matches">
      {local.map((x) => (
        <Link className="tree-row" key={x.id} href={"/tables/" + x.id}>
          <Table2 size={15} />
          <span className="name">{x.name}</span>
        </Link>
      ))}
      {((items && !hits.length) || (noNotes && tables && !local.length)) && <p role="status" className="hint">{t("没有匹配的结果")}</p>}
      {hits.slice(0, limit).map((x) => (
        <Link
          key={x.id}
          className="tree-row"
          href={"/spaces?org=" + org + "&space=" + x.space + "&item=" + x.id}
        >
          {x.kind === "table" ? <Table2 size={15} /> : <FileText size={15} />}
          <span className="name">{x.filename}</span>
          <small>{x.room}</small>
        </Link>
      ))}
      {hits.length > limit && (
        <button className="more-rows" onClick={() => more(limit + 50)}>
          {t("显示更多（剩余 {n} 项）", { n: hits.length - limit })}
        </button>
      )}
      {error && (
        <div className="hint library-search-error" role="alert">
          <span>{org ? t("无法加载组织目录：{error}", { error }) : t("无法加载表格列表：{error}", { error })}</span>
          <button type="button" className="btn ghost sm" onClick={() => retry((n) => n + 1)}>{t("重试")}</button>
        </div>
      )}
    </div>
  );
}
