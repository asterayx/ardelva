// Agent 侧栏：每个页面都可以带的同一个助理输入框。自动带上「当前在看的内容」（现在是笔记和选中的文字），
// 可以选结果放哪（只回答 / 写进这篇 / 新建笔记）；在这里开始的对话关联到这篇笔记，下次打开接着聊。
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { FileText, History, Maximize2, Minimize2, Paperclip, Plus, Sparkles, TextCursorInput, TextSelect, X } from "lucide-react";
import { API, type Attachment, type ChatMessage } from "../lib/api";
import type { MessageContext } from "../../src/protocol";
import { useStore } from "../lib/store";
import { Composer, MessageList, selectionLabel, sendChat } from "./Chat";
import { Lightbox } from "./common";
import type { PageType } from "../lib/pages";
import { useAgentRequest } from "../lib/agentRequest";
import type { NoteAnchor } from "../lib/noteAnchor";

export type AgentOutput = NonNullable<MessageContext["output"]>;

export interface AgentSubject {
  /// note = Markdown 笔记；file = 笔记库里的附件（PDF、Word、图片等）
  kind: "note" | "file";
  id: string;
  path: string;
  /// 显示用的名字
  title: string;
}

const OUTPUTS: { v: AgentOutput; label: string; hint: string }[] = [
  { v: "answer", label: "回答", hint: "只在这里回答，不改笔记" },
  { v: "note", label: "写进这篇", hint: "让助理写进这篇笔记（点了 ✨ 就写到选中处或光标处；写入前都会请你确认）" },
  { v: "new_note", label: "新建笔记", hint: "结果存成一篇新笔记，注明来源" },
];

const LAST_KEY = "ardelva.agentConv";
const lastConv = (subjectId: string): string | undefined => {
  try { return (JSON.parse(localStorage.getItem(LAST_KEY) ?? "{}") as Record<string, string>)[subjectId]; } catch { return undefined; }
};
const rememberConv = (subjectId: string, convId: string | undefined) => {
  let m: Record<string, string> = {};
  try { m = JSON.parse(localStorage.getItem(LAST_KEY) ?? "{}"); } catch { /* 坏数据 */ }
  if (convId) m[subjectId] = convId; else delete m[subjectId];
  // 只留最近 200 篇
  const keys = Object.keys(m);
  for (const k of keys.slice(0, Math.max(0, keys.length - 200))) delete m[k];
  localStorage.setItem(LAST_KEY, JSON.stringify(m));
};

const EMPTY: ChatMessage[] = [];

const FILE_EXAMPLES = ["总结这份文件的要点", "列出里面的关键数字和日期", "整理成一篇笔记"];
const GENERIC_EXAMPLES = ["总结这篇的要点", "这篇还缺什么？列出要补充的问题", "根据这篇起草一封回复邮件"];

/// 可以一起交给助理的附件
export interface AgentFile { id: string; path: string; size: number }

const fileName = (p: string) => p.split("/").pop() ?? p;

