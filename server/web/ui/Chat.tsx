import { packScope } from "../../src/org/packScope";
import { DailyPacks } from "./DailyPacks";
import { downloadRun } from "../lib/appFile";
import { canMakeApp, openApps } from "../lib/lightApps";
import { AppWindow } from "lucide-react";
import { retryPlan } from "../../src/retry";
import { ComposerInput, ComposerSend } from "./ComposerInput";
import { ShareDialog } from "./LinkSharing";
import { Link2 } from "lucide-react";
import { Component, Fragment, useImperativeHandle, type Ref, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useCopyFeedback } from "../lib/useCopyFeedback";
import { draftSlot } from "../lib/drafts";
import { HtmlCard, isHtmlFile } from "./HtmlPreview";
import { Link, useLocation } from "wouter";
import {
  Table2, ArrowDown, Square, Plus, ChevronRight, ChevronDown, Info, CircleAlert, AlarmClock, FileText, Download, X, Loader2,
  MoreHorizontal, Pencil, Trash2, ShieldCheck, Smartphone, NotebookPen, Copy, Check, TextCursorInput,
} from "lucide-react";
import { MicButton, VoiceMeter, voiceStatus } from "./Voice";
import { clearDictationDraft, loadDictationDraft } from "../lib/dictationSession";
import { EffortPicker, effortLabel, effortToSend, useEffortChoice, useEffortChoices } from "./Effort";
import { ExecutionModePicker, executionModeLabel, executionModeToSend, useExecutionMode } from "./ExecutionMode";
import { QuestionCard } from "./QuestionCard";
import { API, auth, markFreshConversation, newID, saveBlob, openBlob, previewType, type ChatMessage, type PendingCall, type RunRecord, type OutputFile, type Attachment } from "../lib/api";
import type { ConversationSubject, MessageContext } from "../../src/protocol";
import { chatRows } from "../lib/chatRows";
import { callKey, runClock, touchedSince, useStore } from "../lib/store";
import { pinMenuItem, usePins } from "../lib/pins";
import { isLocalReadTool, localReadMode } from "../lib/localRead";
import { sync } from "../lib/sync";
import { toolIcon, toolSubject, toolTitle, webExecutable, runWebTool } from "../lib/tools";
import { runShellTool, shellExecutable } from "../lib/shellTools";
import { kindOf, process, type Draft } from "../lib/attachments";
import { Markdown, MarkdownFiles } from "../markdown/Markdown";
import { isMarkdownFile } from "../lib/chatFiles";
import { ChatFilesHost, type ChatFile } from "./ChatFiles";
import { SaveToNote } from "./notes/SaveToNote";
import { NotesAPI, type NoteMeta } from "../lib/notes";
import { ClipContext } from "../lib/clipContext";
import { clipFile, clipLabel } from "../lib/clip";
import { AuthImage, Lightbox, Modal, TopBar, errorText, formatSize, toast, useConfirm, askConfirm, useEscape } from "./common";
import { plainMarkdownTitle } from "../../src/notes/paths";
import { t } from "../lib/i18n";
import { RUN_CHECK, beginPreparing, checkRun, deliver, discardMessage, failedMessage, useOutbox, usePreparing } from "../lib/outbox";
import symbol from "../symbol.svg";

const EMPTY: ChatMessage[] = [];
/// 只有用户消息、没有任何错误/取消提示时，延迟判定为遗留未回复消息，避免发送回执与 WS run 推送之间的瞬间误闪「重试」
const ORPHAN_RETRY_DELAY_MS = 2000;

/// 选中文字的简短显示：去掉列表、待办、标题标记，过长截断
export function selectionLabel(t: string, n: number): string {
  const s = t.replace(/^\s*(#{1,6}\s+|[-*+]\s+(\[.\]\s+)?|\d+[.)]\s+|>\s*)/gm, "").replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, n) + "…" : s;
}

/// 发一条用户消息（对话页、首页和 Agent 侧栏共用）。id 为空时新建对话，onCreated 收到新对话的 id。
/// 消息先显示出来，再做 prepare（首页要先记进手帐，拿到最新的手帐）和发送，用户按下发送马上能看到自己的话
export async function sendChat(o: {
  localEvidence?: string; onMessage?:(id:string)=>void;
  id?: string; text: string; attachments: Attachment[]; effort: ChatMessage["effort"];
  executionMode?: ChatMessage["executionMode"];
  context?: MessageContext | null; subject?: ConversationSubject | null; onCreated?: (id: string) => void;
  onAccepted?: (convId: string, messageId: string) => void;
  prepare?: () => Promise<{ context?: MessageContext | null; subject?: ConversationSubject | null; newConversation?: boolean } | void>;
}): Promise<string> {
  let convId = o.id ?? newID();
  let endPreparing = beginPreparing(convId);
  let msg: ChatMessage = {
    id: newID(), role: "user", text: o.text, toolCalls: [], isError: false, isNote: false, createdAt: Date.now(),
    attachments: o.attachments.length ? o.attachments : null, effort: o.effort ?? null,
    ...(o.executionMode && o.executionMode !== "default" ? { executionMode: o.executionMode } : {}),
    context: o.context ?? null,
  };
  o.onMessage?.(msg.id);
  const st = useStore.getState();
  let shown: "new" | "direct" | "queued";
  const showNew = (subject: ConversationSubject | null) => {
    useStore.setState((s) => ({ messages: { ...s.messages, [convId]: [msg] } }));
    useStore.getState().upsertConversation({ id: convId, title: t("新对话"), createdAt: msg.createdAt, updatedAt: msg.createdAt, subject });
    o.onCreated?.(convId);
  };
  try {
    if (!o.id) {
      shown = "new";
      showNew(o.subject ?? null);
    } else if (!st.runs[convId]) {
      // 没有任务在跑：直接显示；有任务在跑时是插话，等服务端插入后再显示（先放在「等待插入」里）
      shown = "direct";
      st.upsertMessage(convId, msg);
    } else {
      shown = "queued";
      const r = st.runs[convId]!;
      st.setRun(convId, { ...r, queued: [...(r.queued ?? []), msg] });
    }
    const p = o.prepare ? await o.prepare() : undefined;
    if (p) {
      const prev = msg;
      msg = { ...msg, context: p.context !== undefined ? p.context : msg.context };
      const s = useStore.getState();
      if (p.newConversation && shown !== "new") {
        // 换到新对话（首页过了零点）：把刚显示的消息挪过去
        if (shown === "direct") s.removeMessage(convId, prev.id);
        else { const r = s.runs[convId]; if (r) s.setRun(convId, { ...r, queued: (r.queued ?? []).filter((m) => m.id !== prev.id) }); }
        convId = newID();
        endPreparing();
        endPreparing = beginPreparing(convId);
        shown = "new";
        showNew(p.subject ?? o.subject ?? null);
      } else if (shown === "queued") {
        const r = s.runs[convId];
        if (r) s.setRun(convId, { ...r, queued: (r.queued ?? []).map((m) => (m.id === msg.id ? msg : m)) });
      } else {
        s.upsertMessage(convId, msg);
        if (shown === "new" && p.subject !== undefined) {
          const c = s.conversations.find((x) => x.id === convId);
          if (c) s.upsertConversation({ ...c, subject: p.subject });
        }
      }
    }
    if (shown === "new") markFreshConversation(convId);
    await deliver({ convId, message: msg, localEvidence: o.localEvidence, fresh: shown === "new" }, o.onAccepted);
  } catch (e) {
    failedMessage({ convId, message: msg, fresh: shown! === "new" }, e);
  } finally {
    endPreparing();
  }
  return convId;
}

export function ConversationMenu({ id, title }: { id: string; title: string }) {
  const [open, setOpen] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [, navigate] = useLocation();
  const confirm = useConfirm();
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [open]);
  useEscape(() => { setOpen(false); triggerRef.current?.focus(); }, open);

  const pinned = usePins((s) => s.items.some((x) => x.kind === "conv" && x.id.toUpperCase() === id.toUpperCase()));
  const pin = pinMenuItem({ kind: "conv", id }, pinned);
  const [busy, setBusy] = useState(false);
  const [removeError, setRemoveError] = useState("");
  const remove = async () => {
    setOpen(false);
    setRemoveError("");
    setBusy(true);
    try {
      const linked = (await API.tasks()).find(task => task.convId === id);
      let pause = !!linked?.enabled;
      const body = <>
        {t("对话里的附件和生成的文件也会一起删除，无法恢复。")}
        {linked && <p>{t("定时任务「{title}」会获得一个新的空对话。", { title: linked.title })}</p>}
        {linked?.enabled && <label><input type="checkbox" defaultChecked onChange={e => { pause = e.target.checked; }} />
          {t("同时停用任务。取消勾选后，任务仍会按计划执行。")}</label>}
      </>;
      if (!(await confirm.ask(t("永久删除这个对话？"), { body, confirm: t("永久删除"), danger: true }))) return;
      await API.remove(id, linked ? { taskId: linked.id, taskRevision: String(linked.revision ?? 0), taskAction: pause ? "pause" : "keep" } : undefined);
      useStore.getState().removeConversation(id);
      navigate("/", { replace: true });
    } catch (e) { setRemoveError(errorText(e)); }
    finally { setBusy(false); }
  };
  const closeRename = () => { setRenaming(null); requestAnimationFrame(() => triggerRef.current?.focus()); };
  const saveRename = async () => {
    if (!renaming?.trim() || busy) return;
    setBusy(true);
    try {
      await API.rename(id, renaming.trim());
      closeRename();
    } catch (e) { toast(errorText(e)); }
    finally { setBusy(false); }
  };

  return (
    <div ref={ref} style={{ position: "relative" }}>
      <button ref={triggerRef} className="icon-btn" onClick={() => setOpen(!open)} aria-label={t("更多")} aria-expanded={open} aria-haspopup="menu"><MoreHorizontal size={18} /></button>
      {open && (
        <div className="list" style={{ position: "absolute", right: 0, top: 36, zIndex: 20, minWidth: 140, boxShadow: "var(--shadow)", padding: 4 }}>
          <button className="btn ghost sm" style={{ width: "100%", justifyContent: "flex-start" }} onClick={() => { setOpen(false); pin.run(); }}><pin.icon size={14} />{pin.label}</button>
          <button className="btn ghost sm" style={{ width: "100%", justifyContent: "flex-start" }} onClick={() => { triggerRef.current?.focus(); setOpen(false); setRenaming(title); }}><Pencil size={14} />{t("重命名")}</button>
          <button className="btn ghost sm" style={{ width: "100%", justifyContent: "flex-start" }} onClick={() => { triggerRef.current?.focus(); setOpen(false); setExporting(true); }}><NotebookPen size={14} />{t("存为笔记")}</button>
          <button className="btn ghost sm" style={{ width: "100%", justifyContent: "flex-start" }} onClick={() => { triggerRef.current?.focus(); setOpen(false); setSharing(true); }}><Link2 size={14} />{t("链接分享")}</button>
          <button className="btn ghost sm" style={{ width: "100%", justifyContent: "flex-start", color: "var(--danger)" }} disabled={busy} onClick={() => void remove()}><Trash2 size={14} />{t("永久删除")}</button>
        </div>
      )}
      {renaming !== null && (
        <Modal title={t("重命名")} onClose={() => { if (!busy) closeRename(); }} actions={<>
          <button className="btn ghost" disabled={busy} onClick={closeRename}>{t("取消")}</button>
          <button className="btn primary" disabled={busy || !renaming.trim()} onClick={() => void saveRename()}>{t("保存")}</button>
        </>}>
          <input className="input" autoFocus disabled={busy} value={renaming} onChange={(e) => setRenaming(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void saveRename(); } }} />
        </Modal>
      )}
      {sharing && <ShareDialog key={id} target={{ kind: "chat", source: id }} close={() => setSharing(false)} />}
      {exporting && <SaveToNote convId={id} defaultTitle={title} onClose={() => setExporting(false)} />}
      {removeError && <Modal title={t("删除失败")} onClose={() => setRemoveError("")}
        actions={<button className="btn" onClick={() => setRemoveError("")}>{t("关闭")}</button>}>
        <p role="alert">{removeError}</p></Modal>}
      {confirm.node}
    </div>
  );
}

