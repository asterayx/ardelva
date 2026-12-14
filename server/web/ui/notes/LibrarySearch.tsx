import { useEffect, useState } from "react";
import { Link } from "wouter";
import { FileText, Table2 } from "lucide-react";
import { api } from "../../lib/api";
import { Tables, type TableMeta } from "../../lib/tables";
import { t } from "../../lib/i18n";

type Name = { id: string; space: string; room: string; filename: string; kind: string; tags?: string[] };
export function LibraryMatches({ query, org }: { query: string; org?: string }) {
  const [items, set] = useState<Name[]>();
  const [tables, list] = useState<TableMeta[]>([]);
  const [error, fail] = useState(false);
  const [limit, more] = useState(50);
  useEffect(() => {
    const c = new AbortController();
    if (org) {
      api<Name[]>("GET", "/o/" + org + "/spaces/names", undefined, { signal: c.signal })
        .then(rows => { if (!c.signal.aborted) set(rows); })
        .catch(() => { if (!c.signal.aborted) fail(true); });
    } else {
      Tables.list().then(r => { if (!c.signal.aborted) list(r.tables); }).catch(() => {});
    }
    return () => c.abort();
  }, [org]);
  const q = query.toLowerCase().replace(/^#|^tag:/, "");
  const hits =
    items?.filter(
      (x) =>
        (x.room + "/" + x.filename).toLowerCase().includes(q) ||
        x.tags?.some((tag) => tag.toLowerCase().includes(q)),
    ) ?? [];
  const local = tables.filter((x) => x.name.toLowerCase().includes(q));
  return (
    <div className="library-matches">
      {local.map((x) => (
        <Link className="tree-row" key={x.id} href={"/tables/" + x.id}>
          <Table2 size={15} />
          <span className="name">{x.name}</span>
        </Link>
      ))}
      {items && !hits.length && <p className="hint">{t("没有匹配的结果")}</p>}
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
      {error && <p className="hint">{t("无法加载组织目录")}</p>}
    </div>
  );
}
