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

interface CellDraft {
  text: string;
  baseRev: number;
  serverValAtStart: string;
  dirty: boolean;
}

interface PendingEdit {
  reqId: number;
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
  editGen: number;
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
  const [committing, setCommitting] = useState(false);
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

  // P1-13 & P1-14: per-cell drafts with immutable baseline `baseRev` + `serverValAtStart`.
  // Saves serialize per row so editing subject & body on the same row advances sibling baseRev
  // ONLY when the server receipt confirms the sibling field is unchanged on the server.
  const [drafts, setDrafts] = useState<Record<string, CellDraft>>({});
  const draftsRef = useRef<Record<string, CellDraft>>(drafts);
  draftsRef.current = drafts;

  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const confirmedRowsRef = useRef<Map<string, RowOut>>(new Map());
  const committingRef = useRef(false);
  const editGenRef = useRef<Record<string, number>>({});
  const latestSeqRef = useRef<number | undefined>(sourceSeq);
  const rowInflightRef = useRef<Map<string, Promise<unknown>>>(new Map());
  const requestSeqRef = useRef(0);
  const activeRequestIdRef = useRef<number | null>(null);

  useEffect(() => {
    if (typeof sourceSeq === "number") latestSeqRef.current = sourceSeq;
  }, [sourceSeq]);

  // Keep confirmedRowsRef synchronized with fresher server rows from props.
  useEffect(() => {
    for (const r of rows) {
      const prev = confirmedRowsRef.current.get(r.id);
      if (!prev || prev.rev <= r.rev) confirmedRowsRef.current.set(r.id, r);
    }
  }, [rows]);