// MARK: 消息列表

// Limit initial markdown work. Older history remains available in full pages.
const INITIAL_MESSAGES = 64;
const MESSAGE_PAGE = 160;

export function MessageList({ id, messages, run, loading, onImage, empty, onInsert, onSend, onOpenFile, renderAfter, wrapMessage }: {
  renderAfter?: (message: ChatMessage) => ReactNode;
  wrapMessage?: (message: ChatMessage, content: ReactNode) => ReactNode;
  onSend?: (text: string, attachments: Attachment[], effort: ChatMessage["effort"]) => Promise<void | boolean>;
  onOpenFile?: (file: ChatFile) => void;
  id?: string; messages: ChatMessage[]; run: RunRecord | null; loading: boolean; onImage: (url: string) => void;
  /// 新对话时显示的内容（默认是欢迎语）
  empty?: ReactNode;
  /// 回答下面加「插入到笔记」（Agent 侧栏用）
  onInsert?: (text: string) => void;
}) {
  const outbox = useOutbox(s => s.items).filter(e => e.convId === id);
  const failed = outbox.filter(e => !e.sending);
  const retry = failed[0];
  const resend = async () => {
    for (const entry of failed) {
      if (entry.fresh) markFreshConversation(entry.convId);
      if (!await deliver(entry)) break;
    }
  };
  const sending = outbox.some(e => e.sending);
  const preparing = usePreparing(s => !!(id && s.ids[id]));
  const inOutbox = outbox.length > 0;
  const [effort] = useEffortChoice();
  const effortChoices = useEffortChoices();
  const last = messages.at(-1);
  // 记录刚刚还在发送队列中的最后一条用户消息，防止慢网（>2s）回执刚清空队列、WS run 晚到几十毫秒时仍误闪「重试」
  const seenInFlightId = useRef<string | null>(null);
  if ((preparing || inOutbox) && last?.role === "user" && !last.isNote) seenInFlightId.current = last.id;
  // 出错或取消后立即显示「重试」；仅剩用户消息且无运行任务时，排除在途发送和短时回执/推送空窗，避免发送后先误闪「重试」
  const afterTerminalNote = !run && !preparing && !inOutbox && !!last?.isNote && (last.noteKind === "error" || last.noteKind === "cancelled");
  const orphanUserId = !run && !preparing && !inOutbox && last?.role === "user" && !last.isNote ? last.id : null;
  const justLeftInFlight = !!orphanUserId && seenInFlightId.current === orphanUserId;
  const orphanStale = !!orphanUserId && !justLeftInFlight && !!last && (Date.now() - last.createdAt) >= ORPHAN_RETRY_DELAY_MS;
  const [orphanReadyId, setOrphanReadyId] = useState<string | null>(null);
  useEffect(() => {
    if (!orphanUserId) { setOrphanReadyId(null); return; }
    if (orphanStale) { setOrphanReadyId(orphanUserId); return; }
    setOrphanReadyId(null);
    const wait = justLeftInFlight ? ORPHAN_RETRY_DELAY_MS : ORPHAN_RETRY_DELAY_MS - Math.max(0, Date.now() - (last?.createdAt ?? Date.now()));
    const timer = window.setTimeout(() => {
      if (seenInFlightId.current === orphanUserId) seenInFlightId.current = null;
      setOrphanReadyId(orphanUserId);
    }, Math.max(0, wait));
    return () => clearTimeout(timer);
  }, [orphanUserId, orphanStale, justLeftInFlight, last?.createdAt]);
  const canRetry = afterTerminalNote || (!!orphanUserId && (orphanStale || orphanReadyId === orphanUserId));
  const afterError = canRetry ? retryPlan(messages).kind : "none";
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const inner = useRef<HTMLDivElement>(null);
  const lastTop = useRef(0);
  const jump = useRef<HTMLButtonElement>(null);
  const latest = () => {
    stick.current = true;
    const el = scroller.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
    }
    if (jump.current) jump.current.hidden = true;
  };
  // 漏收结束事件时不让「运行中」一直留着：只在这个对话开着、页面可见、显示运行中时定时核对
  const running = !!run;
  useEffect(() => {
    if (!id || !running) return;
    let checking = false;
    const check = () => {
      if (checking || document.visibilityState !== "visible") return;
      checking = true;
      void checkRun(id).catch(() => undefined).finally(() => { checking = false; });
    };
    const timer = window.setInterval(check, RUN_CHECK.every);
    document.addEventListener("visibilitychange", check);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", check); };
  }, [id, running]);
  // 仅限制渲染，完整消息仍留在 store 中供工具结果、搜索和导出使用。
  const [history, setHistory] = useState<{ id?: string; first: string }>();
  const offset = history && history.id === id ? messages.findIndex(m => m.id === history.first) : -1;
  const first = offset >= 0 ? offset : Math.max(0, messages.length - INITIAL_MESSAGES);
  const anchor = useRef<{ id?: string; bottom: number } | null>(null);
  // 更早的消息：本地已有的先多显示一页；本地到头了、服务器还有，就再读一页下来
  const more = useStore((s) => (id ? !!s.more[id] : false));
  const [fetching, setFetching] = useState(false);
  const earlier = async () => {
    const el = scroller.current;
    if (!el || fetching) return;
    let list = messages, at = first;
    if (!at) {
      if (!more || !id || !messages.length) return;
      setFetching(true);
      try { list = await useStore.getState().loadEarlier(id); } catch { return; } finally { setFetching(false); }
      at = list.findIndex((m) => m.id === messages[0].id);
      if (at <= 0) return;
    }
    anchor.current = { id, bottom: el.scrollHeight - el.scrollTop };
    setHistory({ id, first: list[Math.max(0, at - MESSAGE_PAGE)].id });
  };

  const { rows, currentProcess } = useMemo(() => chatRows(messages.slice(first)), [messages, first]);
  const queued = (run?.queued ?? []).filter((q) => !messages.some((m) => m.id === q.id) && !outbox.some(e => e.message.id === q.id && e.waiting));

  // 在底部附近时跟随新内容滚动；用户往上翻时不打扰（12px 容差兼容 125%/150% 分数 DPI 与 Android 高 DPR 亚像素取整）
  const onScroll = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    lastTop.current = el.scrollTop;
    stick.current = distance <= 12;
    // 滚动时只更新按钮，避免重新渲染长消息列表。
    if (jump.current && jump.current.hidden !== stick.current) jump.current.hidden = stick.current;
  }, []);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && anchor.current && anchor.current.id === id) {
      el.scrollTop = el.scrollHeight - anchor.current.bottom;
      stick.current = false;
    }
    anchor.current = null;
  }, [history, id]);
  // 思考过程每帧都会重绘。只在尺寸变化时跟随，手指刚上滑、滚动事件还没到时也不拉回。
  const hasList = !!id || messages.length > 0;
  useLayoutEffect(() => {
    const el = scroller.current, content = inner.current;
    if (!el || !content) return;
    const observer = new ResizeObserver(() => {
      if (!stick.current || el.scrollTop < lastTop.current - 2) return;
      if (el.scrollHeight - el.clientHeight - el.scrollTop > 1) el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
    });
    observer.observe(content);
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasList]);
  // 自己刚发出的消息：无论翻到哪里都回到底部
  const lastUser = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "user") return messages[i].id;
  }, [messages]) ?? queued[queued.length - 1]?.id;
  const previousUser = useRef(lastUser);
  useLayoutEffect(() => {
    // A knowledge stream replaces its temporary question ID on completion.
    // Preserve the reader's position when the same turn becomes durable.
    if (id || previousUser.current !== "pending-question") latest();
    previousUser.current = lastUser;
  }, [id, lastUser]);

  if (!id && !messages.length) {
    if (empty) return <div className="chat">{empty}</div>;
    return (
      <div className="chat">
        <div className="welcome"><div><img src={symbol} alt="" /><h2>{t("有什么可以帮你？")}</h2><p>{t("任务在云端运行，关掉网页也会继续。")}</p></div></div>
      </div>
    );
  }

  return (
    <ChatFilesHost messages={messages} onOpen={onOpenFile}>
    <div className="chat" ref={scroller} onScroll={onScroll}
      onClickCapture={event => {
        if (!(event.target instanceof Element) || !event.target.closest(".chat-process summary")) return;
        // 展开详情本身会触发 ResizeObserver，先暂停跟随，再根据展开后的高度恢复。
        stick.current = false;
      }}>
      <div className="chat-inner" ref={inner}>
        {loading && <div className="working"><i />{t("正在加载…")}</div>}
        {(first > 0 || more) && <button className="more-rows" disabled={fetching} onClick={() => void earlier()}>{fetching ? t("正在加载…") : t("查看更早的消息")}</button>}
        {rows.map((row) => {
          if (row.kind === "process") return (
            <ClipContext.Provider key={`process-${row.id}`} value={id ?? null}>
              <Reasoning afterToggle={onScroll} steps={row.steps} run={row.id === currentProcess ? run : null} />
              {row.steps.flatMap(m => m.toolCalls.filter(c => NotesAPI.isLocalNoteWrite(c.name)).map(c => {
                const result = row.steps.find(step => step.role === "tool" && step.toolCallId === c.id);
                if (result?.isError) return <div key={c.id} className="error-text">{t("笔记未保存到本机")}</div>;
                return c.name === "note_create" && result && c.arguments
                  ? <LocalNoteLink key={c.id} args={c.arguments} result={result} /> : null;
              }))}
            </ClipContext.Provider>
          );
          const m = row.message;
          const element = <RowBoundary key={m.id}><MessageRow m={m} convId={id} onImage={onImage} onInsert={onInsert} /></RowBoundary>;
          return <Fragment key={m.id}>{wrapMessage ? wrapMessage(m,element) : element}{renderAfter?.(m)}</Fragment>;
        })}
        {id && onSend && !run && last?.isNote && last.noteKind === "max_steps" && (
          <button className="btn primary sm" onClick={() => void onSend(t("继续"), [], effortToSend(effort, effortChoices))}>
            {t("继续")}
          </button>
        )}
        {id && !run && afterError === "retry" && <RetryRun convId={id} />}
        {id && !run && afterError === "resend" && <div className="run-retry"><span className="hint">{t("请重新发送这条消息")}</span></div>}
        {queued.map((q) => (
          <div key={q.id} className="msg-user">
            <div className="bubble" style={{ opacity: 0.7 }}>{q.text}</div>
            <div className="msg-label">{t("等助理这一步做完后插入")}</div>
          </div>
        ))}
        {outbox.filter(e => e.waiting).map(e => (
          <div key={e.message.id + "-waiting"} className="msg-user" role="status">
            {!messages.some(m => m.id === e.message.id) && !queued.some(m => m.id === e.message.id) &&
              <div className="bubble">{e.message.text || e.message.attachments?.map(a => a.filename).join(", ")}</div>}
            <div className="msg-label">{t("已排队，当前回复结束后自动发送")}
              <button className="btn sm ghost" onClick={() => discardMessage(e.message.id)}>{t("取消排队")}</button>
            </div>
          </div>
        ))}
        {retry && <div className="send-error" role="alert">
          {failed.map(e => (failed.length > 1 || !messages.some(m => m.id === e.message.id)) && <p key={e.message.id}>{e.message.text || e.message.attachments?.map(a => a.filename).join(", ")}</p>)}
          <span>{retry.error ? t("发送失败：{error}", { error: retry.error }) : t("消息尚未确认")}</span>
          <button className="btn sm" disabled={sending} onClick={() => void resend()}>{failed.length > 1 ? t("按顺序重发") : t("重新发送")}</button>
          <button className="btn sm ghost" onClick={async () => {
            if (await askConfirm(t("放弃这条未确认的消息？"), { confirm: t("放弃"), danger: true })) discardMessage(retry.message.id);
          }}>{failed.length > 1 ? t("放弃第一条") : t("放弃发送")}</button>
        </div>}
        {/* 回答已经在出字时不再挂着「思考中…」；别的状态（搜索、撰写、重试……）照常显示 */}
        {id && !run && !retry && (preparing || sending || justLeftInFlight) && (
          <div className="working" role="status"><i />{t("准备中…")}</div>
        )}
        {id && run && run.state === "running" && !run.pending.length && <QuietTime run={run} last={last} />}
        {id && run && <RunFooter convId={id} run={run} showStatus={!currentProcess
          && !(last?.role === "assistant" && !!last.text && !last.isNote && (!run.status || run.status === "思考中…" || run.status === t("思考中…")))} />}
      </div>
      <div className="chat-jump">
        <button hidden ref={jump} type="button" onClick={latest} title={t("回到最新消息")} aria-label={t("回到最新消息")}><ArrowDown size={18} /></button>
      </div>
    </div>
    </ChatFilesHost>
  );
}

