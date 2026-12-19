import { useState, useEffect, useRef } from "react";
import { api } from "../lib/api";
import { errorText } from "./common";
import { t } from "../lib/i18n";
import type { Item } from "../../src/org/spaceTypes";

type Result = { space: string; name: string; item: Item };
export function TeamAssistant({
  base,
  item,
  row,
  field,
  hits,
}: {
  base: string;
  item?: Item;
  row?: string;
  field?: string;
  hits?: Result[];
}) {
  const [selected, choose] = useState<string[]>([]),
    [question, ask] = useState("");
  const [answer, show] = useState(""),
    [busy, wait] = useState(false),
    [error, fail] = useState("");
  const controller = useRef<AbortController | null>(null);
  const options = hits?.filter(
    (h) => h.item.kind === "note" || h.item.kind === "meeting" || (h.item.kind === "memory" && h.item.approved),
  );
  const sources = options
    ?.filter((h) => selected.includes(h.item.id))
    .map((h) => ({ space: h.space, id: h.item.id }));
  useEffect(() => {
    show("");
    fail("");
    wait(false);
    return () => controller.current?.abort();
  }, [base, item?.id, item?.rev, field, row, selected, question, hits]);
  const run = async (mode: string) => {
    const path = item
      ? base + "/synthesize/" + item.id
      : base + "/" + sources![0].space + "/synthesize/" + sources![0].id;
    const c = new AbortController();
    controller.current = c;
    wait(true);
    show("");
    fail("");
    try {
      const result = await api<{ answer: string }>(
        "POST",
        path,
        { mode, field, row, question, sources },
        { signal: c.signal },
      );
      if (!c.signal.aborted) show(result.answer);
    } catch (e) {
      if (!c.signal.aborted) fail(errorText(e));
    } finally {
      if (!c.signal.aborted) wait(false);
    }
  };
  if (!item && !options?.length) return null;
  return (
    <details className="team-assist">
      <summary>{item ? t("AI 协作助手") : t("跨空间问答")}</summary>
      <small>
        {item
          ? t("仅在点击后将最近 20 条可见记录或最近两个版本发送给当前模型，结果仅自己可见。")
          : t("勾选最多 5 篇有评论权限的资料，每篇前 3000 字将发送给当前模型，结果仅自己可见。")}
      </small>
      {item ? (
        <div className="team-line">
          {[
            ["log", t("总结记录")],
            ["open", t("未解决的建议")],
            ["todos", t("提取待办")],
            ...(item.rev > 1 && ["task", "note", "meeting"].includes(item.kind)
              ? [["diff", t("总结版本差异")]]
              : []),
          ].map(([mode, title]) => (
            <button className="btn sm" disabled={busy} key={mode} onClick={() => run(mode)}>
              {title}
            </button>
          ))}
        </div>
      ) : (
        <>
          {options?.map((h) => (
            <label key={h.item.id}>
              <input
                type="checkbox"
                checked={selected.includes(h.item.id)}
                disabled={selected.length >= 5 && !selected.includes(h.item.id)}
                onChange={(e) =>
                  choose(e.target.checked ? [...selected, h.item.id] : selected.filter((k) => k !== h.item.id))
                }
              />
              {h.name} · {h.item.title}
            </label>
          ))}
          <div className="team-line">
            <input
              className="input"
              maxLength={500}
              placeholder={t("针对所选资料提问")}
              value={question}
              onChange={(e) => ask(e.target.value)}
            />
            <button
              className="btn"
              disabled={busy || !question.trim() || !sources?.length}
              onClick={() => run("knowledge")}
            >
              {t("提问")}
            </button>
          </div>
        </>
      )}
      {busy && <small role="status">{t("正在加载…")}</small>}
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      {answer && <pre>{answer}</pre>}
    </details>
  );
}
