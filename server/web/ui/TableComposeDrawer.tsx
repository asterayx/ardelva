import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Mail, Sparkles, Undo2, X } from "lucide-react";
import type { ChatMessage } from "../lib/api";
import type { MessageContext } from "../../src/protocol";
import type { Delivery } from "../../src/mail/campaignTypes";
import { CampaignAPI } from "../lib/campaigns";
import { useStore } from "../lib/store";
import { sendChat } from "./Chat";
import { tableSource, type RowOut, type TableMeta, type TableView } from "../lib/tables";
import { errorText, toast } from "./common";
import { t } from "../lib/i18n";
import "./campaigns.css";

const EMPTY: ChatMessage[] = [];

function editReply(messages: ChatMessage[], messageId: string) {
  return messages.find(
    (m) => m.role === "assistant" && !m.isNote && !m.isError && m.noteEditFor === messageId && m.text.trim(),
  );
}

export function TableComposeDrawer({
  table,
  view,
  sourceSeq,
  rows,
  initialStep = 1,
  onSave,
  onApprove,
  onClose,
}: {
  table: TableMeta;
  view: TableView;
  sourceSeq?: number;
  rows: RowOut[];
  initialStep?: number;
  onSave: (rowId: string, colId: string, value: unknown) => Promise<void>;
  onApprove: (rows: RowOut[], step: number) => void;
  onClose: () => void;
}) {
  const cols = useMemo(() => table.columns.filter((c) => c.type === "text"), [table.columns]);
  const detect = (pattern: RegExp) => cols.find((c) => pattern.test(c.name))?.id ?? "";
  const [step, setStep] = useState(initialStep);
  const [emailCol] = useState(() => detect(/邮箱|e-?mail/i));
  const [nameCol] = useState(() => detect(/^姓名$|^名字$|^name$|联系人/i));
  const [companyCol] = useState(() => detect(/^公司$|^company$|组织/i));
  const [subjectCol, setSubjectCol] = useState(() =>
    initialStep > 1
      ? detect(/二封主题|step\s*2.*subject|follow.?up.*subject/i) || detect(/^邮件主题$|^主题$|^subject$/i)
      : detect(/^邮件主题$|^主题$|^subject$/i),
  );
  const [bodyCol, setBodyCol] = useState(() =>
    initialStep > 1
      ? detect(/二封正文|step\s*2.*body|follow.?up.*body/i) || detect(/^邮件正文$|^正文$|^body$/i)
      : detect(/^邮件正文$|^正文$|^body$/i),
  );
  const [index, setIndex] = useState(0);
  const [tracking, setTracking] = useState<Delivery[]>([]);
  const [prompt, setPrompt] = useState("");
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [convId, setConvId] = useState<string | undefined>();
  const [undoBuf, setUndoBuf] = useState<Record<string, string>>({});
  const [selRange, setSelRange] = useState<{ start: number; end: number }>({ start: 0, end: 0 });
  const [pending, setPending] = useState<{
    convId: string;
    messageId: string;
    rowId: string;
    colId: string;
    start: number;
    end: number;
    beforeFull: string;
  } | null>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  const safeIndex = Math.min(index, Math.max(0, rows.length - 1));
  const row = rows[safeIndex];
  const cell = (r: RowOut | undefined, colId: string) => (r && colId ? String(r.values[colId] ?? "") : "");

  const [subjectDraft, setSubjectDraft] = useState(() => cell(row, subjectCol));
  const [bodyDraft, setBodyDraft] = useState(() => cell(row, bodyCol));

  useEffect(() => {
    setSubjectDraft(cell(row, subjectCol));
    setBodyDraft(cell(row, bodyCol));
    setSelRange({ start: 0, end: 0 });
    setProblem("");
  }, [row?.id, subjectCol, bodyCol]);

  useEffect(() => {
    void CampaignAPI.tracking(table.id)
      .then(setTracking)
      .catch(() => setTracking([]));
  }, [table.id]);

  const messages = useStore((s) => (convId ? s.messages[convId] : undefined));
  const run = useStore((s) => (convId ? s.runs[convId] ?? null : null));
  const reply = pending && editReply(messages ?? EMPTY, pending.messageId);

  useEffect(() => {
    if (!pending || pending.convId !== convId || !reply || run) return;
    const p = pending;
    setPending(null);
    setBusy(false);
    const nextText =
      p.end > p.start
        ? p.beforeFull.slice(0, p.start) + reply.text.trim() + p.beforeFull.slice(p.end)
        : p.beforeFull
          ? p.beforeFull.slice(0, p.start) + reply.text.trim() + p.beforeFull.slice(p.end)
          : reply.text.trim();
    setUndoBuf((prev) => ({ ...prev, [p.rowId]: p.beforeFull }));
    if (row?.id === p.rowId) setBodyDraft(nextText);
    void onSave(p.rowId, p.colId, nextText)
      .then(() => toast(t("已由助理更新草稿（可撤销）")))
      .catch((e) => setProblem(errorText(e)));
  }, [pending, convId, reply, run, row?.id, onSave]);

  if (!row) return null;

  const rowEmail = cell(row, emailCol).trim().toLowerCase();
  const rowTracking = tracking.find((d) => (d.row_id && d.row_id === row.id) || (rowEmail && d.email === rowEmail));
  const selectedLen = Math.max(0, selRange.end - selRange.start);

  const persistDraft = async () => {
    if (subjectCol && subjectDraft !== cell(row, subjectCol)) await onSave(row.id, subjectCol, subjectDraft);
    if (bodyCol && bodyDraft !== cell(row, bodyCol)) await onSave(row.id, bodyCol, bodyDraft);
  };

  const askAssistantAnchor = async (instruction: string, fullRewrite = false) => {
    if (busy || pending || !bodyCol) return;
    setBusy(true);
    setProblem("");
    try {
      await persistDraft();
      const seq = await tableSource(table.id, view, [row.id], sourceSeq);
      const start = fullRewrite ? 0 : selRange.start;
      const end = fullRewrite ? bodyDraft.length : selRange.end;
      const selected = end > start;
      const context: MessageContext = {
        table: {
          id: table.id,
          name: table.name,
          view: view.id,
          seq,
          rows: [row.id],
          cell: { rowId: row.id, column: bodyCol },
        },
        output: "cell",
        selection: selected ? bodyDraft.slice(start, end) : null,
        anchor: {
          selected,
          before: bodyDraft.slice(0, start),
          after: bodyDraft.slice(end),
        },
      };
      const extraCtx =
        step > 1 && rowTracking
          ? `\n（上一步投递上下文：${rowTracking.subject ?? ""}；状态：${rowTracking.opened ? `打开×${rowTracking.open_count || 1}` : "未见打开"}${rowTracking.reply_snippet ? `；回信：${rowTracking.reply_snippet}` : ""}）`
          : "";
      await sendChat({
        id: convId,
        text: instruction + extraCtx,
        attachments: [],
        effort: null,
        context,
        subject: { kind: "table", id: table.id, path: table.name },
        onCreated: (newId) => setConvId(newId),
        onAccepted: (cid, messageId) => {
          setPending({
            convId: cid,
            messageId,
            rowId: row.id,
            colId: bodyCol,
            start,
            end,
            beforeFull: bodyDraft,
          });
        },
      });
    } catch (e) {
      setProblem(errorText(e));
      setBusy(false);
    }
  };

  const undoLastAi = async () => {
    const prev = undoBuf[row.id];
    if (prev === undefined || !bodyCol) return;
    setBodyDraft(prev);
    setUndoBuf((m) => {
      const copy = { ...m };
      delete copy[row.id];
      return copy;
    });
    await onSave(row.id, bodyCol, prev).catch((e) => setProblem(errorText(e)));
  };

  return (
    <aside className="agent-panel compose-drawer">
      <div className="agent-head">
        <Mail size={15} strokeWidth={1.75} />
        <span className="agent-title" style={{ cursor: "default" }}>
          <span>{t("邮件撰写工作台")}</span>
          <small>
            {safeIndex + 1} / {rows.length}
          </small>
        </span>
        <button className="icon-btn sm" onClick={onClose} title={t("关闭")} aria-label={t("关闭")}>
          <X size={15} />
        </button>
      </div>

      <div className="compose-body">
        <div className="compose-nav">
          <div className="mail-actions" style={{ marginTop: 0 }}>
            <button
              className="btn sm ghost"
              disabled={rows.length <= 1}
              onClick={() => void persistDraft().finally(() => setIndex((safeIndex - 1 + rows.length) % rows.length))}
            >
              <ChevronLeft size={14} />
              {t("上一位")}
            </button>
            <button
              className="btn sm ghost"
              disabled={rows.length <= 1}
              onClick={() => void persistDraft().finally(() => setIndex((safeIndex + 1) % rows.length))}
            >
              {t("下一位")}
              <ChevronRight size={14} />
            </button>
          </div>
          <select className="input" style={{ width: "auto" }} value={step} onChange={(e) => setStep(Number(e.target.value))}>
            <option value={1}>Step 1</option>
            <option value={2}>Step 2 ({t("同线程跟进")})</option>
          </select>
        </div>

        <div className="compose-ctx">
          <strong>{cell(row, nameCol) || rowEmail || row.id}</strong>
          {companyCol && cell(row, companyCol) ? " · " + cell(row, companyCol) : ""}
          <div>{rowEmail || t("缺少邮箱")}</div>
          {rowTracking && (
            <div style={{ marginTop: 4 }}>
              {t("历史追踪")}：Step {rowTracking.step ?? 1} ·{" "}
              {rowTracking.replied
                ? t("已回复（将自动跳过二封）")
                : rowTracking.blocked
                  ? t("已停发")
                  : rowTracking.opened
                    ? `${t("打开")} ×${rowTracking.open_count || 1}`
                    : t("未见打开")}
              {rowTracking.reply_snippet ? ` · "${rowTracking.reply_snippet}"` : ""}
            </div>
          )}
        </div>

        <div className="mail-actions" style={{ marginTop: 0 }}>
          <select className="input" style={{ flex: 1 }} value={subjectCol} onChange={(e) => setSubjectCol(e.target.value)}>
            <option value="">{t("选择主题列")}</option>
            {cols.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <select className="input" style={{ flex: 1 }} value={bodyCol} onChange={(e) => setBodyCol(e.target.value)}>
            <option value="">{t("选择正文列")}</option>
            {cols.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </div>

        <label className="field" style={{ margin: 0 }}>
          <span>{t("邮件主题")}</span>
          <input
            className="input"
            disabled={!subjectCol}
            value={subjectDraft}
            onChange={(e) => setSubjectDraft(e.target.value)}
            onBlur={() => void (subjectCol && onSave(row.id, subjectCol, subjectDraft))}
          />
        </label>

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
          <span>{t("邮件正文")}</span>
          <div className="mail-actions" style={{ marginTop: 0 }}>
            {undoBuf[row.id] !== undefined && (
              <button className="btn sm ghost" onClick={() => void undoLastAi()}>
                <Undo2 size={13} />
                {t("撤销 AI 修改")}
              </button>
            )}
            <button className="btn sm ghost" onClick={() => setPreview((v) => !v)}>
              {preview ? t("返回编辑") : t("预览正文")}
            </button>
          </div>
        </div>

        {preview ? (
          <div className="compose-preview-box">
            <strong>{subjectDraft || t("（无主题）")}</strong>
            {"\n\n"}
            {bodyDraft || t("（正文为空）")}
          </div>
        ) : (
          <textarea
            ref={bodyRef}
            className="textarea"
            rows={8}
            disabled={!bodyCol}
            value={bodyDraft}
            onChange={(e) => setBodyDraft(e.target.value)}
            onSelect={(e) =>
              setSelRange({ start: e.currentTarget.selectionStart, end: e.currentTarget.selectionEnd })
            }
            onBlur={() => void (bodyCol && onSave(row.id, bodyCol, bodyDraft))}
            placeholder={t("可手工起草，也可划选任意句子让下方助理局部改写（与笔记编辑同一套锚点协议）")}
          />
        )}

        <div className="compose-ai-bar">
          <div style={{ display: "flex", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}>
            <strong>
              <Sparkles size={13} style={{ verticalAlign: "-2px", marginRight: 4 }} />
              {t("统一助理改写（TextAnchor）")}
            </strong>
            <small>
              {selectedLen > 0 ? t("已选中 {n} 字，仅改写选区", { n: selectedLen }) : t("未选区，将作用于当前正文")}
            </small>
          </div>
          <div className="mail-actions" style={{ marginTop: 0 }}>
            <button
              className="btn sm ghost"
              disabled={busy || !bodyCol}
              onClick={() =>
                void askAssistantAnchor(
                  step > 1
                    ? t("结合客户背景与上一步投递情况，为这封二次跟进邮件起草一段简短纯文本正文（不含占位符，不要主题行）。")
                    : t("结合客户背景和允许公开的产品笔记，起草一封简短纯文本冷开发信正文（不含占位符，不要主题行）。"),
                  true,
                )
              }
            >
              {t("助理起草整封")}
            </button>
            <button
              className="btn sm ghost"
              disabled={busy || !bodyCol || !bodyDraft.trim()}
              onClick={() =>
                void askAssistantAnchor(
                  selectedLen > 0
                    ? t("仅润色选中的这段文字，让表达更自然精炼，不改其他部分。")
                    : t("将这封邮件正文压缩到 80 词以内，保留核心价值和明确下一步。"),
                  selectedLen === 0,
                )
              }
            >
              {selectedLen > 0 ? t("润色选中文字") : t("压缩得更精简")}
            </button>
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <input
              className="input"
              style={{ flex: 1 }}
              value={prompt}
              disabled={busy || !bodyCol}
              placeholder={t("输入修改指令，如：语气更克制，末尾邀请 15 分钟演示")}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && prompt.trim()) {
                  const q = prompt.trim();
                  setPrompt("");
                  void askAssistantAnchor(q, selectedLen === 0 && !bodyDraft.trim());
                }
              }}
            />
            <button
              className="btn sm primary"
              disabled={busy || !bodyCol || !prompt.trim()}
              onClick={() => {
                const q = prompt.trim();
                setPrompt("");
                void askAssistantAnchor(q, selectedLen === 0 && !bodyDraft.trim());
              }}
            >
              {busy ? t("改写中…") : t("改写")}
            </button>
          </div>
        </div>

        {problem && <div className="todo-err">{problem}</div>}

        <div className="mail-actions" style={{ justifyContent: "space-between" }}>
          <button
            className="btn sm"
            onClick={() =>
              void persistDraft()
                .then(() => toast(t("草稿已保存")))
                .catch((e) => setProblem(errorText(e)))
            }
          >
            {t("保存草稿")}
          </button>
          <button
            className="btn sm primary"
            onClick={() =>
              void persistDraft().finally(() => {
                onApprove(rows, step);
              })
            }
          >
            {t("进入审批预览")}
          </button>
        </div>
      </div>
    </aside>
  );
}