/// 一条消息渲染出错（内容格式异常等）只影响这一条，其余对话照常显示
class RowBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: unknown) { console.error(error); }
  render() {
    return this.state.failed ? <div className="msg-note msg-note-error" role="alert"><CircleAlert size={15} />{t("这条消息无法显示")}</div> : this.props.children;
  }
}

/// 任务出错结束后的「重试」：从最后一条用户消息重新开始，不重复发送
function RetryRun({ convId }: { convId: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <div className="run-retry">
      <button className="btn primary sm" disabled={busy} onClick={() => {
        setBusy(true); setError("");
        const since = runClock();
        API.retry(convId)
          .then((r) => { if (r.run && !touchedSince(convId, since)) useStore.getState().setRun(convId, r.run); })
          .catch((e) => setError((e as Error).message))
          .finally(() => setBusy(false));
      }}>{t("重试")}</button>
      {error && <span className="error-text" role="alert">{error}</span>}
    </div>
  );
}

const MessageRow = memo(function MessageRow({ m, convId, onImage, onInsert }: { m: ChatMessage; convId?: string; onImage: (url: string) => void; onInsert?: (text: string) => void }) {
  if (m.isNote) {
    if (m.providerSetup) return <div className="msg-note msg-note-error" role="alert"><CircleAlert size={15} />
      <Link href="/settings#providers">{m.text}</Link></div>;
    if (m.noteKind === "error") return <div className="msg-note msg-note-error" role="alert"><CircleAlert size={15} /><Markdown text={m.text} className="note-md" /></div>;
    const noteText = m.noteKind === "cancelled" && m.text === "已停止生成" ? t("已停止生成") : m.text;
    return <div className="msg-note"><Info size={14} /><Markdown text={noteText} className="note-md" /></div>;
  }
  if (m.role === "user") {
    const atts = m.attachments ?? [];
    const images = atts.filter((a) => a.kind === "image" && a.fileKey);
    const others = atts.filter((a) => !(a.kind === "image" && a.fileKey));
    return (
      <div className="msg-user">
        {m.origin === "scheduled" && <div className="msg-label"><AlarmClock size={12} />{t("定时任务")}</div>}
        {(effortLabel(m.effort) || executionModeLabel(m.executionMode)) && (
          <div className="msg-label">
            {[executionModeLabel(m.executionMode), effortLabel(m.effort)].filter(Boolean).join(" · ")}
          </div>
        )}
        {images.length > 0 && <div className="thumbs">{images.map((a) => <AuthImage key={a.id} k={a.fileKey!} className="thumb" alt={a.filename} onClick={onImage} />)}</div>}
        {others.length > 0 && <div className="files" style={{ justifyContent: "flex-end" }}>{others.map((a) => <AttachmentCard key={a.id} a={a} />)}</div>}
        {m.text && <div className="bubble">{m.text}</div>}
        {m.context?.selection && <div className="msg-label" title={m.context.selection}>{t("针对选中的「{text}」", { text: selectionLabel(m.context.selection, 24) })}</div>}
      </div>
    );
  }
  if (m.role === "tool") return (
    <ClipContext.Provider value={convId ?? null}>
      <div className="files">
        {m.createdTable && !m.isError && (
          <Link className="btn sm" href={`/tables/${encodeURIComponent(m.createdTable.id)}`}>
            <Table2 size={15} />{t("打开表格")} · {m.createdTable.name}
          </Link>
        )}
        {m.files?.map((f) => <FileCard key={f.id} f={f} />)}
      </div>
    </ClipContext.Provider>
  );
  // assistant（里面的代码块、文件可以单独存到笔记）
  return (
    <ClipContext.Provider value={convId ?? null}>
    <div className="msg-assistant">
      {m.isError
        ? <div className="msg-error">{m.text}</div>
        : m.text && <Markdown text={m.text} />}
      {(m.files?.length ?? 0) > 0 && <div className="files">{m.files!.map((f) => <FileCard key={f.id} f={f} />)}</div>}
      {convId && m.text && !m.isError && <MessageTools convId={convId} m={m} onInsert={onInsert} />}
    </div>
    </ClipContext.Provider>
  );
});

