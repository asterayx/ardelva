import { useEffect, useState } from "react";
import type { Entry, Sheet } from "../../src/org/spaceTypes";
import { t } from "../lib/i18n";
import { api } from "../lib/api";
import { errorText } from "./common";

type Summary = {
  total: number | null;
  count: number;
  groups: { label: string; count: number; value: number | null }[];
};
export function TeamInsights({
  base,
  item,
  sheet,
  params,
}: {
  base: string;
  item: Entry;
  sheet: Sheet;
  params: { query: string; view: string };
}) {
  const numbers = sheet.fields.filter((f) => f.type === "number" || f.type === "formula");
  const [group, setGroup] = useState(sheet.fields.find((f) => f.type === "select")?.id ?? "");
  const [field, setField] = useState(numbers[0]?.id ?? "");
  const [fn, setFn] = useState(field ? "sum" : "count");
  const [summary, show] = useState<Summary>();
  const [answer, respond] = useState("");
  const [error, fail] = useState("");
  const [ask, analyze] = useState(false);
  const request = { query: params.query, view: params.view, group, field, fn };
  const key = JSON.stringify([request, sheet.cursor]);
  useEffect(() => {
    analyze(false);
    respond("");
    show(undefined);
    fail("");
    const c = new AbortController();
    api<Summary>("POST", base + "/summary/" + item.id, request, { signal: c.signal })
      .then((r) => {
        if (!c.signal.aborted) show(r);
      })
      .catch((e) => {
        if (!c.signal.aborted) fail(errorText(e));
      });
    return () => c.abort();
  }, [key]);
  useEffect(() => {
    if (!ask) return;
    const c = new AbortController();
    api<{ answer: string }>("POST", base + "/analyze/" + item.id, request, { signal: c.signal })
      .then((r) => {
        if (!c.signal.aborted) respond(r.answer);
      })
      .catch((e) => {
        if (!c.signal.aborted) {
          fail(errorText(e));
          analyze(false);
        }
      });
    return () => c.abort();
  }, [ask, key]);
  const max = Math.max(1, ...(summary?.groups.map((g) => Math.abs(Number(g.value))) ?? []));
  const fmt = (n: number | null) => (typeof n === "number" ? n.toLocaleString() : "—");
  const colName = numbers.find((f) => f.id === field)?.name;
  const metricLabel = fn === "count" || !colName
    ? (fn === "count" ? t("行数") : fn === "sum" ? t("合计") : fn === "avg" ? t("平均值") : fn === "min" ? t("最小值") : t("最大值"))
    : fn === "sum" ? t("{col}合计", { col: colName })
    : fn === "avg" ? t("{col}平均", { col: colName })
    : fn === "min" ? t("{col}最小", { col: colName })
    : t("{col}最大", { col: colName });
  return (
    <section className="team-card">
      <div className="team-line">
        <select
          className="select"
          aria-label={t("分组字段")}
          value={group}
          onChange={(e) => setGroup(e.target.value)}
        >
          <option value="">{t("不分组")}</option>
          {sheet.fields.map((f) => (
            <option value={f.id} key={f.id}>
              {f.name}
            </option>
          ))}
        </select>
        <select className="select" aria-label={t("汇总方式")} value={fn} onChange={(e) => setFn(e.target.value)}>
          <option value="count">{t("计数")}</option>
          {!!numbers.length && (
            <>
              <option value="sum">{t("合计")}</option>
              <option value="avg">{t("平均值")}</option>
              <option value="min">{t("最小值")}</option>
              <option value="max">{t("最大值")}</option>
            </>
          )}
        </select>
        {fn !== "count" && (
          <select
            className="select"
            aria-label={t("汇总字段")}
            value={field}
            onChange={(e) => setField(e.target.value)}
          >
            {numbers.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        )}
      </div>
      {summary && (
        <>
          <div className="team-line">
            <div className="team-insight-total">
              <small className="muted">{metricLabel}</small>
              <h2>{fmt(summary.total)}</h2>
            </div>
            <small>{t("共 {n} 行", { n: summary.count })}</small>
          </div>
          {group &&
            summary.groups.map((g) => (
              <div className="team-metric" key={g.label}>
                <span>{g.label || "—"}</span>
                <meter min={0} max={max} value={Math.abs(Number(g.value))} />
                <strong>{fmt(g.value)}</strong>
              </div>
            ))}
          <small>{t("仅将当前可见的汇总和分组标签发送给当前模型，分析结果仅自己可见。")}</small>
          <button
            className="btn"
            disabled={ask || !summary.count}
            onClick={() => {
              fail("");
              analyze(true);
            }}
          >
            {ask && !answer ? t("正在加载…") : t("分析汇总")}
          </button>
          {answer && <pre>{answer}</pre>}
        </>
      )}
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
    </section>
  );
}
