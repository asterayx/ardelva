import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Mail, Sparkles, Undo2, X } from "lucide-react";
import { APIError, type ChatMessage } from "../lib/api";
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

function failedReplyAfter(messages: ChatMessage[], messageId: string) {
  const idx = messages.findIndex((m) => m.id === messageId);
  if (idx < 0) return undefined;
  return messages.slice(idx + 1).find((m) => m.isError || (m.role === "assistant" && !m.isNote && !m.noteEditFor));
}

function cellKey(rowId: string, colId: string) {
  return `${rowId}:${colId}`;
}

interface PendingEdit {
  convId: string;
  messageId: string;
  tableId: string;
  rowId: string;
  colId: string;
  rowRev: number;
  sourceSeq: number;
  editGen: number;
  start: number;
  end: number;
  beforeFull: string;
  sawRun: boolean;
}

interface UndoEntry {
  beforeText: string;
  appliedRev?: number;
}

interface ConflictCandidate {
  rowId: string;
  colId: string;
  candidate: string;
  reason: string;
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
  onSave: (rowId: string, colId: string, value: unknown, expectedRev?: number) => Promise<{ row?: RowOut; seq?: number }>;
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
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState("");
  const [convId, setConvId] = useState<string | undefined>();
  const [undoBuf, setUndoBuf] = useState<Record<string, UndoEntry>>({});
  const [conflict, setConflict] = useState<ConflictCandidate | null>(null);
  const [selRange, setSelRange] = useState<{ start: number; end: number }>({ start: 0, end: 0 });
  const [pending, setPending] = useState<PendingEdit | null>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  const safeIndex = Math.min(index, Math.max(0, rows.length - 1));
  const row = rows[safeIndex];
  const cell = (r: RowOut | undefined, colId: string) => (r && colId ? String(r.values[colId] ?? "") : "");

  const [subjectDraft, setSubjectDraft] = useState(() => cell(row, subjectCol));
  const [bodyDraft, setBodyDraft] = useState(() => cell(row, bodyCol));

  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const activeRowIdRef = useRef(row?.id);
  activeRowIdRef.current = row?.id;
  const activeBodyColRef = useRef(bodyCol);
  activeBodyColRef.current = bodyCol;
  const bodyDraftRef = useRef(bodyDraft);
  bodyDraftRef.current = bodyDraft;
  const editGenRef = useRef<Record<string, number>>({});
  const latestSeqRef = useRef<number | undefined>(sourceSeq);
  const inflightRef = useRef<Map<string, Promise<{ row?: RowOut; seq?: number } | undefined>>>(new Map());
  const lastSavedRef = useRef<Map<string, { value: string; rev?: number }>>(new Map());

  useEffect(() => {
    if (typeof sourceSeq === "number") latestSeqRef.current = sourceSeq;
  }, [sourceSeq]);

  useEffect(() => {
    setSubjectDraft(cell(row, subjectCol));
    setBodyDraft(cell(row, bodyCol));
    setSelRange({ start: 0, end: 0 });
    setProblem("");
  }, [row?.id, subjectCol, bodyCol]);

  useEffect(() => {
    void CampaignAPI.tracking(table.id)
      .then((page) => setTracking(page.rows))
      .catch(() => setTracking([]));
  }, [table.id]);

  const currentRevFor = useCallback((rowId: string): number | undefined => {
    const propRow = rowsRef.current.find((r) => r.id === rowId);
    let rev = propRow?.rev;
    for (const [k, v] of lastSavedRef.current.entries()) {
      if (k.startsWith(`${rowId}:`) && typeof v.rev === "number" && (rev === undefined || v.rev > rev)) {
        rev = v.rev;
      }
    }
    return rev;
  }, []);

  const currentSavedValueFor = useCallback((rowId: string, colId: string): string => {
    const k = cellKey(rowId, colId);
    const cached = lastSavedRef.current.get(k);
    const propRow = rowsRef.current.find((r) => r.id === rowId);
    const propVal = cell(propRow, colId);
    if (cached && (propRow?.rev === undefined || (cached.rev !== undefined && cached.rev >= propRow.rev))) {
      return cached.value;
    }
    return propVal;
  }, []);

