// 手帐里随心聊的一条交给助理（写成博客 / 转成页面 / 并入…）之前，先挑素材：
// 默认带上和这一条同一次对话的几问，不要的叉掉；也可以加今天别的对话里的问题，几次对话合成一篇。
// 并入时可以直接选今天已经写成的页面（条目后面的 → [[页面]]）。服务器只把挑中的问答交给助理。
import { useMemo, useState } from "react";
import { ChevronDown, FileText, MessagesSquare, Plus, X } from "lucide-react";
import type { JotChat } from "../lib/notes";
import { JOT_ACTIONS, type JotAction } from "../lib/agentRequest";
import { t } from "../lib/i18n";

const short = (s: string, n = 22) => (s.length > n ? s.slice(0, n) + "…" : s);
const pageName = (p: string) => p.split("/").pop() ?? p;

export function JotMaterial({ kind, items, picked, onPicked, target, onTarget, busy, onStart, onCancel }: {
  kind: JotAction;
  /// 这篇手帐里对得上首页某句话的条目（按手帐里的顺序）；null = 还在找
  items: JotChat[] | null;
  picked: string[];
  onPicked: (ids: string[]) => void;
  /// 并入到哪篇（今天已经写成的页面里选；null = 让助理去找）
  target: string | null;
  onTarget: (p: string | null) => void;
  busy: boolean;
  onStart: () => void;
  onCancel: () => void;
}) {
  const [adding, setAdding] = useState(false);
  const label = JOT_ACTIONS.find((a) => a.kind === kind)?.label ?? "";
  const chosen = useMemo(() => (items ?? []).filter((x) => picked.includes(x.id)), [items, picked]);
  const rest = useMemo(() => (items ?? []).filter((x) => !picked.includes(x.id)), [items, picked]);
  const convs = new Set(chosen.map((x) => x.convId)).size;
  // 今天已经写成的页面：并入时可以直接选
  const pages = useMemo(() => [...new Set((items ?? []).flatMap((x) => x.links))], [items]);
  const remove = (id: string) => onPicked(picked.filter((x) => x !== id));
  // 按手帐里的顺序
  const add = (id: string) => { onPicked((items ?? []).map((x) => x.id).filter((x) => x === id || picked.includes(x))); };

  // 按对话分组（标题只在换了对话时显示）
  const groups = (list: JotChat[]) => {
    const out: { convId: string; title: string; list: JotChat[] }[] = [];
    for (const x of list) {
      const g = out.find((o) => o.convId === x.convId);
      if (g) g.list.push(x); else out.push({ convId: x.convId, title: x.title, list: [x] });
    }
    return out;
  };

  return (
    <div className="jot-material">
      <div className="jot-material-head">
        <MessagesSquare size={14} />
        <span>{t("{action}：用哪几问当素材", { action: label })}</span>
        <button className="icon-btn sm" onClick={onCancel} title={t("取消")} aria-label={t("取消")}><X size={14} /></button>
      </div>
      {items === null ? <div className="jot-material-note">{t("正在找这一条所在的对话…")}</div> : (
        <>
          {chosen.length === 0 && <div className="jot-material-note">{t("没选素材：助理只看这一条记录")}</div>}
          {groups(chosen).map((g) => (
            <div key={g.convId} className="jot-material-group">
              <small title={g.title}>{t("对话「{title}」", { title: short(g.title || t("新对话"), 30) })}</small>
              <div className="agent-chips">
                {g.list.map((x) => (
                  <span key={x.id} className="agent-chip" title={x.text}>
                    {x.time && <b>{x.time}</b>}{short(x.text)}
                    <button onClick={() => remove(x.id)} aria-label={t("不用「{text}」", { text: short(x.text, 12) })}><X size={11} /></button>
                  </span>
                ))}
              </div>
            </div>
          ))}
          {rest.length > 0 && (
            <button className="agent-chip add jot-material-more" onClick={() => setAdding((v) => !v)} aria-expanded={adding}>
              <Plus size={12} />{t("加今天的其他问题（{n}）", { n: rest.length })}<ChevronDown size={12} />
            </button>
          )}
          {adding && rest.length > 0 && (
            <div className="agent-list jot-material-list">
              {groups(rest).map((g) => (
                <div key={g.convId}>
                  <div className="agent-list-empty">{t("对话「{title}」", { title: short(g.title || t("新对话"), 30) })}</div>
                  {g.list.map((x) => (
                    <button key={x.id} onClick={() => add(x.id)} title={x.text}><Plus size={13} /><span>{x.time ? `${x.time} ` : ""}{x.text}</span></button>
                  ))}
                </div>
              ))}
            </div>
          )}
          {kind === "merge" && pages.length > 0 && (
            <div className="jot-material-group">
              <small>{t("并入到")}</small>
              <div className="agent-chips">
                {pages.map((p) => (
                  <button key={p} className={`agent-chip ${target === p ? "" : "add"}`} onClick={() => onTarget(target === p ? null : p)} aria-pressed={target === p} title={p}>
                    <FileText size={12} />{pageName(p)}
                  </button>
                ))}
                {!target && <span className="jot-material-hint">{t("不选就让助理去找")}</span>}
              </div>
            </div>
          )}
          <div className="jot-material-foot">
            <span>{chosen.length ? t("{n} 问，来自 {c} 次对话；也可以在下面补充要求", { n: chosen.length, c: convs }) : ""}</span>
            <button className="btn sm primary" disabled={busy} onClick={onStart}>{t("开始")}</button>
          </div>
        </>
      )}
    </div>
  );
}