/// 回答下面的小工具：复制、存为笔记
const MessageTools = memo(function MessageTools({ convId, m, onInsert }: { convId: string; m: ChatMessage; onInsert?: (text: string) => void }) {
  function makeApp() {
    const messages = useStore.getState().messages[convId] ?? [];
    const end = messages.findIndex(x=>x.id===m.id);
    const turns = messages.slice(0,end+1).filter(x=>x.role==="user" && !x.isNote && !x.isError);
    openApps({kind:"chat", questions:turns.map((q,i)=>({conv:convId,id:q.id,text:q.text,selected:i===turns.length-1}))});
  }
  const [saving, setSaving] = useState(false);
  const { result, copy } = useCopyFeedback();
  // 仅在点击「存为笔记」打开弹窗时计算标题，避免流式输出期间每帧对全文跑 9 个正则
  const title = useMemo(() => (saving ? plainMarkdownTitle(m.text, 40) : ""), [saving, m.text]);
  // 插入到笔记：这一轮生成的文件（图表、网页…）先复制进笔记附件，一起插入
  const insert = async () => {
    const names = await NotesAPI.chatFiles(convId, m.id).catch(() => [] as string[]);
    onInsert?.(m.text + names.map((n) => `\n\n![[${n}]]`).join(""));
  };
  return (
    <div className="msg-tools">
      <button className="icon-btn" title={t("复制 Markdown")} aria-label={t("复制")} onClick={() => void copy(m.text)}>
        {result === "copied" ? <Check size={14} /> : <Copy size={14} />}
      </button>
      {onInsert && <button className="icon-btn" title={t("写到笔记（选中处或光标处，先显示改动）")} aria-label={t("写到笔记")} onClick={() => void insert()}><TextCursorInput size={14} /></button>}
      <button className="icon-btn" title={t("存为笔记")} aria-label={t("存为笔记")} onClick={() => setSaving(true)}><NotebookPen size={14} /></button>
      {m.appRun?.filename && m.role==="assistant" && <button className="icon-btn" title={m.appRun.filename} aria-label={t("下载应用成果")}
        onClick={()=>void downloadRun(m.appRun!.run).catch(e=>toast(errorText(e)))}><Download size={14}/></button>}
      {m.appRun && m.role === "assistant" && canMakeApp() && (
        <button className="btn ghost sm" title={t("打开应用")} aria-label={t("打开应用")}
          onClick={() => openApps({ kind: "library", id: m.appRun!.id })}>
          <AppWindow size={14} />{t("打开应用")}
        </button>
      )}
      {canMakeApp() && <button className="icon-btn" title={t("做成小应用")} aria-label={t("做成小应用")} onClick={makeApp}><AppWindow size={14}/></button>}
      <span className={`copy-status ${result}`} role="status">{result === "copied" ? t("已复制") : result === "failed" ? t("复制失败，请手动复制") : ""}</span>
      {saving && <SaveToNote convId={convId} messageIds={[m.id]} defaultTitle={title} onClose={() => setSaving(false)} />}
    </div>
  );
});

/// 等用户点「允许」或回答提问卡片的调用（已经提交、还没收到服务器更新的不算）
const needsAnswer = (run: RunRecord, p: PendingCall, handled: Record<string, true>) =>
  (p.kind === "approval" || p.confirm || p.name === "ask_user_question") && !handled[callKey(run, p)];