  const saveCell = useCallback(
    async (
      rowId: string,
      colId: string,
      value: string,
      expectedRevOverride?: number,
    ): Promise<{ row?: RowOut; seq?: number } | undefined> => {
      if (!colId) return undefined;
      const k = cellKey(rowId, colId);
      const existing = inflightRef.current.get(k);
      if (existing) {
        try {
          await existing;
        } catch {
          /* allow subsequent save attempt to proceed or report error */
        }
      }
      if (expectedRevOverride === undefined && currentSavedValueFor(rowId, colId) === value) {
        return { seq: latestSeqRef.current };
      }
      const expectedRev = expectedRevOverride ?? currentRevFor(rowId);
      const task = (async () => {
        setSaving(true);
        try {
          const res = await onSave(rowId, colId, value, expectedRev);
          lastSavedRef.current.set(k, { value, rev: res.row?.rev ?? (expectedRev !== undefined ? expectedRev + 1 : undefined) });
          if (typeof res.seq === "number") latestSeqRef.current = res.seq;
          return res;
        } finally {
          setSaving(false);
        }
      })();
      inflightRef.current.set(k, task);
      try {
        return await task;
      } finally {
        if (inflightRef.current.get(k) === task) inflightRef.current.delete(k);
      }
    },
    [onSave, currentRevFor, currentSavedValueFor],
  );

  const messages = useStore((s) => (convId ? s.messages[convId] : undefined));
  const run = useStore((s) => (convId ? s.runs[convId] ?? null : null));
  const reply = pending && editReply(messages ?? EMPTY, pending.messageId);
  const failedOrNonEdit = pending && failedReplyAfter(messages ?? EMPTY, pending.messageId);

  useEffect(() => {
    if (!pending || pending.convId !== convId) return;
    if (run && !pending.sawRun) {
      setPending((prev) => (prev && prev.messageId === pending.messageId ? { ...prev, sawRun: true } : prev));
      return;
    }
    if (reply && !run) {
      const p = pending;
      setPending(null);
      setBusy(false);
      const nextText =
        p.end > p.start
          ? p.beforeFull.slice(0, p.start) + reply.text.trim() + p.beforeFull.slice(p.end)
          : p.beforeFull
            ? p.beforeFull.slice(0, p.start) + reply.text.trim() + p.beforeFull.slice(p.end)
            : reply.text.trim();
      const k = cellKey(p.rowId, p.colId);
      const liveRow = rowsRef.current.find((r) => r.id === p.rowId);
      const liveRev = currentRevFor(p.rowId);
      const isActiveCell = activeRowIdRef.current === p.rowId && activeBodyColRef.current === p.colId;
      const liveText = isActiveCell ? bodyDraftRef.current : currentSavedValueFor(p.rowId, p.colId);
      const liveGen = editGenRef.current[k] ?? 0;

      if (!liveRow) {
        setConflict({
          rowId: p.rowId,
          colId: p.colId,
          candidate: nextText,
          reason: t("原记录已被移除，已保留助理候选内容"),
        });
        return;
      }
      if (liveGen !== p.editGen || liveText !== p.beforeFull || (liveRev !== undefined && liveRev !== p.rowRev)) {
        setConflict({
          rowId: p.rowId,
          colId: p.colId,
          candidate: nextText,
          reason: t("等待助理期间正文或列已变化，未自动覆盖原稿"),
        });
        return;
      }

      void saveCell(p.rowId, p.colId, nextText, p.rowRev)
        .then((res) => {
          setUndoBuf((prev) => ({ ...prev, [k]: { beforeText: p.beforeFull, appliedRev: res?.row?.rev } }));
          if (activeRowIdRef.current === p.rowId && activeBodyColRef.current === p.colId) {
            setBodyDraft(nextText);
          }
          toast(t("已由助理更新草稿（可撤销）"));
        })
        .catch((e) => {
          if (e instanceof APIError && e.status === 409) {
            setConflict({
              rowId: p.rowId,
              colId: p.colId,
              candidate: nextText,
              reason: t("另一设备或操作已更新该行，未自动覆盖原稿"),
            });
          } else {
            setProblem(errorText(e));
          }
        });
      return;
    }
    if (!run && (pending.sawRun || failedOrNonEdit)) {
      setPending(null);
      setBusy(false);
      setProblem(
        failedOrNonEdit?.isError && failedOrNonEdit.text.trim()
          ? failedOrNonEdit.text.trim()
          : t("助理未返回可用改写结果，原稿未修改，可重试。"),
      );
    }
  }, [pending, convId, reply, run, failedOrNonEdit, saveCell, currentRevFor, currentSavedValueFor]);

  if (!row) return null;

