import { useState, useEffect } from "react";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { Tables, useTablesVersion } from "../lib/tables";
import type { ColumnType, TableMeta } from "../../src/tables/types";
import type { Entry, Field, Sheet, SpaceData } from "../../src/org/spaceTypes";
import { errorText } from "./common";

export function crmFields() {
  const amount = t("合同金额"),
    paid = t("已回款");
  return [
    { name: t("订单号"), type: "text" },
    ...[amount, paid].map((name) => ({ name, type: "number", format: { style: "currency", decimals: 2 } })),
    {
      name: t("未回款"),
      type: "formula",
      formula: "{" + amount + "}-{" + paid + "}",
      format: { style: "currency", decimals: 2 },
    },
    {
      name: t("回款率"),
      type: "formula",
      formula: "IF({" + amount + "}=0,0,{" + paid + "}/{" + amount + "})",
      format: { style: "percent", decimals: 1 },
    },
    { name: t("负责人"), type: "text" },
    { name: t("状态"), type: "select", choices: [t("待跟进"), t("进行中"), t("已完成")] },
    { name: t("截止日期"), type: "date" },
  ];
}
export function CopyTables({ base, saved }: { base: string; saved: (id: string) => void }) {
  const [catalog, set] = useState<{ tables: TableMeta[]; seq: number }>();
  const [ids, choose] = useState<string[]>([]);
  const version = useTablesVersion(s => s.list);
  const [requested, request] = useState(0);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!requested) return;
    let current = true;
    setLoading(true);
    Tables.list().then(next => {
      if (!current) return;
      set(next);
      choose(selected => selected.filter(id => next.tables.some(t => t.id === id)));
      fail("");
    }).catch(e => { if (current) fail(errorText(e)); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [requested, version]);
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const run = async (action: () => Promise<void>) => {
    fail("");
    setBusy(true);
    try {
      await action();
    } catch (e) {
      fail(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <details>
      <summary>{t("从个人表格复制")}</summary>
      <p className="hint">
        {t(
          "请勾选所有关联表。将复制所选表的全部记录、字段和视图，包括视图中隐藏的列。成员可阅读副本，后续独立编辑。",
        )}
      </p>
      <button
        className="btn sm"
        disabled={busy || loading}
        onClick={() => request(n => n + 1)}
      >
        {catalog ? t("刷新") : t("选择个人表格")}
      </button>
      {catalog && (
        <div className="team-card">
          {catalog.tables.map((m) => (
            <label key={m.id}>
              <input
                type="checkbox"
                checked={ids.includes(m.id)}
                disabled={busy}
                onChange={(e) => choose(e.target.checked ? [...ids, m.id] : ids.filter((id) => id !== m.id))}
              />{" "}
              {m.name} · {m.rows} × {m.columns.length}
            </label>
          ))}
          <button
            className="btn primary"
            disabled={busy || loading || !ids.length}
            onClick={() =>
              run(async () =>
                saved((await api<{ id: string }>("POST", base + "/copyTables", { seq: catalog.seq, ids })).id),
              )
            }
          >
            {t("确认复制到空间")}
          </button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </details>
  );
}
export function AddColumn({
  s,
  item,
  save,
  busy,
}: {
  s: SpaceData;
  item: Entry;
  save: (f: object) => Promise<void>;
  busy: boolean;
}) {
  const [type, kind] = useState<ColumnType>("text"),
    [name, label] = useState(""),
    [extra, value] = useState(""),
    [format, style] = useState("plain");
  const types = {
    text: t("文本"),
    number: t("数字"),
    date: t("日期"),
    checkbox: t("勾选"),
    select: t("单选"),
    multi: t("多选"),
    formula: t("公式"),
    relation: t("关联"),
  };
  return (
    <details>
      <summary>{t("添加字段")}</summary>
      <div className="team-line">
        <input
          className="input"
          placeholder={t("字段名称")}
          value={name}
          onChange={(e) => label(e.target.value)}
        />
        <select
          className="select"
          aria-label={t("字段类型")}
          value={type}
          onChange={(e) => {
            kind(e.target.value as ColumnType);
            value("");
          }}
        >
          {Object.entries(types).map(([k, v]) => (
            <option value={k} key={k}>
              {v}
            </option>
          ))}
        </select>
        {type === "relation" ? (
          <select
            className="select"
            aria-label={t("关联表")}
            value={extra}
            onChange={(e) => value(e.target.value)}
          >
            <option value="">{t("关联表")}</option>
            {s.items
              .filter((i) => i.kind === "table" && i.id !== item.id && !i.deleted)
              .map((i) => (
                <option value={i.id} key={i.id}>
                  {i.title}
                </option>
              ))}
          </select>
        ) : (
          ["multi", "select", "formula"].includes(type) && (
            <input
              className="input"
              placeholder={type === "formula" ? t("公式，例如 {数量} * {单价}") : t("选项，用逗号分隔")}
              value={extra}
              onChange={(e) => value(e.target.value)}
            />
          )
        )}
        {["formula", "number"].includes(type) && (
          <select className="select" value={format} aria-label={t("格式")} onChange={(e) => style(e.target.value)}>
            <option value="plain">{t("数字")}</option>
            <option value="currency">{t("金额")}</option>
            <option value="percent">{t("百分比")}</option>
          </select>
        )}
        <button
          className="btn sm"
          disabled={busy || !name.trim()}
          onClick={() =>
            save({
              name,
              type,
              formula: extra,
              choices: extra.split(/[,，]/),
              target: { table: extra },
              format: { style: format, decimals: format === "plain" ? undefined : 2 },
            })
          }
        >
          {t("添加字段")}
        </button>
      </div>
    </details>
  );
}
function RelationPicker({
  base,
  field,
  value,
  change,
}: {
  base: string;
  field: Field;
  value: string;
  change: (v: string) => void;
}) {
  const [query, set] = useState(""),
    [options, show] = useState<{ id: string; label: string }[]>([]),
    [error, fail] = useState("");
  const id = field.target && "table" in field.target ? field.target.table : "";
  useEffect(() => {
    const c = new AbortController();
    const timer = setTimeout(
      () =>
        api<Sheet>("POST", base + "/page/" + id, { query, limit: 100 }, { signal: c.signal })
          .then((page) => {
            if (c.signal.aborted) return;
            const first = page.fields[0]?.id;
            show(
              page.rows
                .filter((r) => !r.deleted)
                .map((r) => ({ id: r.id, label: r.display?.[first] || r.cells[first] || r.id })),
            );
            fail("");
          })
          .catch((e) => {
            if (!c.signal.aborted) fail(errorText(e));
          }),
      180,
    );
    return () => {
      clearTimeout(timer);
      c.abort();
    };
  }, [base, query, id]);
  const selected = decode(value);
  return (
    <>
      <input
        type="search"
        className="input"
        placeholder={t("筛选记录")}
        value={query}
        onChange={(e) => set(e.target.value)}
      />
      <div className="team-picks">
        {options.map((o) => (
          <label key={o.id}>
            <input
              type="checkbox"
              checked={selected.includes(o.id)}
              onChange={(e) =>
                change(
                  JSON.stringify(
                    e.target.checked
                      ? field.single
                        ? [o.id]
                        : [...selected, o.id]
                      : selected.filter((v) => v !== o.id),
                  ),
                )
              }
            />{" "}
            {o.label}
          </label>
        ))}
      </div>
      <button className="btn sm" onClick={() => change("")}>
        {t("清空")}
      </button>
      {error && <p role="alert">{error}</p>}
    </>
  );
}
function decode(v: string): string[] {
  try {
    return JSON.parse(v || "[]");
  } catch {
    return [];
  }
}
export function TeamInput({
  base,
  field,
  value,
  change,
  label: customLabel,
  autoFocus = true,
}: {
  base: string;
  field: Field;
  value: string;
  change: (v: string) => void;
  label?: string;
  autoFocus?: boolean;
}) {
  const label = customLabel ?? t("单元格内容");
  if (field.type === "relation") return <RelationPicker {...{ base, field, value, change }} />;
  if (field.type === "select")
    return (
      <select aria-label={label} className="select" value={value} onChange={(e) => change(e.target.value)}>
        <option value="">—</option>
        {field.choices?.map((c) => (
          <option key={c.name}>{c.name}</option>
        ))}
      </select>
    );
  if (field.type === "multi")
    return (
      <div className="team-picks">
        {field.choices?.map((c) => (
          <label key={c.name}>
            <input
              type="checkbox"
              checked={decode(value).includes(c.name)}
              onChange={(e) =>
                change(
                  JSON.stringify(
                    e.target.checked ? [...decode(value), c.name] : decode(value).filter((x) => x !== c.name),
                  ),
                )
              }
            />{" "}
            {c.name}
          </label>
        ))}
      </div>
    );
  if (field.type === "checkbox")
    return (
      <label>
        <input type="checkbox" checked={value === "true"} onChange={(e) => change(String(e.target.checked))} />{" "}
        {field.name}
      </label>
    );
  if (field.type === "date" || field.type === "number")
    return (
      <input
        aria-label={label}
        className="input"
        type={field.type === "date" && field.time ? "datetime-local" : field.type}
        autoFocus={autoFocus}
        step="any"
        value={field.time ? value.replace(" ", "T") : value}
        onChange={(e) => change(field.time ? e.target.value.replace("T", " ") : e.target.value)}
      />
    );
  return (
    <textarea
      rows={customLabel ? 2 : 4}
      className="textarea"
      aria-label={label}
      autoFocus={autoFocus}
      value={value}
      onChange={(e) => change(e.target.value)}
    />
  );
}