function QuietTime({ run, last }: { run: RunRecord; last?: ChatMessage }) {
  const [seconds, setSeconds] = useState(0);
  const done = Object.keys(run.results ?? {}).length;
  const progressKey = `${run.convId}:${run.updatedAt}:${run.status ?? ""}:${done}:${last?.id ?? ""}:${last?.text.length ?? 0}:${last?.reasoning?.length ?? 0}`;
  const lastKeyRef = useRef(progressKey);
  const lastActiveRef = useRef(Date.now());
  if (lastKeyRef.current !== progressKey) {
    lastKeyRef.current = progressKey;
    lastActiveRef.current = Date.now();
    if (seconds !== 0) setSeconds(0);
  }
  useEffect(() => {
    const timer = window.setInterval(() => {
      const elapsed = Math.floor((Date.now() - lastActiveRef.current) / 1000);
      setSeconds((prev) => (elapsed >= 15 ? elapsed : prev !== 0 ? 0 : prev));
    }, 5000);
    return () => window.clearInterval(timer);
  }, []);
  if (seconds < 15) return null;
  return <div className="working"><span>{t("{n} 秒未收到新进度", { n: seconds })}{seconds >= 90 && <> · {t("可继续等待，或停止后重试")}</>}</span></div>;
}

const Reasoning = memo(function Reasoning({ steps, run, afterToggle }: { steps: ChatMessage[]; run: RunRecord | null; afterToggle: () => void }) {
  const [open, setOpen] = useState(false);
  const handled = useStore((s) => s.handled);
  const toggled = useRef(false);
  useLayoutEffect(() => {
    if (toggled.current) { toggled.current = false; afterToggle(); }
  }, [open, afterToggle]);
  const asking = run?.pending?.some((p) => needsAnswer(run, p, handled));
  return (
    <details className="reasoning chat-process" onToggle={(e) => { toggled.current = true; setOpen(e.currentTarget.open); }}>
      <summary>
        <ChevronRight size={14} className="chev" />
        {run ? <span className="working"><i />{asking ? t("需要你确认") : liveStatus(run)}</span> : t("思考过程")}
      </summary>
      {open && <ProcessSteps steps={steps} run={run} />}
      {open && run && !asking && <div className="working" role="status"><i />{liveStatus(run)}</div>}
    </details>
  );
}, (a, b) => a.run === b.run && a.afterToggle === b.afterToggle && a.steps.length === b.steps.length && a.steps.every((s, i) => s === b.steps[i]));

