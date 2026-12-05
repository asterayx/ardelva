// Agent 侧栏：每个页面都可以带的同一个助理输入框。自动带上「当前在看的内容」（现在是笔记和选中的文字），
// 可以选结果放哪（只回答 / 写进这篇 / 新建笔记）；在这里开始的对话关联到这篇笔记，下次打开接着聊。
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { FileText, History, Plus, Sparkles, TextSelect, X } from "lucide-react";
import { API, type Attachment, type ChatMessage } from "../lib/api";
import type { MessageContext } from "../../src/protocol";
import { useStore } from "../lib/store";
import { Composer, MessageList, selectionLabel, sendChat } from "./Chat";
import { Lightbox } from "./common";
import type { PageType } from "../lib/pages";
import { useAgentRequest } from "../lib/agentRequest";

export type AgentOutput = NonNullable<MessageContext["output"]>;

export interface AgentSubject {
  kind: "note";
  id: string;
  path: string;
  /// 显示用的名字
  title: string;
}

const OUTPUTS: { v: AgentOutput; label: string; hint: string }[] = [
  { v: "answer", label: "回答", hint: "只在这里回答，不改笔记" },
  { v: "note", label: "写进这篇", hint: "让助理直接修改这篇笔记（每次修改前会请你确认）" },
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

const GENERIC_EXAMPLES = ["总结这篇的要点", "这篇还缺什么？列出要补充的问题", "根据这篇起草一封回复邮件"];

export function AgentPanel({ subject, selection, onClose, onInsert, pageType }: {
  subject: AgentSubject;
  /// 编辑器里当前选中的文字（没有为空）
  selection: string;
  onClose: () => void;
  /// 把回答插到笔记光标处
  onInsert?: (text: string) => void;
  /// 这篇的类型（决定快捷指令和结果默认放哪）
  pageType?: PageType | null;
}) {
  const examples = pageType?.actions.length ? pageType.actions : GENERIC_EXAMPLES;
  const defaultOutput: AgentOutput = pageType?.type ? pageType.output : "answer";
  const conversations = useStore((s) => s.conversations);
  const related = useMemo(() => conversations.filter((c) => c.subject?.id === subject.id), [conversations, subject.id]);
  const [convId, setConvId] = useState<string | undefined>(() => pickConv(subject.id, related));
  const [showList, setShowList] = useState(false);
  const [withNote, setWithNote] = useState(true);
  const [withSel, setWithSel] = useState(true);
  const [output, setOutput] = useState<AgentOutput>(defaultOutput);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const messages = useStore((s) => (convId ? s.messages[convId] : undefined));
  const run = useStore((s) => (convId ? s.runs[convId] ?? null : null));

  // 换了一篇笔记：接着这篇上次的对话
  useEffect(() => {
    setConvId(pickConv(subject.id, useStore.getState().conversations.filter((c) => c.subject?.id === subject.id)));
    setShowList(false);
    setWithNote(true);
    setOutput(defaultOutput);
  }, [subject.id, defaultOutput]);
  // 选中的文字变了：默认带上
  useEffect(() => { setWithSel(true); }, [selection]);
  useEffect(() => {
    if (!convId || useStore.getState().messages[convId]) return;
    useStore.getState().loadConversation(convId).catch(() => { rememberConv(subject.id, undefined); setConvId(undefined); });
  }, [convId, subject.id]);

  const sel = withSel ? selection.trim() : "";
  const send = async (text: string, attachments: Attachment[], effort: ChatMessage["effort"], over?: { selection?: string; output?: AgentOutput }) => {
    const useSel = over?.selection ?? sel;
    const out = over?.output ?? output;
    const context: MessageContext = {
      note: withNote || over ? { id: subject.id, path: subject.path } : null,
      selection: useSel ? useSel.slice(0, 8000) : null,
      output: withNote || over ? out : out === "new_note" ? "new_note" : "answer",
    };
    const id = await sendChat({
      id: convId, text, attachments, effort, context,
      subject: { kind: "note", id: subject.id, path: subject.path },
      onCreated: (newId) => { setConvId(newId); rememberConv(subject.id, newId); },
    });
    rememberConv(subject.id, id);
  };

  // 页面里的按钮（随手记的「转成页面」等）请侧栏做的事
  const req = useAgentRequest((st) => st.req);
  useEffect(() => {
    if (!req || req.noteId !== subject.id || run) return;
    if (!useAgentRequest.getState().take(req.seq)) return;
    void send(req.prompt, [], null, { selection: req.selection, output: req.output });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [req, subject.id, run]);

  const newChat = () => { setConvId(undefined); rememberConv(subject.id, undefined); setShowList(false); };
  const conv = related.find((c) => c.id === convId);

  // 对话已经开始后，这类页面的快捷指令收在输入框上面
  const quick = messages?.length && pageType?.actions.length ? (
    <div className="agent-quick">{pageType.actions.map((a) => <button key={a} disabled={!!run} onClick={() => void send(a, [], null)}>{a}</button>)}</div>
  ) : null;
  const chips: ReactNode = (withNote || sel) ? (
    <div className="agent-chips">
      {withNote && <span className="agent-chip" title={subject.path}><FileText size={13} />{subject.title}<button onClick={() => setWithNote(false)} aria-label="不带这篇笔记"><X size={11} /></button></span>}
      {sel && <span className="agent-chip" title={sel}><TextSelect size={13} />选中的「{selectionLabel(sel, 18)}」<button onClick={() => setWithSel(false)} aria-label="不带选中的文字"><X size={11} /></button></span>}
    </div>
  ) : (
    <div className="agent-chips"><button className="agent-chip add" onClick={() => setWithNote(true)}><Plus size={12} />带上「{subject.title}」</button></div>
  );

  const outputPicker = (
    <div className="agent-output" role="radiogroup" aria-label="结果放哪">
      {OUTPUTS.filter((o) => withNote || o.v !== "note").map((o) => (
        <button key={o.v} role="radio" aria-checked={output === o.v} className={output === o.v ? "on" : ""} title={o.hint} onClick={() => setOutput(o.v)}>{o.label}</button>
      ))}
    </div>
  );

  const empty = (
    <div className="agent-empty">
      <Sparkles size={22} strokeWidth={1.5} />
      {pageType?.type && <span className="agent-type">{pageType.type}{pageType.category ? ` · ${pageType.category}` : ""}</span>}
      <p>问关于「{subject.title}」的任何事，或者让助理帮你改写、补充、整理。选中一段文字再问，就只针对那一段。</p>
      {examples.length > 0 && (
        <div className="agent-examples">
          {examples.map((e) => <button key={e} onClick={() => void send(e, [], null)}>{e}</button>)}
        </div>
      )}
    </div>
  );

  return (
    <aside className="agent-panel">
      <div className="agent-head">
        <Sparkles size={15} strokeWidth={1.75} />
        <button className="agent-title" onClick={() => setShowList((v) => !v)} title="这篇笔记的对话">
          <span>{conv ? conv.title : pageType?.type ? `${pageType.type}助理` : "助理"}</span>
          {related.length > 0 && <small>{related.length} 个对话<History size={12} /></small>}
        </button>
        {convId && <Link className="icon-btn sm" href={`/c/${convId}`} title="在对话页打开" aria-label="在对话页打开"><FileText size={14} /></Link>}
        <button className="icon-btn sm" onClick={newChat} title="新对话" aria-label="新对话"><Plus size={15} /></button>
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
        placeholder={sel ? "针对选中的文字提问或下指令" : `问问关于这篇的…`} top={<>{quick}{chips}</>} bottom={outputPicker} autoFocus={false} />
      {lightbox && <Lightbox url={lightbox} onClose={() => setLightbox(null)} />}
    </aside>
  );
}

/// 打开时接着哪个对话：上次在这篇用的（还在的话），否则最近的一个
function pickConv(subjectId: string, related: { id: string }[]): string | undefined {
  const last = lastConv(subjectId);
  if (last && related.some((c) => c.id === last)) return last;
  return related[0]?.id;
}
