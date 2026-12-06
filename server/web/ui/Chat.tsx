import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { HtmlCard, isHtmlFile } from "./HtmlPreview";
import { useLocation } from "wouter";
import {
  ArrowUp, Square, Plus, ChevronRight, ChevronDown, Info, AlarmClock, FileText, Download, X, Loader2,
  MoreHorizontal, Pencil, Trash2, ShieldCheck, Smartphone, NotebookPen, Copy, Check, TextCursorInput,
} from "lucide-react";
import { MicButton, voiceStatus } from "./Voice";
import { EffortPicker, effortLabel, useEffortChoice, useEffortSupported } from "./Effort";
import { API, newID, saveBlob, type ChatMessage, type PendingCall, type RunRecord, type OutputFile, type Attachment } from "../lib/api";
import type { ConversationSubject, MessageContext } from "../../src/protocol";
import { useStore } from "../lib/store";
import { sync } from "../lib/sync";
import { toolIcon, toolSubject, toolTitle, webExecutable, runWebTool } from "../lib/tools";
import { kindOf, process, type Draft } from "../lib/attachments";
import { Markdown } from "../markdown/Markdown";
import { SaveToNote } from "./notes/SaveToNote";
import { NotesAPI, subjectNoteId } from "../lib/notes";
import { ClipContext } from "../lib/clipContext";
import { clipFile, clipLabel } from "../lib/clip";
import { AuthImage, Lightbox, Modal, TopBar, errorText, formatSize, useConfirm } from "./common";
import symbol from "../symbol.svg";

const EMPTY: ChatMessage[] = [];

export function ChatPage({ id, menu }: { id?: string; menu: ReactNode }) {
  const [, navigate] = useLocation();
  const messages = useStore((s) => (id ? s.messages[id] : undefined));
  const run = useStore((s) => (id ? s.runs[id] ?? null : null));
  const conv = useStore((s) => s.conversations.find((c) => c.id === id));
  const [missing, setMissing] = useState(false);
  const [lightbox, setLightbox] = useState<string | null>(null);

  useEffect(() => {
    sync.openConversation = id;
    if (!id || useStore.getState().messages[id]) return;
    useStore.getState().loadConversation(id).catch(() => setMissing(true));
  }, [id]);

  const send = useCallback(async (text: string, attachments: Attachment[], effort: ChatMessage["effort"]) => {
    await sendChat({ id, text, attachments, effort, onCreated: (convId) => navigate(`/c/${convId}`, { replace: true }) });
  }, [id, navigate]);

  if (missing) {
    return <>
      <TopBar menu={menu} title="" />
      <div className="welcome"><div><h2>对话不存在</h2><p>它可能已经在其他设备上删除了。</p></div></div>
    </>;
  }

  return (
    <>
      <TopBar menu={menu} title={conv?.title ?? (id ? "" : "")} bordered={!!id}>
        {conv?.subject && <a className="btn ghost sm subject-link" href={`/notes/${conv.subject.id}`} onClick={(e) => { e.preventDefault(); navigate(`/notes/${subjectNoteId(conv.subject!)}`); }} title={`在「${conv.subject.path}」的助理侧栏里开始的对话`}><FileText size={14} />{conv.subject.path.split("/").pop()!.replace(/\.md$/i, "")}</a>}
        {id && conv && <ConversationMenu id={id} title={conv.title} />}
      </TopBar>
      <MessageList id={id} messages={messages ?? EMPTY} run={run} loading={!!id && !messages} onImage={setLightbox} />
      <Composer key={id ?? "new"} running={!!run} onSend={send} onStop={() => id && API.cancel(id)} />
      {lightbox && <Lightbox url={lightbox} onClose={() => setLightbox(null)} />}
    </>
  );
}

