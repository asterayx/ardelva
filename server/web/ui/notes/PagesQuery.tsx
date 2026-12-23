// 笔记里的 ```pages 查询块：按类型、文件夹、标签、链接、属性、日期列出一批页面（列表 / 卡片 / 时间线 / 表格），点一篇打开它。
import { useMemo } from "react";
import { Files } from "lucide-react";
import { parsePageQuery, runPageQuery, type PageEntry } from "../../../src/notes/pages";
import type { PropValue } from "../../../src/notes/properties";
import { usePagesSync } from "../../lib/pages";
import { lang, locale, t as tr } from "../../lib/i18n";

const name = (p: PageEntry) => p.title || p.path.replace(/\.md$/i, "").split("/").pop()!;
const show = (v: PropValue | undefined) => (v === null || v === undefined ? "" : Array.isArray(v) ? v.join(tr("、")) : typeof v === "boolean" ? (v ? "✓" : "") : String(v));
const field = (p: PageEntry, k: string): PropValue | undefined =>
  k === "date" || k === "日期" ? p.date : k === "type" || k === "类型" ? p.type : k === "path" || k === "路径" ? p.path : k === "tags" || k === "标签" ? p.tags : p.props[k];

const dayLabel = (d: string) => {
  const t = new Date(d + "T00:00:00");
  if (isNaN(t.getTime())) return d;
  return lang === "zh" ? `${t.getFullYear()}年${t.getMonth() + 1}月${t.getDate()}日 周${"日一二三四五六"[t.getDay()]}` : t.toLocaleDateString(locale, { weekday: "short", year: "numeric", month: "short", day: "numeric" });
};

type PageProps={
  query: string;
  /// 查询块所在的页面（this）
  self: { path: string; props: Record<string, PropValue> } | null;
  onOpen: (target: string) => void;
};
export function PagesQueryView(props:PageProps){
  const { pages, today, exclude, loaded } = usePagesSync();
  return <PageResults {...props} {...{pages,today,exclude,loaded}}/>;
}
export function PageResults({query,self,onOpen,pages,today,exclude,loaded}:PageProps & {pages:PageEntry[];today:string;exclude:string[];loaded:boolean}) {
  const isTemplate = /\{\{[^{}]+\}\}/.test(query);
  const q = useMemo(() => parsePageQuery(query), [query]);
  const r = useMemo(() => runPageQuery(pages, q, { self, today, exclude }), [pages, q, self, today, exclude]);
  if (isTemplate) {
    return (
      <div className="todo-query pages-query">
        <div className="todo-query-head"><Files size={13} />{tr("页面")}</div>
        <div className="muted">{tr("模板占位查询，按此模板新建页面后将自动填入实际条件并显示结果")}</div>
      </div>
    );
  }
  const open = (p: PageEntry) => onOpen(p.path.replace(/\.md$/i, ""));
  const desc = [q.types.join(" / "), q.folders.map((f) => f + "/").join(" "), q.tags.map((t) => "#" + t).join(" "), q.links.length ? tr("链接到{list}", { list: q.links.map((l) => (/^this$/i.test(l) ? tr("这篇") : l)).join(tr("、")) }) : ""].filter(Boolean).join(" · ");
  const typeTag = (p: PageEntry) => p.type && !(q.types.length === 1) ? <span className="tag">{p.type}</span> : null;

  let body;
  if (!loaded) body = <div className="muted">{tr("正在载入…")}</div>;
  else if (!r.pages.length) body = <div className="muted">{tr("没有符合条件的页面")}</div>;
  else if (q.view === "cards") {
    body = (
      <div className="pq-cards">
        {r.pages.map((p) => (
          <button key={p.id} className="pq-card" onClick={() => open(p)}>
            <b>{name(p)}</b>
            {p.excerpt && <span className="pq-excerpt">{p.excerpt}</span>}
            <small>{p.date}{typeTag(p)}</small>
          </button>
        ))}
      </div>
    );
  } else if (q.view === "timeline") {
    const groups: { date: string; items: PageEntry[] }[] = [];
    for (const p of r.pages) {
      const g = groups[groups.length - 1];
      if (g && g.date === p.date) g.items.push(p); else groups.push({ date: p.date, items: [p] });
    }
    body = (
      <div className="pq-timeline">
        {groups.map((g) => (
          <div key={g.date} className="pq-day">
            <div className="pq-date">{dayLabel(g.date)}{g.date === today ? ` · ${tr("今天")}` : ""}</div>
            {g.items.map((p) => (
              <button key={p.id} className="pq-entry" onClick={() => open(p)}>
                <span className="pq-name">{name(p)}{typeTag(p)}</span>
                {p.excerpt && <span className="pq-excerpt">{p.excerpt}</span>}
              </button>
            ))}
          </div>
        ))}
      </div>
    );
  } else if (q.view === "table") {
    const cols = q.fields.length ? q.fields : ["date", ...(q.types.length === 1 ? [] : ["type"])];
    const head = (k: string) => (k === "date" ? tr("日期") : k === "type" ? tr("类型") : k);
    body = (
      <div className="pq-table-wrap">
        <table className="pq-table">
          <thead><tr><th>{tr("页面")}</th>{cols.map((c) => <th key={c}>{head(c)}</th>)}</tr></thead>
          <tbody>
            {r.pages.map((p) => (
              <tr key={p.id}>
                <td><a href="#" onClick={(e) => { e.preventDefault(); open(p); }}>{name(p)}</a></td>
                {cols.map((c) => <td key={c}>{show(field(p, c))}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  } else {
    body = (
      <div className="pq-list">
        {r.pages.map((p) => (
          <button key={p.id} className="pq-row" onClick={() => open(p)} title={p.path}>
            <span className="pq-name">{name(p)}</span>{typeTag(p)}
            <small>{p.date}</small>
          </button>
        ))}
      </div>
    );
  }

  return (
    <div className="todo-query pages-query">
      <div className="todo-query-head">
        <Files size={13} />{tr("页面")}<small>{desc}</small>
        <span className="spacer" />
        {loaded && <small>{r.total > r.pages.length ? tr("{total} 篇，显示前 {n} 篇", { total: r.total, n: r.pages.length }) : tr("{total} 篇", { total: r.total })}</small>}
      </div>
      {body}
      {r.errors.length > 0 && <div className="todo-err">{tr("看不懂的条件（已忽略）：{list}", { list: r.errors.join(tr("；")) })}</div>}
    </div>
  );
}