  const rowEmail = cell(row, emailCol).trim().toLowerCase();
  const rowTracking = tracking.find((d) => (d.row_id && d.row_id === row.id) || (rowEmail && d.email === rowEmail));
  const selectedLen = Math.max(0, selRange.end - selRange.start);
  const activeBodyKey = bodyCol ? cellKey(row.id, bodyCol) : "";
  const activeUndo = activeBodyKey ? undoBuf[activeBodyKey] : undefined;
  const activeConflict = conflict && conflict.rowId === row.id && conflict.colId === bodyCol ? conflict : null;

  const persistDraft = async (): Promise<number | undefined> => {
    setProblem("");
    if (subjectCol && subjectDraft !== currentSavedValueFor(row.id, subjectCol)) {
      await saveCell(row.id, subjectCol, subjectDraft);
    }
    if (bodyCol && bodyDraft !== currentSavedValueFor(row.id, bodyCol)) {
      await saveCell(row.id, bodyCol, bodyDraft);
    }
    return latestSeqRef.current;
  };

  const navigateRow = async (delta: number) => {
    if (saving || rows.length <= 1) return;
    try {
      await persistDraft();
      setIndex((safeIndex + delta + rows.length) % rows.length);
    } catch (e) {
      setProblem(errorText(e));
    }
  };

  const handleClose = async () => {
    if (saving) return;
    try {
      await persistDraft();
      onClose();
    } catch (e) {
      setProblem(errorText(e));
    }
  };

  const handleApprove = async () => {
    if (saving) return;
    try {
      await persistDraft();
      const updatedRows = rows.map((r) => {
        if (r.id !== row.id) return r;
        const values = { ...r.values };
        if (subjectCol) values[subjectCol] = subjectDraft;
        if (bodyCol) values[bodyCol] = bodyDraft;
        return { ...r, values, rev: currentRevFor(r.id) ?? r.rev };
      });
      onApprove(updatedRows, step);
    } catch (e) {
      setProblem(errorText(e));
    }
  };

  const askAssistantAnchor = async (instruction: string, fullRewrite = false) => {
    if (busy || pending || saving || !bodyCol) return;
    setBusy(true);
    setProblem("");
    setConflict(null);
    let accepted = false;
    try {
      const savedSeq = await persistDraft();
      const seq = await tableSource(table.id, view, [row.id], savedSeq ?? latestSeqRef.current);
      latestSeqRef.current = seq;
      const start = fullRewrite ? 0 : selRange.start;
      const end = fullRewrite ? bodyDraft.length : selRange.end;
      const selected = end > start;
      const k = cellKey(row.id, bodyCol);
      const editGen = editGenRef.current[k] ?? 0;
      const rowRev = currentRevFor(row.id) ?? row.rev;
      const untrustedReply =
        step > 1 && rowTracking
          ? [
              rowTracking.subject ? `prior_subject: ${rowTracking.subject}` : "",
              `opened: ${rowTracking.opened ? `yes (${rowTracking.open_count || 1})` : "no"}`,
              rowTracking.reply_snippet ? `reply_snippet: ${rowTracking.reply_snippet}` : "",
            ]
              .filter(Boolean)
              .join("\n")
          : null;
      const context: MessageContext = {
        table: {
          id: table.id,
          name: table.name,
          view: view.id,
          seq,
          rows: [row.id],
          cell: { rowId: row.id, column: bodyCol },
          ...(untrustedReply ? { untrustedReply } : {}),
        },
        output: "cell",
        selection: selected ? bodyDraft.slice(start, end) : null,
        anchor: {
          selected,
          before: bodyDraft.slice(0, start),
          after: bodyDraft.slice(end),
        },
      };
      await sendChat({
        id: convId,
        text: instruction,
        attachments: [],
        effort: null,
        context,
        subject: { kind: "table", id: table.id, path: table.name },
        onCreated: (newId) => setConvId(newId),
        onAccepted: (cid, messageId) => {
          accepted = true;
          setPending({
            convId: cid,
            messageId,
            tableId: table.id,
            rowId: row.id,
            colId: bodyCol,
            rowRev,
            sourceSeq: seq,
            editGen,
            start,
            end,
            beforeFull: bodyDraft,
            sawRun: false,
          });
        },
      });
      if (!accepted) {
        setBusy(false);
        setProblem(t("消息发送失败，原稿未修改，请重试。"));
      }
    } catch (e) {
      setProblem(errorText(e));
      setBusy(false);
    }
  };

