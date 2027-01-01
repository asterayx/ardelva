import { formatNumber } from "../../src/tables/engine";
import { TeamAssistant } from "./TeamAssistant";
import { useState, useEffect } from "react";
import { History, X } from "lucide-react";
import { api } from "../lib/api";
import { Modal, formatTime, errorText, askConfirm, typingTarget } from "./common";
import { t } from "../lib/i18n";
import { diffLines } from "../../src/notes/merge";
import type { Activity, Entry, SpaceData, Field, RecordData } from "../../src/org/spaceTypes";
type Props = { visible?:boolean; onClose?:()=>void; compact?:boolean; beforeOpen?:()=>Promise<boolean>; s: SpaceData; item: Entry; base: string; row?: RecordData; fields?: Field[] };
export function TeamActivity(props: Props) {
  const [open, set] = useState(false);
  useEffect(()=>{if(props.visible)set(true)},[props.visible]);
  const close=()=>{set(false);props.onClose?.()};
  const launch=async()=>{if(!props.beforeOpen||await props.beforeOpen())set(true)};
  useEffect(() => {
    if (props.row) return;
    const key = (e: KeyboardEvent) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        e.shiftKey &&
        e.key.toLowerCase() === "e" &&
        !typingTarget(e) &&
        !document.querySelector("[role=dialog]")
      ) {
        e.preventDefault();
        void launch();
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [props.row,props.beforeOpen]);
  return (
    <>
      <button
        className={props.compact?"icon-btn":"btn sm"}
        title={t("协作记录")}
        aria-label={props.row ? t("行记录") : t("协作记录")}
        onClick={launch}
      >
        <History size={15} />
        {!props.row && !props.compact && t("协作记录")}
      </button>
      {open && (
        <Modal protect title={props.row ? t("行记录") : t("协作记录")} onClose={close}>
          <Timeline {...props} close={close} />
        </Modal>
      )}
    </>
  );
}
function Timeline({ s, item, base, row, fields, close }: Props & { close: () => void }) {
  const canReview = s.role !== "reader" && item.documentRole !== "commenter";
  const [pinned, pin] = useState({ rev: item.rev, tableVersion: item.tableVersion, versions: row?.versions });
  const [query, filter] = useState({ field: "", author: "", action: "", open: false, since: 0, offset: 0 });
  const [data, set] = useState<{ events: Activity[]; more: boolean }>();
  const [error, fail] = useState(""),
    [busy, wait] = useState(false);
  const [text, write] = useState(""),
    [mention, tag] = useState(""),
    [reply, respond] = useState<Activity>();
  const [diff, show] = useState<{ id: string; lines: string }>();
  const [refresh, reload] = useState(0);
  const who = (id: string) => s.people.find((p) => p.id === id)?.name ?? id;
  const title: Record<string, string> = {
    version: t("历史版本"),
    review: t("评论"),
    agree: t("同意"),
    change: t("建议修改"),
    resolved: t("已解决"),
    cell: t("修改记录"),
    comment: t("讨论"),
    acceptCell: t("批准"),
    rejectCell: t("拒绝"),
    task: t("任务"),
    rename: t("重命名"),
    append: t("批量新增"),
    delete: t("移入回收站"),
    restore: t("恢复"),
    approve: t("批准记忆"),
    handover: t("移交记录"),
    propose: t("待审批"),
    reopen: t("重新打开"),
    addRow: t("添加记录"),
    deleteRow: t("删除记录"),
    restoreRow: t("恢复记录"),
  };
  const target = { row: row?.id, field: query.field };
  const update = (p: Partial<typeof query>) => {
    set(undefined);
    filter({ ...query, offset: 0, ...p });
  };
  useEffect(() => {
    const c = new AbortController();
    fail("");
    api<{ events: Activity[]; more: boolean }>(
      "POST",
      base + "/activity/" + item.id,
      { ...query, ...target },
      { signal: c.signal },
    )
      .then((d) => {
        if (!c.signal.aborted) set(d);
      })
      .catch((e) => {
        if (!c.signal.aborted) {
          set(undefined);
          fail(errorText(e));
        }
      });
    return () => c.abort();
  }, [query, refresh, item.rev, item.modified, item.tableVersion, s.version, row]);
  const act = async (fn: () => Promise<void>) => {
    wait(true);
    fail("");
    try {
      await fn();
    } catch (e) {
      fail(errorText(e));
    } finally {
      wait(false);
    }
  };
  const post = (action: string, r?: Activity) =>
    act(async () => {
      await api("POST", base + (r ? "/resolveReview/" : "/review/") + item.id, {
        ...target,
        field: r?.field ?? reply?.field ?? query.field,
        action,
        text,
        mention,
        reply: r?.id ?? reply?.id,
        ...pinned,
        version: pinned.versions?.[reply?.field ?? query.field] ?? 0,
      });
      if (!r) {
        write("");
        respond(undefined);
        tag("");
      }
      if (r) update({});
      else update({ action: "", open: false, author: "" });
    });
  const compare = (e: Activity) =>
    act(async () => {
      if (diff?.id === e.id) {
        show(undefined);
        return;
      }
      const res = await api<{ text: string; previousRev?: number | null; previousText?: string }>(
        "GET",
        base + "/version/" + item.id + "/" + e.rev + "?previous=1",
      );
      const a = (res.previousText ?? "").split("\n"),
        b = res.text.split("\n");
      show({
        id: e.id,
        lines:
          diffLines(a, b)
            .flatMap((h) => [...a.slice(h.start, h.end).map((x) => "− " + x), ...h.lines.map((x) => "+ " + x)])
            .join("\n") || "—",
      });
    });
  const body = (e: Activity) => {
    const field = fields?.find(f => f.id === e.field);
    const display = (v: string) => !v ? "—" : field?.type === "number" && Number.isFinite(Number(v))
      ? formatNumber(Number(v), field.format) : v;
    try {
      if (["cell", "rename"].includes(e.action)) {
        const parsed = JSON.parse(e.body);
        if (Array.isArray(parsed)) return parsed.map(display).join(" → ");
      }
      if (["acceptCell", "rejectCell", "propose"].includes(e.action)) {
        const [author, value, reason] = JSON.parse(e.body);
        return [who(author), display(value), reason].filter(Boolean).join(" · ");
      }
      if (e.action === "handover") {
        const [from, to, n] = JSON.parse(e.body);
        return who(from) + " → " + who(to) + " · " + t("共 {n} 行", { n });
      }
      if (e.action === "task") {
        const [a, b, date, done] = JSON.parse(e.body);
        return [who(a) + " → " + who(b), date, done ? t("已完成") : t("待办")].join(" · ");
      }
    } catch { /* 数据格式异常时回退显示原文，不崩溃 */ }
    return e.body;
  };
  const members = s.people.map((p) => (
    <option key={p.id} value={p.id}>
      {p.name}
    </option>
  ));
  return (
    <section className="team-card team-log">
      <button className="btn ghost log-close" aria-label={t("关闭")} onClick={async () => { if (!text || await askConfirm(t("放弃未保存的修改？"), { confirm: t("放弃"), danger: true })) close(); }}>
        <X size={17} />
      </button>
      <strong>
        {item.title} {row && " · " + (row.cells[fields?.[0]?.id ?? ""] || row.id.slice(0, 8))}
      </strong>
      {row&&<small>{t("行归属")} · {who(row.owner)}</small>}
      {row && (
        <select
          className="select"
          disabled={!!reply || !!text}
          value={query.field}
          onChange={(e) => update({ field: e.target.value })}
        >
          <option value="">{t("整行")}</option>
          {fields
            ?.filter((f) => !f.reverse && f.type !== "formula" && f.type !== "relation")
            .map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
        </select>
      )}
      {canReview && (
        <div className="team-compose">
          {(pinned.rev !== item.rev ||
            (!row && pinned.tableVersion !== item.tableVersion) ||
            JSON.stringify(pinned.versions) !== JSON.stringify(row?.versions)) && (
            <button
              className="btn"
              onClick={() => pin({ rev: item.rev, tableVersion: item.tableVersion, versions: row?.versions })}
            >
              {t("已核对，以此版本为基准")}
            </button>
          )}
          {reply && (
            <button className="btn sm" onClick={() => respond(undefined)}>
              {t("回复")} {who(reply.author)} · {reply.body.slice(0, 45)} ×
            </button>
          )}
          <textarea
            className="input"
            maxLength={4000}
            placeholder={t("填写评审意见")}
            value={text}
            onChange={(e) => write(e.target.value)}
          />
          <div className="team-line">
            <select
              className="select"
              aria-label={t("提及成员")}
              value={mention}
              onChange={(e) => tag(e.target.value)}
            >
              <option value="">@</option>
              {members}
            </select>
            {["review", "change", "agree"].map((k) => (
              <button
                className={"btn sm " + (k === "agree" ? "primary" : "")}
                key={k}
                disabled={busy || !data || (k !== "agree" && !text.trim())}
                onClick={() => post(k)}
              >
                {title[k]}
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="team-line log-filters">
        <select
          aria-label={t("全部成员")}
          className="select"
          value={query.author}
          onChange={(e) => update({ author: e.target.value })}
        >
          <option value="">{t("全部成员")}</option>
          {members}
        </select>
        <select
          className="select"
          aria-label={t("全部操作")}
          value={query.open ? "pending-change" : query.action}
          onChange={(e) => {
            const open = e.target.value === "pending-change";
            update({ action: open ? "change" : e.target.value, open });
          }}
        >
          <option value="">{t("全部操作")}</option>
          <option value="pending-change">{t("待处理的修改建议")}</option>
          {Object.entries(title).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        <select
          className="select"
          aria-label={t("全部时间")}
          onChange={(e) =>
            update({ since: Number(e.target.value) ? Date.now() - Number(e.target.value) * 86400000 : 0 })
          }
        >
          <option value="0">{t("全部时间")}</option>
          <option value="7">{t("近 7 天")}</option>
          <option value="30">{t("近 30 天")}</option>
        </select>
        <button className="btn sm" onClick={() => reload(refresh + 1)}>
          {t("刷新")}
        </button>
      </div>
      {error && (
        <div role="alert" className="error-text">
          {error}
        </div>
      )}
      {!data && !error && t("正在加载…")}
      {data && !data.events.length && <small>{t("这里暂无内容")}</small>}
      {s.role !== "reader" && (item.kind !== "memory" || item.approved) && (
        <TeamAssistant
          key={refresh + ":" + s.version + ":" + item.modified + ":" + item.tableVersion}
          {...{ base, item, ...target }}
        />
      )}
      <div className="team-track">
        {data?.events.map((e) => (
          <article key={e.id} data-action={e.action}>
            <div className="team-line">
              <b>{who(e.author)}</b>
              <small>{formatTime(e.created)}</small>
            </div>
            <div className="team-line">
              <strong>{title[e.action]}</strong>
              {e.target && !row && <small>{e.rowName || "#" + e.target.slice(0, 8)}</small>}
              {e.column}
              {!!e.rev && <small>v{e.rev}</small>}
              {e.stale && <small>{t("旧版本")}</small>}
              {!!e.resolved && <small>{t("已解决")}</small>}
            </div>
            {e.reply && (
              <small>
                ↳ {data.events.find((p) => p.id === e.reply)?.body.slice(0, 80) || e.reply.slice(0, 8)}
              </small>
            )}
            <p>
              {e.mention && "@" + who(e.mention) + " "}
              {body(e)}
            </p>
            {e.action === "version" && e.rev > 1 && (
              <button className="btn sm" disabled={busy} onClick={() => compare(e)}>
                {t("查看变更")}
              </button>
            )}
            {diff?.id === e.id && <pre>{diff.lines}</pre>}
            {(!e.target || row) && ["review", "agree", "change"].includes(e.action) && canReview && (
              <div className="team-line">
                <button
                  className="btn sm"
                  onClick={() => {
                    respond(e);
                    document.querySelector<HTMLTextAreaElement>(".team-compose textarea")?.focus();
                  }}
                >
                  {t("回复")}
                </button>
                {!e.resolved && (e.author === s.actor || s.role !== "commenter") && (
                  <button className="btn sm" disabled={busy} onClick={() => post("resolved", e)}>
                    {t("标记已解决")}
                  </button>
                )}
              </div>
            )}
          </article>
        ))}
      </div>
      <div className="team-line">
        {query.offset > 0 && (
          <button className="btn" onClick={() => update({ offset: query.offset - 50 })}>
            {t("上一页")}
          </button>
        )}
        {data?.more && (
          <button className="btn" onClick={() => update({ offset: query.offset + 50 })}>
            {t("下一页")}
          </button>
        )}
      </div>
    </section>
  );
}