  // Sync non-dirty cached drafts when server row values/rev advance; never clobber dirty drafts or silently bump baseRev.
  useEffect(() => {
    if (!row) return;
    setDrafts((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const colId of [subjectCol, bodyCol]) {
        if (!colId) continue;
        const k = cellKey(row.id, colId);
        const cur = prev[k];
        const serverVal = cell(row, colId);
        if (!cur) {
          next[k] = { text: serverVal, baseRev: row.rev, serverValAtStart: serverVal, dirty: false };
          changed = true;
        } else if (!cur.dirty && (cur.text !== serverVal || cur.baseRev !== row.rev)) {
          next[k] = { text: serverVal, baseRev: row.rev, serverValAtStart: serverVal, dirty: false };
          changed = true;
        }
      }
      if (changed) draftsRef.current = next;
      return changed ? next : prev;
    });
  }, [row?.id, row?.rev, row?.values, subjectCol, bodyCol]);

  useEffect(() => {
    setSelRange({ start: 0, end: 0 });
    setProblem("");
  }, [row?.id, subjectCol, bodyCol]);

  useEffect(() => {
    void CampaignAPI.tracking(table.id)
      .then((page) => setTracking(page.rows))
      .catch(() => setTracking([]));
  }, [table.id]);

  const readDraft = useCallback(
    (r: RowOut | undefined, colId: string): CellDraft => {
      if (!r || !colId) return { text: "", baseRev: 0, serverValAtStart: "", dirty: false };
      const k = cellKey(r.id, colId);
      const cached = draftsRef.current[k];
      if (cached) return cached;
      const serverVal = cell(r, colId);
      return { text: serverVal, baseRev: r.rev, serverValAtStart: serverVal, dirty: false };
    },
    [],
  );

  const updateLocalDraft = useCallback((r: RowOut, colId: string, nextText: string) => {
    // P1-14: prevent mid-commit edits while transitioning to approve / row switch / close.
    if (committingRef.current) return;
    const k = cellKey(r.id, colId);
    editGenRef.current[k] = (editGenRef.current[k] ?? 0) + 1;
    setDrafts((prev) => {
      const existing = prev[k];
      const serverVal = cell(r, colId);
      const baseRev = existing ? existing.baseRev : r.rev;
      const serverValAtStart = existing ? existing.serverValAtStart : serverVal;
      const dirty = nextText !== serverVal || baseRev !== r.rev;
      const next = { ...prev, [k]: { text: nextText, baseRev, serverValAtStart, dirty } };
      draftsRef.current = next;
      return next;
    });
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
      // P1-R4-04: capture the cell's edit generation BEFORE queuing behind an earlier save on the same row.
      // If the user types a newer value while this save is waiting in the FIFO queue, the stale queued save
      // MUST NOT overwrite the newer draft or clear its dirty state.
      const genAtCall = editGenRef.current[k] ?? 0;
      const prevRowTask = rowInflightRef.current.get(rowId) ?? Promise.resolve();
      const task = prevRowTask
        .catch(() => undefined)
        .then(async (): Promise<{ row?: RowOut; seq?: number } | undefined> => {
          if (expectedRevOverride === undefined && (editGenRef.current[k] ?? 0) !== genAtCall) {
            return undefined;
          }
          const propRow = confirmedRowsRef.current.get(rowId) ?? rowsRef.current.find((r) => r.id === rowId);
          const currentDraft = draftsRef.current[k];
          const expectedRev =
            expectedRevOverride ??
            (currentDraft ? currentDraft.baseRev : propRow?.rev);
          if (
            expectedRevOverride === undefined &&
            currentDraft &&
            !currentDraft.dirty &&
            currentDraft.text === value &&
            propRow &&
            currentDraft.baseRev === propRow.rev
          ) {
            return { row: propRow, seq: latestSeqRef.current };
          }
          setSaving(true);
          try {
            const res = await onSave(rowId, colId, value, expectedRev);
            const nextRev = res.row?.rev ?? (expectedRev !== undefined ? expectedRev + 1 : 0);
            if (res.row) {
              confirmedRowsRef.current.set(rowId, res.row);
            } else if (propRow) {
              confirmedRowsRef.current.set(rowId, {
                ...propRow,
                rev: nextRev,
                values: { ...propRow.values, [colId]: value },
              });
            }
            if (typeof res.seq === "number") latestSeqRef.current = res.seq;
            // Coordinate sibling columns on the same row:
            // - Non-dirty siblings safely advance to nextRev.
            // - Dirty siblings advance to nextRev ONLY when the server receipt confirms the sibling column
            //   still equals `serverValAtStart` (meaning ONLY our own write to `colId` bumped the row rev).
            setDrafts((prev) => {
              const copy = { ...prev };
              const editedDuringSave = (editGenRef.current[k] ?? 0) !== genAtCall;
              if (editedDuringSave && copy[k]) {
                copy[k] = { ...copy[k], baseRev: nextRev, serverValAtStart: value, dirty: true };
              } else {
                copy[k] = { text: value, baseRev: nextRev, serverValAtStart: value, dirty: false };
              }
              const confirmed = res.row ?? confirmedRowsRef.current.get(rowId);
              for (const key of Object.keys(copy)) {
                if (key === k || !key.startsWith(`${rowId}:`)) continue;
                const siblingCol = key.slice(rowId.length + 1);
                const sib = copy[key];
                const confirmedSibVal = confirmed ? String(confirmed.values[siblingCol] ?? "") : undefined;
                if (!sib.dirty) {
                  const synced = confirmedSibVal ?? sib.text;
                  copy[key] = { text: synced, baseRev: nextRev, serverValAtStart: synced, dirty: false };
                } else if (confirmedSibVal !== undefined && confirmedSibVal === sib.serverValAtStart) {
                  copy[key] = { ...sib, baseRev: nextRev };
                }
              }
              draftsRef.current = copy;
              return copy;
            });
            return res;
          } finally {
            setSaving(false);
          }
        });
      rowInflightRef.current.set(rowId, task);
      try {
        return await task;
      } finally {
        if (rowInflightRef.current.get(rowId) === task) rowInflightRef.current.delete(rowId);
      }
    },
    [onSave],
  );

  const messages = useStore((s) => (convId ? s.messages[convId] : undefined));
  const run = useStore((s) => (convId ? s.runs[convId] ?? null : null));
  const reply = pending && editReply(messages ?? EMPTY, pending.messageId);
  const failedOrNonEdit = pending && failedReplyAfter(messages ?? EMPTY, pending.messageId);

  useEffect(() => {
    if (!pending || pending.convId !== convId) return;
    if (activeRequestIdRef.current !== pending.reqId) {
      setPending(null);
      setBusy(false);
      return;
    }
    if (run && !pending.sawRun) {
      setPending((prev) => (prev && prev.messageId === pending.messageId ? { ...prev, sawRun: true } : prev));
      return;
    }
    if (reply && !run) {
      const p = pending;
      setPending(null);
      setBusy(false);
      if (activeRequestIdRef.current !== p.reqId) return;
      const nextText =
        p.end > p.start
          ? p.beforeFull.slice(0, p.start) + reply.text.trim() + p.beforeFull.slice(p.end)
          : p.beforeFull
            ? p.beforeFull.slice(0, p.start) + reply.text.trim() + p.beforeFull.slice(p.end)
            : reply.text.trim();
      const k = cellKey(p.rowId, p.colId);
      const liveRow = confirmedRowsRef.current.get(p.rowId) ?? rowsRef.current.find((r) => r.id === p.rowId);
      const liveDraft = draftsRef.current[k];
      const liveText = liveDraft ? liveDraft.text : cell(liveRow, p.colId);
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
      if (
        liveGen !== p.editGen ||
        liveText !== p.beforeFull ||
        liveRow.rev !== p.rowRev ||
        (latestSeqRef.current !== undefined && latestSeqRef.current !== p.sourceSeq)
      ) {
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
          // P1-13 B & P2-04: re-verify after slow async save resolves so mid-flight user edits or cancel are NEVER clobbered!
          if (activeRequestIdRef.current !== p.reqId) return;
          if ((editGenRef.current[k] ?? 0) !== p.editGen) {
            setConflict({
              rowId: p.rowId,
              colId: p.colId,
              candidate: nextText,
              reason: t("保存期间检测到新编辑，已保留您的最新草稿"),
            });
            return;
          }
          setUndoBuf((prev) => ({
            ...prev,
            [k]: { beforeText: p.beforeFull, appliedRev: res?.row?.rev, editGen: p.editGen },
          }));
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
  }, [pending, convId, reply, run, failedOrNonEdit, saveCell]);

  if (!row) return null;

  const subjectState = readDraft(row, subjectCol);
  const bodyState = readDraft(row, bodyCol);
  const subjectDraft = subjectState.text;
  const bodyDraft = bodyState.text;

  const rowEmail = cell(row, emailCol).trim().toLowerCase();
  const rowTracking = tracking.find((d) => (d.row_id && d.row_id === row.id) || (rowEmail && d.email === rowEmail));
  const selectedLen = Math.max(0, selRange.end - selRange.start);
  const activeBodyKey = bodyCol ? cellKey(row.id, bodyCol) : "";
  const activeUndo = activeBodyKey ? undoBuf[activeBodyKey] : undefined;
  const activeConflict = conflict && conflict.rowId === row.id && conflict.colId === bodyCol ? conflict : null;

  // P1-14: drain all dirty drafts for the active row until completely persisted (and await any inflight row save).
  const persistDraft = async (): Promise<number | undefined> => {
    setProblem("");
    for (let pass = 0; pass < 4; pass++) {
      const inflight = rowInflightRef.current.get(row.id);
      if (inflight) await inflight;
      const sub = subjectCol ? draftsRef.current[cellKey(row.id, subjectCol)] : undefined;
      const bod = bodyCol ? draftsRef.current[cellKey(row.id, bodyCol)] : undefined;
      if (!sub?.dirty && !bod?.dirty) break;
      if (subjectCol && sub?.dirty) {
        await saveCell(row.id, subjectCol, sub.text);
      }
      const bodAfter = bodyCol ? draftsRef.current[cellKey(row.id, bodyCol)] : undefined;
      if (bodyCol && bodAfter?.dirty) {
        await saveCell(row.id, bodyCol, bodAfter.text);
      }
    }
    return latestSeqRef.current;
  };

  const withCommitLock = async (fn: () => Promise<void>) => {
    if (saving || committingRef.current) return;
    committingRef.current = true;
    setCommitting(true);
    try {
      await fn();
    } catch (e) {
      setProblem(errorText(e));
    } finally {
      committingRef.current = false;
      setCommitting(false);
    }
  };

  const navigateRow = async (delta: number) => {
    if (rows.length <= 1) return;
    await withCommitLock(async () => {
      await persistDraft();
      setIndex((safeIndex + delta + rows.length) % rows.length);
    });
  };

  // P1-14: wait for draft save before switching columns; if save fails, block switch & keep unsaved draft intact.
  const switchColumn = async (which: "subject" | "body", nextCol: string) => {
    await withCommitLock(async () => {
      await persistDraft();
      if (which === "subject") setSubjectCol(nextCol);
      else setBodyCol(nextCol);
    });
  };

  const handleClose = async () => {
    await withCommitLock(async () => {
      await persistDraft();
      onClose();
    });
  };

  const handleApprove = async () => {
    await withCommitLock(async () => {
      await persistDraft();
      // P1-14: pass ONLY server-confirmed row snapshots into approval — never unpersisted local drafts.
      const confirmedRows = rows.map((r) => confirmedRowsRef.current.get(r.id) ?? r);
      onApprove(confirmedRows, step);
    });
  };

  const askAssistantAnchor = async (instruction: string, fullRewrite = false) => {
    if (busy || pending || saving || committingRef.current || !bodyCol) return;
    const reqId = ++requestSeqRef.current;
    activeRequestIdRef.current = reqId;
    setBusy(true);
    setProblem("");
    setConflict(null);
    let accepted = false;
    try {
      const savedSeq = await persistDraft();
      if (activeRequestIdRef.current !== reqId) return;
      const seq = await tableSource(table.id, view, [row.id], savedSeq ?? latestSeqRef.current);
      if (activeRequestIdRef.current !== reqId) return;
      latestSeqRef.current = seq;
      const curBody = readDraft(row, bodyCol);
      const start = fullRewrite ? 0 : selRange.start;
      const end = fullRewrite ? curBody.text.length : selRange.end;
      const selected = end > start;
      const k = cellKey(row.id, bodyCol);
      const editGen = editGenRef.current[k] ?? 0;
      const rowRev = curBody.baseRev;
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
        selection: selected ? curBody.text.slice(start, end) : null,
        anchor: {
          selected,
          before: curBody.text.slice(0, start),
          after: curBody.text.slice(end),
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
          // P2-04: ignore late acceptance if the user already cancelled this request!
          if (activeRequestIdRef.current !== reqId) return;
          accepted = true;
          setPending({
            reqId,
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
            beforeFull: curBody.text,
            sawRun: false,
          });
        },
      });
      if (activeRequestIdRef.current === reqId && !accepted) {
        activeRequestIdRef.current = null;
        setBusy(false);
        setProblem(t("消息发送失败，原稿未修改，请重试。"));
      }
    } catch (e) {
      if (activeRequestIdRef.current === reqId) {
        activeRequestIdRef.current = null;
        setProblem(errorText(e));
        setBusy(false);
      }
    }
  };

  const applyConflictCandidate = async () => {
    if (!activeConflict || !bodyCol) return;
    const prev = bodyDraft;
    const k = cellKey(row.id, bodyCol);
    const liveRow = confirmedRowsRef.current.get(row.id) ?? rowsRef.current.find((r) => r.id === row.id);
    const targetRev = liveRow?.rev ?? bodyState.baseRev;
    try {
      const res = await saveCell(row.id, bodyCol, activeConflict.candidate, targetRev);
      setUndoBuf((m) => ({
        ...m,
        [activeBodyKey]: { beforeText: prev, appliedRev: res?.row?.rev, editGen: editGenRef.current[k] ?? 0 },
      }));
      setConflict(null);
      toast(t("已采纳助理候选稿（可撤销）"));
    } catch (e) {
      setProblem(errorText(e));
    }
  };

  const undoLastAi = async () => {
    if (!activeUndo || !bodyCol) return;
    const k = cellKey(row.id, bodyCol);
    if ((editGenRef.current[k] ?? 0) !== activeUndo.editGen) {
      setProblem(t("正文在助理修改后已有新编辑，无法直接撤销"));
      return;
    }
    setProblem("");
    try {
      await saveCell(row.id, bodyCol, activeUndo.beforeText, activeUndo.appliedRev ?? bodyState.baseRev);
      setUndoBuf((m) => {
        const copy = { ...m };
        delete copy[activeBodyKey];
        return copy;
      });
    } catch (e) {
      setProblem(errorText(e));
    }
  };

  const locked = saving || committing;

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
        <button className="icon-btn sm" disabled={locked} onClick={() => void handleClose()} title={t("关闭")} aria-label={t("关闭")}>
          <X size={15} />
        </button>
      </div>

      <div className="compose-body">
        <div className="compose-nav">
          <div className="mail-actions" style={{ marginTop: 0 }}>
            <button
              className="btn sm ghost"
              disabled={rows.length <= 1 || locked}
              onClick={() => void navigateRow(-1)}
            >
              <ChevronLeft size={14} />
              {t("上一位")}
            </button>
            <button
              className="btn sm ghost"
              disabled={rows.length <= 1 || locked}
              onClick={() => void navigateRow(1)}
            >
              {t("下一位")}
              <ChevronRight size={14} />
            </button>
          </div>
          <select className="input" style={{ width: "auto" }} disabled={locked} value={step} onChange={(e) => setStep(Number(e.target.value))}>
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
          <select
            className="input"
            style={{ flex: 1 }}
            disabled={locked}
            value={subjectCol}
            onChange={(e) => void switchColumn("subject", e.target.value)}
          >
            <option value="">{t("选择主题列")}</option>
            {cols.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <select
            className="input"
            style={{ flex: 1 }}
            disabled={locked}
            value={bodyCol}
            onChange={(e) => void switchColumn("body", e.target.value)}
          >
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
            disabled={!subjectCol || committing}
            readOnly={committing}
            value={subjectDraft}
            onChange={(e) => subjectCol && updateLocalDraft(row, subjectCol, e.target.value)}
            onBlur={() => {
              const d = subjectCol ? draftsRef.current[cellKey(row.id, subjectCol)] : undefined;
              if (subjectCol && d?.dirty && !committingRef.current) {
                void saveCell(row.id, subjectCol, d.text).catch((e) => setProblem(errorText(e)));
              }
            }}
          />
        </label>

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
          <span>{t("邮件正文")}</span>
          <div className="mail-actions" style={{ marginTop: 0 }}>
            {activeUndo !== undefined && (
              <button className="btn sm ghost" disabled={locked} onClick={() => void undoLastAi()}>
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
              <button className="btn sm primary" disabled={locked} onClick={() => void applyConflictCandidate()}>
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
            disabled={!bodyCol || committing}
            readOnly={committing}
            value={bodyDraft}
            onChange={(e) => bodyCol && updateLocalDraft(row, bodyCol, e.target.value)}
            onSelect={(e) =>
              setSelRange({ start: e.currentTarget.selectionStart, end: e.currentTarget.selectionEnd })
            }
            onBlur={() => {
              const d = bodyCol ? draftsRef.current[cellKey(row.id, bodyCol)] : undefined;
              if (bodyCol && d?.dirty && !committingRef.current) {
                void saveCell(row.id, bodyCol, d.text).catch((e) => setProblem(errorText(e)));
              }
            }}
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
              disabled={busy || locked || !bodyCol}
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
              disabled={busy || locked || !bodyCol || !bodyDraft.trim()}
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
                  activeRequestIdRef.current = null;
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
              disabled={busy || locked || !bodyCol}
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
              disabled={busy || locked || !bodyCol || !prompt.trim()}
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
            disabled={locked}
            onClick={() =>
              void withCommitLock(async () => {
                await persistDraft();
                toast(t("草稿已保存"));
              })
            }
          >
            {t("保存草稿")}
          </button>
          <button
            className="btn sm primary"
            disabled={locked}
            onClick={() => void handleApprove()}
          >
            {t("进入审批预览")}
          </button>
        </div>
      </div>
    </aside>
  );
}