// 只显示本机真实存在的笔记。旧版对话中已成功新建的文章在首次查看时迁入，
// 不从分享导入的对话执行写入，也不恢复用户已删除的笔记。
function LocalNoteLink({ args, result }: { args: string; result: ChatMessage }) {
  const convId = useContext(ClipContext);
  const own = useStore(s => s.conversations.some(c => c.id === convId && !c.imported));
  const [note, setNote] = useState<NoteMeta | null>(null);
  const [failed, setFailed] = useState(false);
  const callId = result.toolRequestId ?? result.toolCallId;
  const legacy = result.toolName === "note_create" && result.text.startsWith("已新建「");
  useEffect(() => {
    if (!convId || !callId) return;
    let active = true;
    void NotesAPI.assistantNote(convId, callId, "note_create", args)
      .then(async r => {
        if (!active || r.deleted) return;
        const saved = r.note ?? (legacy && own
          ? await NotesAPI.saveAssistantNote(convId, callId, "note_create", args, true) : null);
        if (active) setNote(saved);
      })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [convId, callId, args, legacy, own]);
  if (failed) return <div className="error-text">{t("无法打开本机笔记")}</div>;
  return note && <Link href={`/notes/${note.id}`} style={{ overflowWrap: "anywhere" }}>
    <NotebookPen size={14} /> {note.path}
  </Link>;
}

function ProcessSteps({ steps, run }: { steps: ChatMessage[]; run: RunRecord | null }) {
  const handled = useStore((s) => s.handled);
  // 这一步还没全部做完时，先完成的结果在任务记录里（run.results），全部做完才写成消息
  const results = new Map<string | null | undefined, ToolLineResult>(steps.filter((m) => m.role === "tool" && m.toolCallId).map((m) => [m.toolCallId, m]));
  const calls = new Set(steps.flatMap((m) => m.toolCalls.map((c) => c.id)));
  return (
    <div className="reasoning-body">
      {steps.map((m) => {
        if (m.role === "tool") {
          if (m.toolCallId && calls.has(m.toolCallId)) return null;
          return <ToolLine key={m.id} name={m.toolName ?? t("工具")} args="" result={m} />;
        }
        return (
          <div key={m.id} className="process-step">
            {m.reasoning && <div className="process-text">{m.reasoning}</div>}
            {m.toolCalls.map((c) => <ToolLine key={c.id} name={c.name} args={c.arguments} result={results.get(c.id) ?? run?.results?.[c.id]}
              asking={!!run?.pending?.some((p) => p.callId === c.id && needsAnswer(run, p, handled))} />)}
          </div>
        );
      })}
    </div>
  );
}

type ToolLineResult = Pick<ChatMessage, "text" | "isError">;

function ToolLine({ name, args, result, asking }: { name: string; args: string; result?: ToolLineResult; asking?: boolean }) {
  const [open, setOpen] = useState(false);
  if (NotesAPI.isLocalNoteWrite(name)) return null;
  const Icon = toolIcon(name);
  const subject = toolSubject(args);
  return (
    <div className="tool-line">
      <button className="tool-head" aria-expanded={open} onClick={() => result && setOpen(!open)} disabled={!result} style={{ cursor: result ? "pointer" : "default" }}>
        {result ? <Icon size={14} strokeWidth={1.75} /> : asking ? <ShieldCheck size={14} strokeWidth={1.75} /> : <Loader2 size={14} className="spin" />}
        <span className="tool-name">{toolTitle(name)}</span>
        {subject && <span className="subject">{subject}</span>}
        {!result && asking && <span className="err">{t("需要你确认")}</span>}
        {result?.isError && <span className="err">{t("出错")}</span>}
        {result && (open ? <ChevronDown size={13} /> : <ChevronRight size={13} />)}
      </button>
      {open && result && <div className={`tool-result ${result.isError ? "error" : ""}`}>{result.text ? <Linkified text={result.text} /> : t("（没有输出）")}</div>}
    </div>
  );
}

/// 工具输出里的 [标题](URL) 和裸网址变成可点的链接，其余保持原样
const LINK_RE = /\[((?:\\.|[^\]\\\n])+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"'）】」]+[^\s<>"'）】」.,;:!?，。；：！？])/g;
function Linkified({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(LINK_RE)) {
    const i = m.index ?? 0;
    if (i > last) parts.push(text.slice(last, i));
    const href = m[2] ?? m[3];
    const label = m[1] ? m[1].replace(/\\(.)/g, "$1") : href;
    parts.push(<a key={i} href={href} target="_blank" rel="noopener noreferrer">{label}</a>);
    last = i + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}

const IMAGE_EXT = /\.(svg|png|jpe?g|gif|webp|bmp)$/i;

/// 文件内容按文字读（同一个 key 只下载一次，LRU 上限避免长时间会话无限驻留大 HTML）
const MAX_TEXT_CACHE = 16;
const textCache = new Map<string, () => Promise<string>>();
const loadText = (key: string) => {
  let f = textCache.get(key);
  if (f) {
    textCache.delete(key);
    textCache.set(key, f);
    return f;
  }
  if (textCache.size >= MAX_TEXT_CACHE) {
    const oldest = textCache.keys().next().value;
    if (oldest !== undefined) textCache.delete(oldest);
  }
  let p: Promise<string> | null = null;
  f = () => (p ??= API.blob(key).then((b) => b.text()).catch((e) => { p = null; throw e; }));
  textCache.set(key, f);
  return f;
};

/// 生成的文件：图片（SVG、PNG 等）直接显示在对话里，点开放大；网页（.html）显示成预览，可以全屏；下面仍然有下载卡片
function FileCard({ f }: { f: OutputFile }) {
  const convId = useContext(ClipContext);
  const [clipping, setClipping] = useState(false);
  const clipKind = /\.(html?|svg)$/i.test(f.filename) ? (/\.svg$/i.test(f.filename) ? "svg" : "html") : "file";
  const clipButton = convId && f.remoteKey ? (
    <button className="btn ghost sm file-clip" onClick={() => setClipping(true)} title={t("存到笔记")}><NotebookPen size={14} />{t("存到笔记")}</button>
  ) : null;
  const clipModal = clipping && convId ? (
    <SaveToNote convId={convId} defaultTitle={f.filename.replace(/\.[^.]+$/, "")} onClose={() => setClipping(false)}
      clip={/\.(md|markdown)$/i.test(f.filename) && f.remoteKey
        ? { markdownKey: f.remoteKey }
        : { note: clipLabel(clipKind), build: () => clipFile(f) }} />
  ) : null;
  const [busy, setBusy] = useState(false);
  const [zoom, setZoom] = useState<string | null>(null);
  const fetchFile = async (use: (b: Blob, name: string) => void) => {
    if (!f.remoteKey) return;
    setBusy(true);
    try { use(await API.blob(f.remoteKey), f.filename); } catch (e) { toast(errorText(e)); } finally { setBusy(false); }
  };
  const download = () => fetchFile(saveBlob);
  const host = useContext(MarkdownFiles);
  // .md 按排版显示；助理页带右侧文件面板时在右侧预览；其余图片、PDF、文本等点卡片在新标签页预览，旁边的图标下载
  const open = () => { if (host && (host.inlinePreview || isMarkdownFile(f.filename))) host.open(f); else void fetchFile(viewable ? openBlob : saveBlob); };
  const viewable = !!previewType("", f.filename);
  const card = (
    <span className="file-card-wrap">
      <button className="file-card" onClick={open} disabled={!f.remoteKey}
        title={f.remoteKey ? (host?.inlinePreview || viewable ? t("预览") : t("下载")) : t("这个文件只在手机上")}>
        <FileText size={18} strokeWidth={1.6} />
        <span className="name">{f.filename}</span>
        <span className="size">{f.remoteKey ? formatSize(f.size) : t("仅手机")}</span>
        {f.remoteKey && (busy ? <Loader2 size={14} className="spin" /> : !viewable && !host?.inlinePreview && <Download size={14} />)}
      </button>
      {f.remoteKey && (viewable || host?.inlinePreview) && <button className="icon-btn sm file-card-download" onClick={() => void download()} title={t("下载")} aria-label={t("下载")}><Download size={14} /></button>}
    </span>
  );
  // 文件卡片 + 「存到笔记」
  const row = clipButton ? <div className="file-row">{card}{clipButton}{clipModal}</div> : card;
  if (f.remoteKey && isHtmlFile(f.filename) && f.size <= 5_000_000) {
    const key = f.remoteKey;
    return (
      <div className="file-image file-html">
        <HtmlCard load={loadText(key)} title={f.filename} onDownload={() => void download()} />
        {row}
      </div>
    );
  }
  if (!f.remoteKey || !IMAGE_EXT.test(f.filename)) return row;
  return (
    <div className="file-image">
      <AuthImage k={f.remoteKey} className="file-preview" alt={f.filename} onClick={setZoom} />
      {row}
      {zoom && <Lightbox url={zoom} onClose={() => setZoom(null)} />}
    </div>
  );
}

/// 用户发的附件：.md 按排版显示，能直接看的（图片、PDF、文本等）点了在新标签页预览，其他的下载
function AttachmentCard({ a }: { a: Attachment }) {
  const viewable = !!previewType("", a.filename);
  const host = useContext(MarkdownFiles);
  const open = () => { if (host && a.fileKey && (host.inlinePreview || isMarkdownFile(a.filename))) host.open({ id: a.id, filename: a.filename, remoteKey: a.fileKey }); else void fetchFile(viewable ? openBlob : saveBlob); };
  const fetchFile = async (use: (b: Blob, name: string) => void) => {
    if (!a.fileKey) return;
    try { use(await API.blob(a.fileKey), a.filename); } catch (e) { toast(errorText(e)); }
  };
  return (
    <span className="file-card-wrap">
      <button className="file-card" onClick={open} disabled={!a.fileKey} title={host?.inlinePreview || viewable ? t("预览") : t("下载")}>
        <FileText size={18} strokeWidth={1.6} />
        <span className="name">{a.filename}</span>
        {a.summary && <span className="size">{a.summary}</span>}
      </button>
      {a.fileKey && (viewable || host?.inlinePreview) && <button className="icon-btn sm file-card-download" onClick={() => void fetchFile(saveBlob)} title={t("下载")} aria-label={t("下载")}><Download size={14} /></button>}
    </span>
  );
}

// MARK: 任务状态、确认、手机端工具

function liveStatus(run: RunRecord) {
  const status = localizeRunStatus(run.status);
  const total = run.calls?.length ?? 0;
  return total > 1 && !run.pending.length ? status + " " + Object.keys(run.results ?? {}).length + "/" + total : status;
}

function localizeRunStatus(status: string): string {
  if (!status) return t("思考中…");
  const exact: Record<string, string> = {
    "准备中…": t("准备中…"),
    "思考中…": t("思考中…"),
    "回忆中…": t("回忆中…"),
    "读取附件…": t("读取附件…"),
    "连接 MCP 服务器…": t("连接 MCP 服务器…"),
    "整理上下文…": t("整理上下文…"),
    "等待确认…": t("等待确认…"),
    "等待设备处理…": t("等待设备处理…"),
  };
  if (status in exact) return exact[status];
  const tool = /^调用工具 (.+)…$/.exec(status);
  if (tool) return t("调用工具 {name}…", { name: toolTitle(tool[1]) });
  const retry = /^连接中断，正在重试（(\d+)\/(\d+)）…$/.exec(status);
  if (retry) return t("连接中断，正在重试（{n}/{total}）…", { n: retry[1], total: retry[2] });
  const writing = /^正在撰写内容（已写 (.+)）…$/.exec(status);
  if (writing) return t("正在撰写内容（已写 {size}）…", { size: writing[1] });
  return status;
}

function RunFooter({ convId, run, showStatus }: { showStatus: boolean; convId: string; run: RunRecord }) {
  const handled = useStore((s) => s.handled);
  const [batchBusy, setBatchBusy] = useState(false);
  const pending = run.pending.filter(p => {
    if (handled[callKey(run, p)]) return false;
    if (auth.localLibrary && isLocalReadTool(p.name)) {
      return localReadMode(p.name, run.localLibraryId, auth.localLibraryId, p.confirm) === "confirm";
    }
    return !(NotesAPI.isLocalNoteWrite(p.name) || NotesAPI.isLocalFolderTool(p.name)) ||
      (p.confirm && !!run.localLibraryId && run.localLibraryId === auth.localLibraryId);
  });
  const pendingApprovals = pending.filter((p) => p.kind === "approval");
  const answerAll = async (approved: boolean) => {
    if (batchBusy) return;
    setBatchBusy(true);
    try {
      for (const p of pendingApprovals) {
        const key = callKey(run, p);
        if (useStore.getState().handled[key]) continue;
        await API.approve(convId, p.callId, approved, p.requestId);
        useStore.getState().markHandled(key);
      }
    } catch (e) {
      toast(errorText(e));
      void useStore.getState().loadConversation(convId).catch(() => undefined);
    } finally {
      setBatchBusy(false);
    }
  };
  return (
    <>
      {pendingApprovals.length >= 2 && (
        <div className="call-card approval-batch">
          <span className="hint">{t("共 {n} 项待确认操作", { n: pendingApprovals.length })}</span>
          <div className="actions">
            <button className="btn sm" disabled={batchBusy} onClick={() => void answerAll(false)}>{t("全部拒绝")}</button>
            <button className="btn primary sm" disabled={batchBusy} onClick={() => void answerAll(true)}>{t("全部允许（{n}）", { n: pendingApprovals.length })}</button>
          </div>
        </div>
      )}
      {pending.map((p) => p.kind === "approval"
        ? <ApprovalCard key={callKey(run, p)} identity={callKey(run, p)} convId={convId} p={p} />
        : p.name === "ask_user_question"
          ? <QuestionCard key={callKey(run, p)} identity={callKey(run, p)} convId={convId} p={p} />
          : <ClientCallCard library={run.localLibraryId} key={callKey(run, p)} identity={callKey(run, p)} convId={convId} p={p} />)}
      {showStatus && pending.length === 0 && <div className="working"><i />{liveStatus(run)}</div>}
    </>
  );
}

function ApprovalCard({ convId, p, identity }: { convId: string; p: PendingCall; identity: string }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<"unknown" | "pending" | null>(null);
  async function check() {
    setBusy(true);
    try {
      await useStore.getState().loadConversation(convId);
      setProblem("pending");
    } catch { setProblem("unknown"); }
    finally { setBusy(false); }
  }
  const answer = async (approved: boolean) => {
    setBusy(true);
    setProblem(null);
    try {
      await API.approve(convId, p.callId, approved, p.requestId);
      useStore.getState().markHandled(identity);
    } catch { await check(); }
    finally { setBusy(false); }
  };
  return (
    <div className="call-card">
      <h4><ShieldCheck size={17} strokeWidth={1.75} />{t("允许{tool}？", { tool: toolTitle(p.name) })}</h4>
      <div className="hint">{p.deviceId && p.deviceId !== sync.sessionId
        ? (p.deviceName ? t("已请你在「{device}」上确认，也可以在这里处理。", { device: p.deviceName }) : t("已请你在另一台设备上确认，也可以在这里处理。"))
        : t("助理想执行下面的操作，需要你确认。")}</div>
      {p.detail && <div className="detail">{p.detail}</div>}
      {problem && <div role="alert" className="error">{problem === "unknown"
        ? t("暂时无法核实审批结果，请先刷新状态。") : t("提交失败，仍在等待确认，请重试。")}</div>}
      <div className="actions">
        {problem === "unknown" ? <button className="btn" disabled={busy} onClick={check}>{t("刷新")}</button> : <>
        <button className="btn" disabled={busy} onClick={() => answer(false)}>{t("拒绝")}</button>
        <button className="btn primary" disabled={busy} onClick={() => answer(true)}>{t("允许")}</button></>}
      </div>
    </div>
  );
}

/// 服务器把设备工具交给了哪台设备（deviceName）；旧数据没有时按手机说
function callHint(p: PendingCall, canRun: boolean): string {
  const device = p.deviceName;
  if (canRun && p.deviceId && p.deviceId === sync.sessionId) return t("这一步要在这台设备上执行，需要你确认。");
  if (canRun) return device ? t("这一步原本由「{device}」执行，也可以在这台设备上完成。", { device }) : t("这一步原本由手机执行，也可以在这台设备上完成。");
  return device ? t("这一步需要在「{device}」上完成：打开那台设备上的 Ardelva 就会继续。", { device }) : t("这一步需要在手机上完成：打开那台设备上的 Ardelva 就会继续。");
}

function ClientCallCard({ convId, p, identity, library }: { library?: string; convId: string; p: PendingCall; identity: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // App 壳里由壳执行（不受网页剪贴板权限、弹窗拦截限制），否则用网页能力
  const inShell = shellExecutable(p.name);
  const localNote = NotesAPI.isLocalNoteWrite(p.name);
  const localFolder = NotesAPI.isLocalFolderTool(p.name);
  const localRead = localReadMode(p.name, library, auth.localLibraryId, p.confirm) === "confirm";
  const canRun = localRead || localFolder || localNote || inShell || webExecutable.has(p.name);
  const finish = async (text: string, isError: boolean) => {
    await API.toolResult(convId, p.callId, text, isError, p.requestId);
    useStore.getState().markHandled(identity);
  };
  const runHere = async () => {
    setBusy(true);
    setError(null);
    try {
      if (localRead) {
        const { runLocalReadTool } = await import("../lib/device");
        if (!library || library !== auth.localLibraryId) return;
        const text = await runLocalReadTool(p.name, p.arguments);
        if (library !== auth.localLibraryId) return;
        await finish(text, false);
      } else if (localFolder) {
        await finish(await NotesAPI.runFolderTool(convId,p.requestId ?? p.callId,p.name,p.arguments),false);
      } else if (localNote) {
        await NotesAPI.saveAssistantNote(convId, p.requestId ?? p.callId, p.name, p.arguments);
        // 只回传执行状态，不上传笔记内容或其他本机数据。
        await finish("已保存到用户当前浏览器的个人知识库。", false);
      } else await finish(await (inShell ? runShellTool : runWebTool)(p.name, p.arguments), false);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const skip = async () => {
    setBusy(true);
    setError(null);
    try { await finish(localRead ? "用户拒绝了本机查询，请勿重试。" : localNote ? "用户跳过了保存，不要重试或声称已保存。请直接在回答中给出正文。" : t("用户在网页上，没有执行这项需要手机完成的操作。请换一种方式完成，或者告诉用户稍后在手机上处理。"), true); }
    catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <div className="call-card">
      <h4><Smartphone size={17} strokeWidth={1.75} />{toolTitle(p.name)}</h4>
      <div className="hint">{callHint(p, canRun)}</div>
      <div className="detail">{p.detail || p.arguments}</div>
      {error && <div className="error-text" style={{ marginBottom: 10 }}>{error}</div>}
      <div className="actions">
        <button className="btn" disabled={busy} onClick={skip}>{t("跳过")}</button>
        {canRun && <button className="btn primary" disabled={busy} onClick={runHere}>{t("在此设备执行")}</button>}
      </div>
    </div>
  );
}

// MARK: 输入框

export const Composer = memo(function Composer({ daily, draftId, starter, running, onSend, onStop, placeholder, top, bottom, autoFocus = true, sendLabel, textOnly = false, disabled = false, maxLength }: {
  textOnly?: boolean; disabled?: boolean; maxLength?: number;
  daily?: boolean; running: boolean; onSend: (text: string, atts: Attachment[], effort: ChatMessage["effort"], executionMode?: ChatMessage["executionMode"]) => Promise<void | boolean>; onStop: () => void;
  draftId?: string;
  starter?: Ref<(prompt: string) => void>;
  placeholder?: string;
  /// 输入框上方（Agent 侧栏放带上的内容）
  top?: ReactNode;
  /// 工具条左侧附加的控件（Agent 侧栏放输出位置）
  bottom?: ReactNode;
  autoFocus?: boolean;
  /// 发送按钮换成带字的按钮（如手帐挑素材时的「开始」），输入框空着也能点
  sendLabel?: string;
}) {
  const [effort, setEffort] = useEffortChoice();
  const effortChoices = useEffortChoices();
  const [executionMode, setExecutionMode] = useExecutionMode();
  const [slot] = useState(() => draftId ? draftSlot<string>("composer", draftId) : null);
  const [text, setText] = useState(() => slot?.read() ?? "");
  const [editing, setEditing] = useState(false);
  const latestTextRef = useRef(text);
  latestTextRef.current = text;
  useEffect(() => {
    if (!slot) return;
    const timer = window.setTimeout(() => slot.write(text || undefined), 250);
    return () => window.clearTimeout(timer);
  }, [text, slot]);
  useEffect(() => () => { slot?.write(latestTextRef.current || undefined); }, [slot]);
  /// 上一次点快捷提示填进去的那一段：再点别的提示时换掉它（不是一段段叠上去），自己打的字原样留着
  const started = useRef("");
  useImperativeHandle(starter, () => (prompt: string) => {
    const last = started.current, next = prompt + "\n";
    started.current = next;
    setText(old => last && old.includes(last) ? old.replace(last, () => next) : (old ? old + "\n" : "") + next);
    ta.current?.focus();
    setEditing(true);
  }, []);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [drag, setDrag] = useState(false);
  const dragDepth = useRef(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState("");
  const [voice, setVoice] = useState<number | null>(null);
  const [voiceLevel, setVoiceLevel] = useState(0);
  const [recoveredDraft, setRecoveredDraft] = useState<string | null>(() => loadDictationDraft("chat")?.text ?? null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);

  /// 识别出的文字插到光标处（没有焦点时接在末尾），不直接发送，方便先改一改
  const insertText = (t: string) => {
    const el = ta.current;
    const start = el && document.activeElement === el ? el.selectionStart : text.length;
    const end = el && document.activeElement === el ? el.selectionEnd : text.length;
    const before = text.slice(0, start), after = text.slice(end);
    const sep = before && !/\s$/.test(before) && /[A-Za-z0-9]$/.test(before) && /^[A-Za-z0-9]/.test(t) ? " " : "";
    setText(before + sep + t + after);
    const pos = (before + sep + t).length;
    requestAnimationFrame(() => {
      if (!el) return;
      // 听写完成时只定位光标，不抢焦点或展开已收起的输入框。
      el.setSelectionRange(pos, pos);
    });
  };

  // 有键盘的设备打开就能打字；触屏设备不自动聚焦，否则一打开就弹出键盘
  useEffect(() => {
    if (autoFocus && !matchMedia("(pointer: coarse)").matches) {
      ta.current?.focus();
      // 桌面端只准备接收键盘输入，等点击或实际输入时才展开。
      setEditing(false);
    }
  }, [autoFocus]);

  const resources = useRef(new Map<string, { abort: AbortController; url?: string }>());
  const release = (id: string) => {
    const r = resources.current.get(id);
    if (!r) return;
    r.abort.abort();
    if (r.url) URL.revokeObjectURL(r.url);
    resources.current.delete(id);
  };
  useEffect(() => () => { for (const id of resources.current.keys()) release(id); }, []);

  const uploadDraft = (d: Draft) => {
    const abort = new AbortController();
    resources.current.set(d.id, { abort, url: d.previewURL });
    const update = (patch: Partial<Draft>) => {
      if (!abort.signal.aborted) setDrafts(list => list.map(item => item.id === d.id ? { ...item, ...patch } : item));
    };
    process(d, abort.signal, progress => update({ progress }))
      .then(attachment => update({ status: "ready", attachment }))
      .catch(e => update({ status: "error", error: errorText(e) }));
  };
  const add = (files: File[]) => {
    if (textOnly || disabled) return;
    for (const file of files) {
      const kind = kindOf(file);
      const d: Draft = { id: newID(), file, kind, status: "processing", previewURL: kind === "image" ? URL.createObjectURL(file) : undefined };
      setDrafts(list => [...list, d]);
      uploadDraft(d);
    }
  };

  const busy = drafts.some((d) => d.status === "processing");
  const ready = drafts.filter((d) => d.status === "ready");
  const failed = drafts.find(d => d.status === "error");
  const canSend = voice === null && !disabled && !busy && !failed && (!!sendLabel || text.trim().length > 0 || ready.length > 0);

  const submitting = useRef(false);
  const submit = async () => {
    if (!canSend || submitting.current) return;
    submitting.current = true;
    queueMicrotask(() => { submitting.current = false; });
    const t = text.trim();
    const atts = ready.map((d) => d.attachment!);
    setText("");
    latestTextRef.current = "";
    slot?.write(undefined);
    drafts.forEach(d => release(d.id));
    setDrafts([]);
    setNotice(null);
    try {
      if (await onSend(t, atts, effortToSend(effort, effortChoices), executionModeToSend(executionMode)) === false) throw new DOMException("", "AbortError");
    } catch (e) {
      // A preflight can reject before a message reaches the outbox.
      setText(next => next ? t + "\n" + next : t);
      setDrafts(next => [...ready.map(d=>({...d,previewURL:undefined})),...next]);
      if (!(e instanceof DOMException && e.name==="AbortError")) setNotice(errorText(e));
    }
  };

  return (
    <div className="composer-wrap">
      <div
        className={`composer ${drag ? "drag" : ""}`}
        onDragEnter={(e) => { if (e.dataTransfer?.types?.includes("Files")) { dragDepth.current += 1; setDrag(true); } }}
        onDragOver={(e) => { e.preventDefault(); }}
        onDragLeave={() => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (dragDepth.current === 0) setDrag(false); }}
        onDrop={(e) => { e.preventDefault(); dragDepth.current = 0; setDrag(false); add([...e.dataTransfer.files]); }}
      >
        {top}
        {drafts.length > 0 && (
          <div className="drafts">
            {drafts.map((d) => (
              <span key={d.id} className={`draft ${d.status === "error" ? "error" : ""}`} title={d.error}>
                {d.previewURL ? <img src={d.previewURL} alt="" /> : <FileText size={15} />}
                <span className="n">{d.file.name}</span>
                {d.status === "processing" && <Loader2 size={13} className="spin" />}
                {d.status === "processing" && d.progress != null && <span>{d.progress < 100 ? d.progress + "%" : t("解析中")}</span>}
                {d.status === "error" && <button className="btn sm" onClick={() => {
                  setDrafts(list => list.map(x => x.id === d.id ? { ...d, status: "processing", progress: 0, error: undefined } : x));
                  uploadDraft(d);
                }}>{t("重试")}</button>}
                <button className="icon-btn" onClick={() => { release(d.id); setDrafts(x => x.filter(y => y.id !== d.id)); }} aria-label={t("移除")}><X size={12} /></button>
              </span>
            ))}
          </div>
        )}
        {preview && <div className="composer-voice-preview" ref={el => { if (el) el.scrollTop = el.scrollHeight; }}>{preview}</div>}
        <div className={editing || bottom ? "composer-entry" : "composer-entry compact"}>
          <ComposerInput
            inputRef={ta} editing={editing} onEditing={setEditing}
            disabled={disabled} maxLength={maxLength}
            label={placeholder ?? t("给 Ardelva 发消息")}
            value={text}
            placeholder={running ? t("补充说明，助理会在下一步看到…") : placeholder ?? t("给 Ardelva 发消息")}
            onChange={setText}
            onSubmit={submit}
            onPaste={(e) => {
              const files = [...e.clipboardData.files];
              if (files.length) { e.preventDefault(); add(files); }
            }}
          />
          <div className="composer-bar" onMouseDown={e => {
            // 点发送等按钮时，避免输入框在 click 前收起，导致按钮移出指针。
            if (editing && (e.target as Element).closest("button")) e.preventDefault();
          }}>
            {!textOnly && <button className="circle plain" onClick={() => file.current?.click()} aria-label={t("添加附件")} title={t("添加图片或文件")}><Plus size={19} /></button>}
            <input ref={file} type="file" multiple hidden onChange={(e) => { add([...(e.target.files ?? [])]); e.target.value = ""; }} />
            {!textOnly && effortChoices && <EffortPicker value={effort} choices={effortChoices} onChange={setEffort} />}
            {!textOnly && <ExecutionModePicker value={executionMode} onChange={setExecutionMode} />}
            {daily && <DailyPacks disabled={running} select={prefix=>{
              const current=packScope(text)?.question??text;
              setText((prefix?prefix+" ":"")+current);
              requestAnimationFrame(()=>ta.current?.focus());
            }}/>}
            {bottom}
            <div className="spacer" />
            {!textOnly && <MicButton disabled={disabled} onPreview={setPreview} onText={(s) => { setRecoveredDraft(null); insertText(s); }} onError={setNotice} onState={setVoice} onLevel={setVoiceLevel} />}
            {running && <button className="circle primary" onClick={onStop} aria-label={t("停止")} title={t("停止")}><Square size={13} fill="currentColor" /></button>}
            {(!running || canSend) && (sendLabel
              ? <button className="btn sm primary composer-send-label" onClick={submit} disabled={!canSend} title={t("{label}（Enter）", { label: sendLabel })}>{sendLabel}</button>
              : <ComposerSend onSend={submit} disabled={!canSend} />)}
          </div>
        </div>
      </div>
      <div role="status" className={`composer-foot ${(failed || notice) && voice === null ? "warn" : ""}`}>
        {voice !== null && voice >= 0 && <VoiceMeter level={voiceLevel} />}
        {voiceStatus(voice) ?? failed?.error ?? notice ?? (drag ? t("松开即可添加") : recoveredDraft ? (
          <span className="voice-recover">
            {t("发现上次未完成的听写")}
            <button type="button" className="link-btn" onClick={() => {
              insertText(recoveredDraft);
              clearDictationDraft("chat");
              setRecoveredDraft(null);
            }}>{t("恢复")}</button>
            <button type="button" className="link-btn muted" onClick={() => {
              clearDictationDraft("chat");
              setRecoveredDraft(null);
            }}>{t("忽略")}</button>
          </span>
        ) : null)}
      </div>
    </div>
  );
});