export function AgentPanel({ subject, selection, onClose, onInsert, pageType, files = [], anchor = null, anchorLabel = "", onClearAnchor, onAnswer, ask }: {
  subject: AgentSubject;
  /// 编辑器里当前选中的文字（没有为空）
  selection: string;
  onClose: () => void;
  /// 把回答插到笔记光标处
  onInsert?: (text: string) => void;
  /// 这篇的类型（决定快捷指令和结果默认放哪）
  pageType?: PageType | null;
  /// 这篇引用的附件：点一下勾选，随消息交给助理（服务器解析 PDF、Office、图片后发给模型）
  files?: AgentFile[];
  /// 点 ✨ 时记下的位置（选中的文字或光标）：「写进这篇」时回答就写到这里
  anchor?: NoteAnchor | null;
  anchorLabel?: string;
  onClearAnchor?: () => void;
  /// 写到这里的回答出来了：显示改动让用户确认
  onAnswer?: (text: string) => void;
  /// 点了 ✨：输入框拿到焦点（text 是「@ai 指令」带来的、直接发送的指令）
  ask?: { seq: number; text?: string } | null;
}) {
  const isFile = subject.kind === "file";
  const examples = pageType?.actions.length ? pageType.actions : GENERIC_EXAMPLES;
  const defaultOutput: AgentOutput = pageType?.type ? pageType.output : "answer";
  const conversations = useStore((s) => s.conversations);
  const related = useMemo(() => conversations.filter((c) => c.subject?.id === subject.id), [conversations, subject.id]);
  const [convId, setConvId] = useState<string | undefined>(() => pickConv(subject.id, related));
  const [showList, setShowList] = useState(false);
  const [withNote, setWithNote] = useState(true);
  const [withSel, setWithSel] = useState(true);
  const [output, setOutput] = useState<AgentOutput>(defaultOutput);
  /// 勾选为输入的附件；看的就是附件时默认带上它
  const [picked, setPicked] = useState<Set<string>>(() => new Set(isFile ? [subject.id] : []));
  const [lightbox, setLightbox] = useState<string | null>(null);
  /// 手机上：半屏（默认）或全屏
  const [full, setFull] = useState(false);
  const messages = useStore((s) => (convId ? s.messages[convId] : undefined));
  const run = useStore((s) => (convId ? s.runs[convId] ?? null : null));

  // 换了一篇笔记：最近在这篇聊过就接着聊，否则新对话
  useEffect(() => {
    setConvId(pickConv(subject.id, useStore.getState().conversations.filter((c) => c.subject?.id === subject.id)));
    setShowList(false);
    setWithNote(true);
    setOutput(defaultOutput);
    setPicked(new Set(subject.kind === "file" ? [subject.id] : []));
  }, [subject.id, subject.kind, defaultOutput]);
  // 选中的文字变了：默认带上
  useEffect(() => { setWithSel(true); }, [selection]);
  useEffect(() => {
    if (!convId || useStore.getState().messages[convId]) return;
    useStore.getState().loadConversation(convId).catch(() => { rememberConv(subject.id, undefined); setConvId(undefined); });
  }, [convId, subject.id]);

  const sel = withSel ? selection.trim() : "";
  /// 写到这里：等这次回答结束，把最后的回答交给 onAnswer
  const pending = useRef<{ after: number; sawRun: boolean } | null>(null);
  const send = async (text: string, attachments: Attachment[], effort: ChatMessage["effort"], over?: { selection?: string; output?: AgentOutput }) => {
    const out = over?.output ?? output;
    const here = !over && !isFile && out === "note" && anchor && onAnswer ? anchor : null;
    const useSel = here ? here.text.trim() : over?.selection ?? sel;
    const fileIds = [...picked].filter((id) => id === subject.id || files.some((f) => f.id === id));
    const context: MessageContext = {
      note: withNote || over || isFile ? { id: subject.id, path: subject.path } : null,
      selection: useSel ? useSel.slice(0, 8000) : null,
      output: isFile ? (out === "new_note" ? "new_note" : "answer") : withNote || over ? out : out === "new_note" ? "new_note" : "answer",
      files: fileIds.length ? fileIds : null,
      anchor: here ? { selected: !!here.text, before: here.before, after: here.after } : null,
    };
    if (here) pending.current = { after: useStore.getState().messages[convId ?? ""]?.length ?? 0, sawRun: false };
    const id = await sendChat({
      id: convId, text, attachments, effort, context,
      subject: { kind: "note", id: subject.id, path: subject.path },
      onCreated: (newId) => { setConvId(newId); rememberConv(subject.id, newId); },
    });
    rememberConv(subject.id, id);
    // 附件已经随这条消息交给助理，留在对话里；后面的消息不再重复发
    if (fileIds.length) setPicked(new Set());
  };

  // 页面里的按钮（随手记的「转成页面」等）请侧栏做的事
  const req = useAgentRequest((st) => st.req);
  useEffect(() => {
    if (!req || req.noteId !== subject.id || run) return;
    if (!useAgentRequest.getState().take(req.seq)) return;
    void send(req.prompt, [], null, { selection: req.selection, output: req.output });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [req, subject.id, run]);

  // 写到这里的回答结束了：交给笔记页显示改动
  useEffect(() => {
    const p = pending.current;
    if (!p) return;
    if (run) { p.sawRun = true; return; }
    if (!p.sawRun) return;
    pending.current = null;
    const last = (messages ?? []).slice(p.after).filter((m) => m.role === "assistant" && m.text.trim()).pop();
    if (last && !last.isError) onAnswer?.(last.text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run, messages]);

  // 点了 ✨：切到「写到这里」，输入框拿到焦点；「@ai 指令」直接发送
  useEffect(() => {
    if (!ask) return;
    if (anchor && !isFile) setOutput("note");
    if (ask.text) {
      if (run) return;
      void send(ask.text, [], null);
    } else setTimeout(() => document.querySelector<HTMLTextAreaElement>(".agent-panel textarea")?.focus(), 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ask?.seq]);

  const newChat = () => { setConvId(undefined); rememberConv(subject.id, undefined); setShowList(false); };
  const conv = related.find((c) => c.id === convId);

  // 对话已经开始后，这类页面的快捷指令收在输入框上面
  const quick = messages?.length && pageType?.actions.length ? (
    <div className="agent-quick">{pageType.actions.map((a) => <button key={a} disabled={!!run} onClick={() => void send(a, [], null)}>{a}</button>)}</div>
  ) : null;
  const toggleFile = (id: string) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const allFiles: AgentFile[] = isFile ? [{ id: subject.id, path: subject.path, size: 0 }] : files;
  const fileChips = allFiles.map((f) => picked.has(f.id) ? (
    <span key={f.id} className="agent-chip file" title={`${f.path}（服务器解析后交给助理）`}><Paperclip size={12} />{fileName(f.path)}<button onClick={() => toggleFile(f.id)} aria-label={`不带 ${fileName(f.path)}`}><X size={11} /></button></span>
  ) : (
    <button key={f.id} className="agent-chip add" title={`把附件「${f.path}」一起交给助理`} onClick={() => toggleFile(f.id)}><Paperclip size={12} />{fileName(f.path)}</button>
  ));
  const chips: ReactNode = isFile ? <div className="agent-chips">{fileChips}</div> : (withNote || sel || anchor) ? (
    <div className="agent-chips">
      {withNote && <span className="agent-chip" title={subject.path}><FileText size={13} />{subject.title}<button onClick={() => setWithNote(false)} aria-label="不带这篇笔记"><X size={11} /></button></span>}
      {anchor && output === "note" && <span className="agent-chip here" title="回答写到这里，确认后才写进笔记"><TextCursorInput size={13} />写到{anchorLabel}<button onClick={onClearAnchor} aria-label="不写到这里，让助理自己决定改哪里"><X size={11} /></button></span>}
      {sel && !(anchor && output === "note" && anchor.text.trim() === sel) && <span className="agent-chip" title={sel}><TextSelect size={13} />选中的「{selectionLabel(sel, 18)}」<button onClick={() => setWithSel(false)} aria-label="不带选中的文字"><X size={11} /></button></span>}
      {fileChips}
    </div>
  ) : (
    <div className="agent-chips"><button className="agent-chip add" onClick={() => setWithNote(true)}><Plus size={12} />带上「{subject.title}」</button>{fileChips}</div>
  );

  const outputPicker = (
    <div className="agent-output" role="radiogroup" aria-label="结果放哪">
      {OUTPUTS.filter((o) => (withNote && !isFile) || o.v !== "note").map((o) => (
        <button key={o.v} role="radio" aria-checked={output === o.v} className={output === o.v ? "on" : ""} title={o.hint} onClick={() => setOutput(o.v)}>{o.v === "note" && anchor ? "写到这里" : o.label}</button>
      ))}
    </div>
  );

  const empty = (
    <div className="agent-empty">
      <Sparkles size={22} strokeWidth={1.5} />
      {pageType?.type && <span className="agent-type">{pageType.type}{pageType.category ? ` · ${pageType.category}` : ""}</span>}
      <p>{isFile
        ? `问关于「${subject.title}」的任何事：总结、提取要点、对照笔记写方案。服务器会读出里面的文字（PDF、Word、Excel、PPT），图片直接交给模型看。`
        : `问关于「${subject.title}」的任何事，或者让助理帮你改写、补充、整理。选中一段文字再问，就只针对那一段。${files.length ? "下面的附件点一下就会一起交给助理。" : ""}`}</p>
      {examples.length > 0 && (
        <div className="agent-examples">
          {(isFile ? FILE_EXAMPLES : examples).map((e) => <button key={e} onClick={() => void send(e, [], null)}>{e}</button>)}
        </div>
      )}
    </div>
  );

  return (
    <aside className={`agent-panel ${full ? "full" : ""}`}>
      <div className="agent-head">
        <Sparkles size={15} strokeWidth={1.75} />
        <button className="agent-title" onClick={() => setShowList((v) => !v)} title="这篇笔记的对话">
          <span>{conv ? conv.title : pageType?.type ? `${pageType.type}助理` : "助理"}</span>
          {related.length > 0 && <small>{related.length} 个对话<History size={12} /></small>}
        </button>
        {convId && <Link className="icon-btn sm" href={`/c/${convId}`} title="在对话页打开" aria-label="在对话页打开"><FileText size={14} /></Link>}
        <button className="icon-btn sm" onClick={newChat} title="新对话" aria-label="新对话"><Plus size={15} /></button>
        <button className="icon-btn sm mobile-only" onClick={() => setFull((v) => !v)} title={full ? "收成半屏" : "展开"} aria-label={full ? "收成半屏" : "展开"}>{full ? <Minimize2 size={14} /> : <Maximize2 size={14} />}</button>
        <button className="icon-btn sm" onClick={onClose} title="关闭（⌘L）" aria-label="关闭助理"><X size={15} /></button>
      </div>
      {showList && (
        <div className="agent-list">
          <button className={!convId ? "active" : ""} onClick={newChat}><Plus size={13} />新对话</button>
          {related.map((c) => (
            <button key={c.id} className={c.id === convId ? "active" : ""} onClick={() => { setConvId(c.id); rememberConv(subject.id, c.id); setShowList(false); }}>
              <span>{c.title}</span><small>{new Date(c.updatedAt).toLocaleDateString()}</small>
            </button>
          ))}
        </div>
      )}
      <MessageList id={convId} messages={messages ?? EMPTY} run={run} loading={!!convId && !messages} onImage={setLightbox} empty={empty} onInsert={onInsert} />
      <Composer key={`${subject.id}:${convId ?? "new"}`} running={!!run} onSend={send} onStop={() => convId && void API.cancel(convId)}
        placeholder={anchor && output === "note" ? (anchor.text ? "要怎么改这段？例如：改成正式语气、变成表格" : "要在这里写什么？例如：续写一段、插入预算表、把刚才的方案写进来") : sel ? "针对选中的文字提问或下指令" : `问问关于这篇的…`} top={<>{quick}{chips}</>} bottom={outputPicker} autoFocus={false} />
      {lightbox && <Lightbox url={lightbox} onClose={() => setLightbox(null)} />}
    </aside>
  );
}

/// 几个小时内再打开接着聊，否则开新对话
const RESUME_MS = 6 * 3600_000;

/// 打开时接着哪个对话：只接着上次在这篇的助理面板里用的、最近还在聊的那个。
/// 首页、对话页关联过来的对话（在首页聊的会关联到今天的日记）不自动接上：一打开就是别处的上下文很奇怪，
/// 它们在标题旁的「N 个对话」列表里
function pickConv(subjectId: string, related: { id: string; updatedAt: number }[]): string | undefined {
  const last = lastConv(subjectId);
  const c = last ? related.find((x) => x.id === last) : undefined;
  return c && Date.now() - c.updatedAt < RESUME_MS ? c.id : undefined;
}