  const applyConflictCandidate = async () => {
    if (!activeConflict || !bodyCol) return;
    const prev = bodyDraft;
    try {
      const res = await saveCell(row.id, bodyCol, activeConflict.candidate, currentRevFor(row.id));
      setBodyDraft(activeConflict.candidate);
      setUndoBuf((m) => ({ ...m, [activeBodyKey]: { beforeText: prev, appliedRev: res?.row?.rev } }));
      setConflict(null);
      toast(t("已采纳助理候选稿（可撤销）"));
    } catch (e) {
      setProblem(errorText(e));
    }
  };

  const undoLastAi = async () => {
    if (!activeUndo || !bodyCol) return;
    setProblem("");
    try {
      await saveCell(row.id, bodyCol, activeUndo.beforeText, activeUndo.appliedRev ?? currentRevFor(row.id));
      setBodyDraft(activeUndo.beforeText);
      setUndoBuf((m) => {
        const copy = { ...m };
        delete copy[activeBodyKey];
        return copy;
      });
    } catch (e) {
      setProblem(errorText(e));
    }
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
        <button className="icon-btn sm" disabled={saving} onClick={() => void handleClose()} title={t("关闭")} aria-label={t("关闭")}>
          <X size={15} />
        </button>
      </div>

      <div className="compose-body">
        <div className="compose-nav">
          <div className="mail-actions" style={{ marginTop: 0 }}>
            <button
              className="btn sm ghost"
              disabled={rows.length <= 1 || saving}
              onClick={() => void navigateRow(-1)}
            >
              <ChevronLeft size={14} />
              {t("上一位")}
            </button>
            <button
              className="btn sm ghost"
              disabled={rows.length <= 1 || saving}
              onClick={() => void navigateRow(1)}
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
            onChange={(e) => {
              if (subjectCol) {
                const k = cellKey(row.id, subjectCol);
                editGenRef.current[k] = (editGenRef.current[k] ?? 0) + 1;
              }
              setSubjectDraft(e.target.value);
            }}
            onBlur={() => void (subjectCol && saveCell(row.id, subjectCol, subjectDraft).catch((e) => setProblem(errorText(e))))}
          />
        </label>

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
          <span>{t("邮件正文")}</span>
          <div className="mail-actions" style={{ marginTop: 0 }}>
            {activeUndo !== undefined && (
              <button className="btn sm ghost" disabled={saving} onClick={() => void undoLastAi()}>
                <Undo2 size={13} />
                {t("撤销 AI 修改")}
              </button>
            )}
            <button className="btn sm ghost" onClick={() => setPreview((v) => !v)}>
              {preview ? t("返回编辑") : t("预览正文")}
            </button>
          </div>
        </div>

        {activeConflict && (
          <div className="compose-conflict">
            <div className="campaign-gate-warn">{activeConflict.reason}</div>
            <div className="compose-preview-box">{activeConflict.candidate}</div>
            <div className="mail-actions" style={{ marginTop: 0 }}>
              <button className="btn sm primary" disabled={saving} onClick={() => void applyConflictCandidate()}>
                {t("采用助理版本")}
              </button>
              <button className="btn sm ghost" onClick={() => setConflict(null)}>
                {t("丢弃候选")}
              </button>
            </div>
          </div>
        )}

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
            onChange={(e) => {
              if (bodyCol) {
                const k = cellKey(row.id, bodyCol);
                editGenRef.current[k] = (editGenRef.current[k] ?? 0) + 1;
              }
              setBodyDraft(e.target.value);
            }}
            onSelect={(e) =>
              setSelRange({ start: e.currentTarget.selectionStart, end: e.currentTarget.selectionEnd })
            }
            onBlur={() => void (bodyCol && saveCell(row.id, bodyCol, bodyDraft).catch((e) => setProblem(errorText(e))))}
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
              disabled={busy || saving || !bodyCol}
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
              disabled={busy || saving || !bodyCol || !bodyDraft.trim()}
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
            {busy && (
              <button
                className="btn sm ghost"
                onClick={() => {
                  setPending(null);
                  setBusy(false);
                }}
              >
                {t("取消等待")}
              </button>
            )}
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <input
              className="input"
              style={{ flex: 1 }}
              value={prompt}
              disabled={busy || saving || !bodyCol}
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
              disabled={busy || saving || !bodyCol || !prompt.trim()}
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
            disabled={saving}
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
            disabled={saving}
            onClick={() => void handleApprove()}
          >
            {t("进入审批预览")}
          </button>
        </div>
      </div>
    </aside>
  );
}