/// 选中文字的简短显示：去掉列表、待办、标题标记，过长截断
export function selectionLabel(t: string, n: number): string {
  const s = t.replace(/^\s*(#{1,6}\s+|[-*+]\s+(\[.\]\s+)?|\d+[.)]\s+|>\s*)/gm, "").replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, n) + "…" : s;
}

/// 发一条用户消息（对话页、首页和 Agent 侧栏共用）。id 为空时新建对话，onCreated 收到新对话的 id。
/// 消息先显示出来，再做 prepare（首页要先记进手帐，拿到最新的手帐）和发送，用户按下发送马上能看到自己的话
export async function sendChat(o: {
  id?: string; text: string; attachments: Attachment[]; effort: ChatMessage["effort"];
  context?: MessageContext | null; subject?: ConversationSubject | null; onCreated?: (id: string) => void;
  prepare?: () => Promise<{ context?: MessageContext | null; subject?: ConversationSubject | null; newConversation?: boolean } | void>;
}): Promise<string> {
  let convId = o.id ?? newID();
  let msg: ChatMessage = {
    id: newID(), role: "user", text: o.text, toolCalls: [], isError: false, isNote: false, createdAt: Date.now(),
    attachments: o.attachments.length ? o.attachments : null, effort: o.effort ?? null, context: o.context ?? null,
  };
  const st = useStore.getState();
  let shown: "new" | "direct" | "queued";
  const showNew = (subject: ConversationSubject | null) => {
    useStore.setState((s) => ({ messages: { ...s.messages, [convId]: [msg] } }));
    useStore.getState().upsertConversation({ id: convId, title: "新对话", createdAt: msg.createdAt, updatedAt: msg.createdAt, subject });
    o.onCreated?.(convId);
  };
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
  try {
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
    await API.send(convId, msg);
  } catch (e) {
    useStore.getState().upsertMessage(convId, {
      ...msg, id: newID(), role: "assistant", text: `发送失败：${errorText(e)}`, isError: true, attachments: null, createdAt: Date.now(),
    });
  }
  return convId;
}

function ConversationMenu({ id, title }: { id: string; title: string }) {
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [, navigate] = useLocation();
  const confirm = useConfirm();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);

  const remove = async () => {
    setOpen(false);
    if (!(await confirm.ask("删除这个对话？", { body: "对话里的附件和生成的文件也会一起删除，无法恢复。", confirm: "删除", danger: true }))) return;
    await API.remove(id);
    useStore.getState().removeConversation(id);
    navigate("/chats", { replace: true });
  };

  return (
    <div ref={ref} style={{ position: "relative" }}>
      <button className="icon-btn" onClick={() => setOpen(!open)} aria-label="更多"><MoreHorizontal size={18} /></button>
      {open && (
        <div className="list" style={{ position: "absolute", right: 0, top: 36, zIndex: 20, minWidth: 140, boxShadow: "var(--shadow)", padding: 4 }}>
          <button className="btn ghost sm" style={{ width: "100%", justifyContent: "flex-start" }} onClick={() => { setOpen(false); setRenaming(title); }}><Pencil size={14} />重命名</button>
          <button className="btn ghost sm" style={{ width: "100%", justifyContent: "flex-start" }} onClick={() => { setOpen(false); setExporting(true); }}><NotebookPen size={14} />存为笔记</button>
          <button className="btn ghost sm" style={{ width: "100%", justifyContent: "flex-start", color: "var(--danger)" }} onClick={remove}><Trash2 size={14} />删除</button>
        </div>
      )}
      {renaming !== null && (
        <Modal title="重命名" onClose={() => setRenaming(null)} actions={<>
          <button className="btn ghost" onClick={() => setRenaming(null)}>取消</button>
          <button className="btn primary" disabled={!renaming.trim()} onClick={async () => { await API.rename(id, renaming.trim()); setRenaming(null); }}>保存</button>
        </>}>
          <input className="input" autoFocus value={renaming} onChange={(e) => setRenaming(e.target.value)} />
        </Modal>
      )}
      {exporting && <SaveToNote convId={id} defaultTitle={title} onClose={() => setExporting(false)} />}
      {confirm.node}
    </div>
  );
}

// MARK: 消息列表

export function MessageList({ id, messages, run, loading, onImage, empty, onInsert }: {
  id?: string; messages: ChatMessage[]; run: RunRecord | null; loading: boolean; onImage: (url: string) => void;
  /// 新对话时显示的内容（默认是欢迎语）
  empty?: ReactNode;
  /// 回答下面加「插入到笔记」（Agent 侧栏用）
  onInsert?: (text: string) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const results = useMemo(() => {
    const m = new Map<string, ChatMessage>();
    for (const x of messages) if (x.role === "tool" && x.toolCallId) m.set(x.toolCallId, x);
    return m;
  }, [messages]);
  const callIds = useMemo(() => new Set(messages.flatMap((m) => m.toolCalls.map((c) => c.id))), [messages]);
  const queued = (run?.queued ?? []).filter((q) => !messages.some((m) => m.id === q.id));

  // 在底部附近时跟随新内容滚动；用户往上翻时不打扰
  const onScroll = () => {
    const el = scroller.current!;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  });
  useEffect(() => { stick.current = true; }, [id]);
  // 自己刚发出的消息：无论翻到哪里都回到底部
  const lastUser = [...messages].reverse().find((m) => m.role === "user")?.id ?? queued[queued.length - 1]?.id;
  useLayoutEffect(() => {
    stick.current = true;
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastUser]);

  if (!id && !messages.length) {
    if (empty) return <div className="chat">{empty}</div>;
    return (
      <div className="chat">
        <div className="welcome"><div><img src={symbol} alt="" /><h2>有什么可以帮你？</h2><p>任务在云端运行，关掉网页也会继续。</p></div></div>
      </div>
    );
  }

  return (
    <div className="chat" ref={scroller} onScroll={onScroll}>
      <div className="chat-inner">
        {loading && <div className="working"><i />正在加载…</div>}
        {messages.map((m) => {
          if (m.role === "tool" && m.toolCallId && callIds.has(m.toolCallId)) return null;
          return <MessageRow key={m.id} m={m} convId={id} results={results} onImage={onImage} onInsert={onInsert} />;
        })}
        {queued.map((q) => (
          <div key={q.id} className="msg-user">
            <div className="bubble" style={{ opacity: 0.7 }}>{q.text}</div>
            <div className="msg-label">等助理这一步做完后插入</div>
          </div>
        ))}
        {id && run && <RunFooter convId={id} run={run} />}
      </div>
    </div>
  );
}

const MessageRow = memo(function MessageRow({ m, convId, results, onImage, onInsert }: { m: ChatMessage; convId?: string; results: Map<string, ChatMessage>; onImage: (url: string) => void; onInsert?: (text: string) => void }) {
  if (m.isNote) {
    return <div className="msg-note"><Info size={14} /><Markdown text={m.text} className="note-md" /></div>;
  }
  if (m.role === "user") {
    const atts = m.attachments ?? [];
    const images = atts.filter((a) => a.kind === "image" && a.fileKey);
    const others = atts.filter((a) => !(a.kind === "image" && a.fileKey));
    return (
      <div className="msg-user">
        {m.origin === "scheduled" && <div className="msg-label"><AlarmClock size={12} />定时任务</div>}
        {effortLabel(m.effort) && <div className="msg-label">{effortLabel(m.effort)}</div>}
        {images.length > 0 && <div className="thumbs">{images.map((a) => <AuthImage key={a.id} k={a.fileKey!} className="thumb" alt={a.filename} onClick={onImage} />)}</div>}
        {others.length > 0 && <div className="files" style={{ justifyContent: "flex-end" }}>{others.map((a) => <AttachmentCard key={a.id} a={a} />)}</div>}
        {m.text && <div className="bubble">{m.text}</div>}
        {m.context?.selection && <div className="msg-label" title={m.context.selection}>针对选中的「{selectionLabel(m.context.selection, 24)}」</div>}
      </div>
    );
  }
  if (m.role === "tool") return <ToolLine name={m.toolName ?? "工具"} args="" result={m} />;
  // assistant（里面的代码块、文件可以单独存到笔记）
  return (
    <ClipContext.Provider value={convId ?? null}>
    <div className="msg-assistant">
      {m.reasoning && <Reasoning text={m.reasoning} streaming={!m.text && !m.toolCalls.length} />}
      {m.isError
        ? <div className="msg-error">{m.text}</div>
        : m.text && <Markdown text={m.text} />}
      {m.toolCalls.map((c) => <ToolLine key={c.id} name={c.name} args={c.arguments} result={results.get(c.id)} />)}
      {(m.files?.length ?? 0) > 0 && <div className="files">{m.files!.map((f) => <FileCard key={f.id} f={f} />)}</div>}
      {convId && m.text && !m.isError && <MessageTools convId={convId} m={m} onInsert={onInsert} />}
    </div>
    </ClipContext.Provider>
  );
});

/// 回答下面的小工具：复制、存为笔记
function MessageTools({ convId, m, onInsert }: { convId: string; m: ChatMessage; onInsert?: (text: string) => void }) {
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const title = m.text.replace(/^#+\s*/gm, "").split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, 40) ?? "";
  // 插入到笔记：这一轮生成的文件（图表、网页…）先复制进笔记附件，一起插入
  const insert = async () => {
    const names = await NotesAPI.chatFiles(convId, m.id).catch(() => [] as string[]);
    onInsert?.(m.text + names.map((n) => `\n\n![[${n}]]`).join(""));
  };
  return (
    <div className="msg-tools">
      <button className="icon-btn" title="复制 Markdown" aria-label="复制" onClick={() => { void navigator.clipboard.writeText(m.text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); }}>
        {copied ? <Check size={14} /> : <Copy size={14} />}
      </button>
      {onInsert && <button className="icon-btn" title="写到笔记（选中处或光标处，先显示改动）" aria-label="写到笔记" onClick={() => void insert()}><TextCursorInput size={14} /></button>}
      <button className="icon-btn" title="存为笔记" aria-label="存为笔记" onClick={() => setSaving(true)}><NotebookPen size={14} /></button>
      {saving && <SaveToNote convId={convId} messageIds={[m.id]} defaultTitle={title} onClose={() => setSaving(false)} />}
    </div>
  );
}

function Reasoning({ text, streaming }: { text: string; streaming: boolean }) {
  return (
    <details className="reasoning" open={streaming || undefined}>
      <summary><ChevronRight size={14} className="chev" />{streaming ? "正在思考…" : "思考过程"}</summary>
      <div className="reasoning-body">{text}</div>
    </details>
  );
}

function ToolLine({ name, args, result }: { name: string; args: string; result?: ChatMessage }) {
  const [open, setOpen] = useState(false);
  const Icon = toolIcon(name);
  const subject = toolSubject(args);
  return (
    <div className="tool-line">
      <button className="tool-head" onClick={() => result && setOpen(!open)} disabled={!result} style={{ cursor: result ? "pointer" : "default" }}>
        {result ? <Icon size={14} strokeWidth={1.75} /> : <Loader2 size={14} className="spin" />}
        <span>{toolTitle(name)}</span>
        {subject && <span className="subject">{subject}</span>}
        {result?.isError && <span className="err">出错</span>}
        {result && (open ? <ChevronDown size={13} /> : <ChevronRight size={13} />)}
      </button>
      {open && result && <div className={`tool-result ${result.isError ? "error" : ""}`}>{result.text ? <Linkified text={result.text} /> : "（没有输出）"}</div>}
      {result?.files && result.files.length > 0 && <div className="files" style={{ marginTop: 6 }}>{result.files.map((f) => <FileCard key={f.id} f={f} />)}</div>}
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

/// 文件内容按文字读（同一个 key 只下载一次）
const textCache = new Map<string, () => Promise<string>>();
const loadText = (key: string) => {
  let f = textCache.get(key);
  if (!f) {
    let p: Promise<string> | null = null;
    f = () => (p ??= API.blob(key).then((b) => b.text()).catch((e) => { p = null; throw e; }));
    textCache.set(key, f);
  }
  return f;
};

/// 生成的文件：图片（SVG、PNG 等）直接显示在对话里，点开放大；网页（.html）显示成预览，可以全屏；下面仍然有下载卡片
function FileCard({ f }: { f: OutputFile }) {
  const convId = useContext(ClipContext);
  const [clipping, setClipping] = useState(false);
  const clipKind = /\.(html?|svg)$/i.test(f.filename) ? (/\.svg$/i.test(f.filename) ? "svg" : "html") : "file";
  const clipButton = convId && f.remoteKey ? (
    <button className="btn ghost sm file-clip" onClick={() => setClipping(true)} title="存到笔记"><NotebookPen size={14} />存到笔记</button>
  ) : null;
  const clipModal = clipping && convId ? (
    <SaveToNote convId={convId} defaultTitle={f.filename.replace(/\.[^.]+$/, "")} onClose={() => setClipping(false)}
      clip={{ note: clipLabel(clipKind), build: () => clipFile(f) }} />
  ) : null;
  const [busy, setBusy] = useState(false);
  const [zoom, setZoom] = useState<string | null>(null);
  const download = async () => {
    if (!f.remoteKey) return;
    setBusy(true);
    try { saveBlob(await API.blob(f.remoteKey), f.filename); } catch (e) { alert(errorText(e)); } finally { setBusy(false); }
  };
  const card = (
    <button className="file-card" onClick={download} disabled={!f.remoteKey} title={f.remoteKey ? "下载" : "这个文件只在手机上"}>
      <FileText size={18} strokeWidth={1.6} />
      <span className="name">{f.filename}</span>
      <span className="size">{f.remoteKey ? formatSize(f.size) : "仅手机"}</span>
      {f.remoteKey && (busy ? <Loader2 size={14} className="spin" /> : <Download size={14} />)}
    </button>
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

function AttachmentCard({ a }: { a: Attachment }) {
  const download = async () => { if (a.fileKey) saveBlob(await API.blob(a.fileKey), a.filename); };
  return (
    <button className="file-card" onClick={download} disabled={!a.fileKey}>
      <FileText size={18} strokeWidth={1.6} />
      <span className="name">{a.filename}</span>
      {a.summary && <span className="size">{a.summary}</span>}
    </button>
  );
}

// MARK: 任务状态、确认、手机端工具

function RunFooter({ convId, run }: { convId: string; run: RunRecord }) {
  const handled = useStore((s) => s.handled);
  const pending = run.pending.filter((p) => !handled[p.callId]);
  return (
    <>
      {pending.map((p) => p.kind === "approval"
        ? <ApprovalCard key={p.callId} convId={convId} p={p} />
        : <ClientCallCard key={p.callId} convId={convId} p={p} />)}
      {pending.length === 0 && <div className="working"><i />{run.status || "思考中…"}</div>}
    </>
  );
}

function ApprovalCard({ convId, p }: { convId: string; p: PendingCall }) {
  const [busy, setBusy] = useState(false);
  const answer = async (approved: boolean) => {
    setBusy(true);
    try {
      await API.approve(convId, p.callId, approved);
      useStore.getState().markHandled(p.callId);
    } finally { setBusy(false); }
  };
  return (
    <div className="call-card">
      <h4><ShieldCheck size={17} strokeWidth={1.75} />允许{toolTitle(p.name)}？</h4>
      <div className="hint">助理想执行下面的操作，需要你确认。</div>
      {p.detail && <div className="detail">{p.detail}</div>}
      <div className="actions">
        <button className="btn" disabled={busy} onClick={() => answer(false)}>拒绝</button>
        <button className="btn primary" disabled={busy} onClick={() => answer(true)}>允许</button>
      </div>
    </div>
  );
}

/// 服务器把设备工具交给了哪台设备（deviceName）；旧数据没有时按手机说
function callHint(p: PendingCall, canRun: boolean): string {
  const where = p.deviceName ? `「${p.deviceName}」` : "手机";
  return canRun ? `这一步原本由${where}执行，也可以在这台设备上完成。` : `这一步需要在${where}上完成：打开那台设备上的 Ardelva 就会继续。`;
}

function ClientCallCard({ convId, p }: { convId: string; p: PendingCall }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canRun = webExecutable.has(p.name);
  const finish = async (text: string, isError: boolean) => {
    await API.toolResult(convId, p.callId, text, isError);
    useStore.getState().markHandled(p.callId);
  };
  const runHere = async () => {
    setBusy(true);
    setError(null);
    try { await finish(await runWebTool(p.name, p.arguments), false); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const skip = async () => {
    setBusy(true);
    try { await finish("用户在网页上，没有执行这项需要手机完成的操作。请换一种方式完成，或者告诉用户稍后在手机上处理。", true); } finally { setBusy(false); }
  };
  return (
    <div className="call-card">
      <h4><Smartphone size={17} strokeWidth={1.75} />{toolTitle(p.name)}</h4>
      <div className="hint">{callHint(p, canRun)}</div>
      <div className="detail">{p.detail || p.arguments}</div>
      {error && <div className="error-text" style={{ marginBottom: 10 }}>{error}</div>}
      <div className="actions">
        <button className="btn" disabled={busy} onClick={skip}>跳过</button>
        {canRun && <button className="btn primary" disabled={busy} onClick={runHere}>在此设备执行</button>}
      </div>
    </div>
  );
}

// MARK: 输入框

export function Composer({ running, onSend, onStop, placeholder, top, bottom, autoFocus = true }: {
  running: boolean; onSend: (text: string, atts: Attachment[], effort: ChatMessage["effort"]) => Promise<void>; onStop: () => void;
  placeholder?: string;
  /// 输入框上方（Agent 侧栏放带上的内容）
  top?: ReactNode;
  /// 工具条左侧附加的控件（Agent 侧栏放输出位置）
  bottom?: ReactNode;
  autoFocus?: boolean;
}) {
  const [effort, setEffort] = useEffortChoice();
  const effortOK = useEffortSupported();
  const [text, setText] = useState("");
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [drag, setDrag] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [voice, setVoice] = useState<number | null>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const composing = useRef(false);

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
      // 触屏设备上不主动弹出键盘，只把光标放好
      if (!matchMedia("(pointer: coarse)").matches) el.focus();
      el.setSelectionRange(pos, pos);
    });
  };

  useLayoutEffect(() => {
    const el = ta.current!;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 240) + "px";
  }, [text]);
  // 有键盘的设备打开就能打字；触屏设备不自动聚焦，否则一打开就弹出键盘
  useEffect(() => { if (autoFocus && !matchMedia("(pointer: coarse)").matches) ta.current?.focus(); }, [autoFocus]);

  const add = (files: File[]) => {
    for (const f of files) {
      const kind = kindOf(f);
      const d: Draft = { id: newID(), file: f, kind, status: "processing", previewURL: kind === "image" ? URL.createObjectURL(f) : undefined };
      setDrafts((x) => [...x, d]);
      process(d)
        .then((a) => setDrafts((x) => x.map((y) => (y.id === d.id ? { ...y, status: "ready", attachment: a } : y))))
        .catch((e) => setDrafts((x) => x.map((y) => (y.id === d.id ? { ...y, status: "error", error: errorText(e) } : y))));
    }
  };

  const busy = drafts.some((d) => d.status === "processing");
  const ready = drafts.filter((d) => d.status === "ready");
  const canSend = !busy && (text.trim().length > 0 || ready.length > 0);

  const submit = async () => {
    if (!canSend) return;
    const t = text.trim();
    const atts = ready.map((d) => d.attachment!);
    setText("");
    drafts.forEach((d) => d.previewURL && URL.revokeObjectURL(d.previewURL));
    setDrafts([]);
    setNotice(null);
    await onSend(t, atts, effortOK && effort !== "auto" ? effort : null);
  };

  const showStop = running && !canSend;

  return (
    <div className="composer-wrap">
      <div
        className={`composer ${drag ? "drag" : ""}`}
        onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => { e.preventDefault(); setDrag(false); add([...e.dataTransfer.files]); }}
      >
        {top}
        {drafts.length > 0 && (
          <div className="drafts">
            {drafts.map((d) => (
              <span key={d.id} className={`draft ${d.status === "error" ? "error" : ""}`} title={d.error}>
                {d.previewURL ? <img src={d.previewURL} alt="" /> : <FileText size={15} />}
                <span className="n">{d.file.name}</span>
                {d.status === "processing" && <Loader2 size={13} className="spin" />}
                <button className="icon-btn" style={{ width: 20, height: 20 }} onClick={() => setDrafts((x) => x.filter((y) => y.id !== d.id))} aria-label="移除"><X size={12} /></button>
              </span>
            ))}
          </div>
        )}
        <textarea
          ref={ta}
          rows={1}
          value={text}
          placeholder={running ? "补充说明，助理会在下一步看到…" : placeholder ?? "给 Ardelva 发消息"}
          onChange={(e) => setText(e.target.value)}
          onCompositionStart={() => (composing.current = true)}
          onCompositionEnd={() => (composing.current = false)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !composing.current && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
          onPaste={(e) => {
            const files = [...e.clipboardData.files];
            if (files.length) { e.preventDefault(); add(files); }
          }}
        />
        <div className="composer-bar">
          <button className="circle plain" onClick={() => file.current?.click()} aria-label="添加附件" title="添加图片或文件"><Plus size={19} /></button>
          <input ref={file} type="file" multiple hidden onChange={(e) => { add([...(e.target.files ?? [])]); e.target.value = ""; }} />
          {effortOK && <EffortPicker value={effort} onChange={setEffort} />}
          {bottom}
          <div className="spacer" />
          <MicButton onText={insertText} onError={setNotice} onState={setVoice} />
          {showStop
            ? <button className="circle primary" onClick={onStop} aria-label="停止" title="停止"><Square size={13} fill="currentColor" /></button>
            : <button className="circle primary" onClick={submit} disabled={!canSend} aria-label="发送" title="发送（Enter）"><ArrowUp size={18} /></button>}
        </div>
      </div>
      <div className={`composer-foot ${notice && voice === null ? "warn" : ""}`}>{voiceStatus(voice) ?? notice ?? (drag ? "松开即可添加" : "")}</div>
    </div>
  );
}
