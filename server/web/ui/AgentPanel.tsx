import { canMakeApp, openApps } from "../lib/lightApps";
import { loadConfirmed } from "../lib/outbox";
import {AgentFrame} from "./AgentFrame";
// Agent 侧栏：每个页面都可以带的同一个助理输入框。自动带上「当前在看的内容」（现在是笔记和选中的文字），
// 可以选结果放哪（只回答 / 写进这篇 / 新建笔记）；在这里开始的对话关联到这篇笔记，下次打开接着聊。
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { FileText, History, Paperclip, Plus, Sparkles, Table2, TextCursorInput, TextSelect, Trash2, X } from "lucide-react";
import { asksForLibrary, localEvidence, applyLocalEdits } from "../lib/localAssistant";
import { API, auth, type Attachment, type ChatMessage } from "../lib/api";
import type { MessageContext } from "../../src/protocol";
import { useStore } from "../lib/store";
import { Composer, MessageList, selectionLabel, sendChat } from "./Chat";
import { Lightbox, useConfirm, toast, errorText } from "./common";
import type { PageType } from "../lib/pages";
import { jotPromptMany, useAgentRequest, type AgentRequest, type JotAction } from "../lib/agentRequest";
import { NotesAPI, type JotChat } from "../lib/notes";
import { jotKey } from "../../src/notes/journal";
import { JotMaterial } from "./JotMaterial";
import type { NoteAnchor } from "../lib/noteAnchor";
import { locale, t } from "../lib/i18n";
import { Tables, type TableMeta } from "../lib/tables";
import { extractPrompt } from "./TableAgent";

export type AgentOutput = NonNullable<MessageContext["output"]>;

export interface AgentSubject {
  /// note = Markdown 笔记；file = 笔记库里的附件（PDF、Word、图片等）
  kind: "note" | "file" | "folder";
  id: string;
  path: string;
  /// 显示用的名字
  title: string;
}

const OUTPUTS: { v: AgentOutput; label: string; hint: string }[] = [
  { v: "answer", label: t("回答"), hint: t("只在这里回答，不改笔记") },
  { v: "note", label: t("写进这篇"), hint: t("让助理写进这篇笔记（点了 ✨ 就写到选中处或光标处；直接写入，可以撤销）") },
  { v: "new_note", label: t("新建笔记"), hint: t("结果存成一篇新笔记，注明来源") },
];

const EMPTY: ChatMessage[] = [];

function editReply(messages: ChatMessage[], messageId: string) {
  return messages.find((m) => m.role === "assistant" && !m.isNote && !m.isError &&
    m.noteEditFor === messageId && m.text.trim());
}

const FILE_EXAMPLES = [t("总结这份文件的要点"), t("列出里面的关键数字和日期"), t("整理成一篇笔记")];
const GENERIC_EXAMPLES = [t("总结这篇的要点"), t("这篇还缺什么？列出要补充的问题"), t("根据这篇起草一封回复邮件")];

/// 可以一起交给助理的附件
export interface AgentFile { id: string; path: string; size: number }

const fileName = (p: string) => p.split("/").pop() ?? p;

export function AgentPanel({ journalDay, visible = true, subject, selection, onClose, onInsert, pageType, files = [], anchor = null, anchorLabel = "", onClearAnchor, onAnswer, currentText, saveCurrent, ask }: {
  journalDay?: string | null;
  visible?: boolean;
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
  /// 写到这里的回答出来了：写进笔记
  currentText?:()=>string|undefined;
  saveCurrent?:()=>Promise<boolean>;
  onAnswer?: (text: string,before?:string) => void;
  /// 点了 ✨：输入框拿到焦点（text 是「@ai 指令」带来的、直接发送的指令）
  ask?: { seq: number; text?: string } | null;
}) {
  const isFile = subject.kind === "file";
  const isFolder = subject.kind === "folder";
  // 页面类型的快捷指令来自服务器（中文）；按界面语言显示和发送
  const examples = pageType?.actions.length ? pageType.actions.map((a) => t(a)) : GENERIC_EXAMPLES;
  const defaultOutput: AgentOutput = pageType?.type ? pageType.output : "answer";
  const conversations = useStore((s) => s.conversations);
  const related = useMemo(() => conversations.filter((c) => c.subject?.id === subject.id && c.subject?.kind === (isFolder ? "folder" : "note")), [conversations, subject.id, isFolder]);
  // 每次打开都是新对话（上下文就是这篇）；面板开着时一直接着这个对话。以前的对话在标题旁的列表里
  const [convId, setConvId] = useState<string | undefined>(undefined);
  const [showList, setShowList] = useState(false);
  /// 「加进表格…」的表格清单（null = 没打开）
  const [tablePick, setTablePick] = useState<TableMeta[] | null>(null);
  const [searchLocal,search]=useState<boolean>();
  const [withNote, setWithNote] = useState(true);
  const [withSel, setWithSel] = useState(true);
  // 页面类型可能在首次保存后才返回，不要因此清空已经开始的对话或用户选定的输出方式。
  const [chosenOutput, setOutput] = useState<AgentOutput>();
  const output = chosenOutput ?? defaultOutput;
  /// 勾选为输入的附件；看的就是附件时默认带上它
  const [picked, setPicked] = useState<Set<string>>(() => new Set(isFile ? [subject.id] : []));
  const [lightbox, setLightbox] = useState<string | null>(null);
  /// 手帐里一条的「写成博客」等：先挑素材，点「开始」才发出
  const [staged, setStaged] = useState<{ req: AgentRequest; kind: JotAction; items: JotChat[] | null; picked: string[]; target: string | null } | null>(null);
  /// 正在挑素材的是哪个请求（取消、换笔记后，晚到的结果不再用）
  const stagedSeq = useRef(0);
  stagedSeq.current = staged?.req.seq ?? 0;
  const messages = useStore((s) => (convId ? s.messages[convId] : undefined));
  const run = useStore((s) => (convId ? s.runs[convId] ?? null : null));

  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState("");
  const [pending, setPending] = useState<{ convId: string; messageId: string; anchor: NoteAnchor | null; before?: string; create?: boolean } | null>(null);
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, [subject.id]);
  const [composerKey, setComposerKey] = useState(0);
  const selectChat = (id?: string) => {
    request.current++;
    setComposerKey((key) => key + 1);
    setPending(null);
    setSending(false);
    setProblem("");
    setConvId(id);
    setShowList(false);
    search(undefined);
    setWithNote(true);
    setOutput(defaultOutput);
    setPicked(new Set(subject.kind === "file" ? [subject.id] : []));
    setStaged(null);
  };
  // 选中的文字变了：默认带上
  useEffect(() => { setWithSel(true); }, [selection]);
  useEffect(() => {
    if (!convId || useStore.getState().messages[convId]) return;
    loadConfirmed(convId).catch((e) => setProblem(errorText(e)));
  }, [convId, subject.id]);

  const sel = withSel ? selection.trim() : "";
  const send = async (text: string, attachments: Attachment[], effort: ChatMessage["effort"], over?: { selection?: string; output?: AgentOutput; chats?: string[] }, inline = false, executionMode?: ChatMessage["executionMode"]) => {
    if (sending || pending) return false;
    const rawOut = inline ? "note" : over?.output ?? output;
    const rawHere = !over && (withNote || inline) && !isFile && rawOut === "note" && anchor && onAnswer ? anchor : null;
    // P0-02: Plan mode is strictly read-only; Confirm mode disallows unconfirmed direct-anchor or local auto-writeback.
    const blockDirectWrite =
      executionMode === "plan"
      || (executionMode === "confirm" && (!!rawHere || (auth.localLibrary && (rawOut === "note" || rawOut === "new_note"))));
    const out: AgentOutput = blockDirectWrite ? "answer" : rawOut;
    const here = blockDirectWrite ? null : rawHere;
    const useSel = rawHere ? rawHere.text.trim() : over?.selection ?? sel;
    if (here && (here.text.length > 8000 || (here.text && !useSel))) {
      setProblem(t("请选择 1 至 8000 个非空白字符，较长的内容请分段修改"));
      return false;
    }
    const fileIds = [...picked].filter((id) => id === subject.id || files.some((f) => f.id === id));
    const context: MessageContext = {
      folder: isFolder ? { id: subject.id, path: subject.path } : null,
      note: !isFolder && (withNote || inline || over || isFile) ? { id: subject.id, path: subject.path } : null,
      selection: useSel ? useSel.slice(0, 8000) : null,
      output: isFolder ? "answer" : isFile ? (out === "new_note" ? "new_note" : "answer") : withNote || inline || over ? out : out === "new_note" ? "new_note" : "answer",
      files: fileIds.length ? fileIds : null,
      anchor: here ? { selected: !!here.text, before: here.before, after: here.after } : null,
      ...(over?.chats ? { chats: over.chats } : {}),
    };
    let submitted = false;
    const seq = ++request.current;
    setSending(true);
    setProblem("");
    try {
    if (auth.syncedLibrary && context.note && !isFile && saveCurrent) {
      try {
        if (!await saveCurrent()) { toast(t("未保存")); return false; }
      } catch (e) { toast(errorText(e)); return false; }
    }
    let evidence:string|undefined, before:string|undefined;
    if(auth.localLibrary && context.note && !isFile){
      try {
        const body=currentText?.()??(await NotesAPI.read(subject.id)).content;
        if(body==null)throw new Error(t("无法读取当前笔记"));
        context.local=true;
        evidence=await localEvidence(context,body,text,searchLocal??asksForLibrary(text));
        if(context.output==="note"&&!here)before=body;
      } catch(e){toast(errorText(e));return false;}
    }
    if (request.current !== seq) return false;
    const create=context.local && context.output==="new_note";
      await sendChat({
        id: convId, text, attachments, effort, executionMode, context, localEvidence:evidence,
        subject: { kind: isFolder ? "folder" : "note", id: subject.id, path: subject.path },
        onCreated: setConvId,
        onMessage: () => { submitted = true; },
        onAccepted: (id, messageId) => {
          if (request.current !== seq) return;
          if (here || before !== undefined || create) setPending({ convId: id, messageId, anchor: here, before, create });
          if (fileIds.length) setPicked(new Set());
        },
      });
    } catch (e) {
      if (request.current === seq) setProblem(t("发送失败：{error}", { error: errorText(e) }));
    } finally {
      if (request.current === seq) setSending(false);
    }
    // 进入发送队列后，失败的消息在原位重试，避免再次从输入框提交。
    return submitted;
  };

  // 页面里的按钮（随手记的「转成页面」等）请侧栏做的事
  const req = useAgentRequest((st) => st.req);
  useEffect(() => {
    if (!visible || !req || req.noteId !== subject.id || run || sending || pending) return;
    if (!useAgentRequest.getState().take(req.seq)) return;
    if (!req.jot) { void send(req.prompt, [], null, { selection: req.selection, output: req.output }); return; }
    // 手帐里的一条：找到它所在的对话，默认带上同一次对话的几问，让用户挑；对不上首页说的话（手写的随手记）时直接发出
    const jot = req.jot;
    setStaged({ req, kind: jot.kind, items: null, picked: [], target: null });
    stagedSeq.current = req.seq;
    NotesAPI.journalChats(subject.id).then(({ items }) => {
      if (stagedSeq.current !== req.seq) return;
      const key = jotKey(jot.text);
      const me = items.find((x) => x.text === key) ?? (key.length >= 12 ? items.find((x) => x.text.startsWith(key)) : undefined);
      if (me) { setStaged({ req, kind: jot.kind, items, picked: items.filter((x) => x.convId === me.convId).map((x) => x.id), target: null }); return; }
      setStaged(null);
      void send(req.prompt, [], null, { selection: req.selection, output: req.output });
    }).catch(() => {
      if (stagedSeq.current !== req.seq) return;
      setStaged(null);
      void send(req.prompt, [], null, { selection: req.selection, output: req.output });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, req, subject.id, run, sending, pending]);

  // 只接收与这条指令对应的最终回答。流式片段、工具输出和系统提示都不能写进正文。
  const reply = pending && editReply(messages ?? EMPTY, pending.messageId);
  const running = !!run;
  useEffect(() => {
    if (!pending || pending.convId !== convId || !reply || running) return;
    setPending(null);
    const p = pending, last = reply;
    if(p.create){
      const path=subject.path.replace(/[^/]+$/,"")+t("新笔记")+"-"+Date.now()+".md";
      void NotesAPI.save({path,content:last.text,baseRev:0}).then(()=>toast(path)).catch(e=>toast(errorText(e)));
    } else if(p.before!==undefined){
      const after=applyLocalEdits(p.before,last.text);
      if(after===null)toast(t("无法唯一匹配原文，未修改笔记"));
      else onAnswer?.(after,p.before);
    } else if (anchor !== pending.anchor) setProblem(t("选区已改变，未自动写入，请查看助理回复"));
    else onAnswer?.(reply.text);
  }, [pending, convId, reply, running, anchor, onAnswer]);

  // 手机切后台或网络抖动时可能漏收开始或结束事件。只查询已接收的请求，不重新发送。
  useEffect(() => {
    if (!pending || pending.convId !== convId || (reply && !running)) return;
    let live = true;
    let timer: number;
    let failures = 0;
    const check = async () => {
      try {
        const snapshot = await API.conversation(convId);
        if (!live) return;
        failures = 0;
        if (!snapshot.run) {
          const st = useStore.getState();
          // 只补齐当前消息之后的结果，避免重复处理整段历史。
          const start = snapshot.messages.findIndex((m) => m.id === pending.messageId);
          const tail = start < 0 ? [] : snapshot.messages.slice(start + 1);
          if (!st.messages[convId]) {
            useStore.setState((s) => ({ messages: { ...s.messages, [convId]: snapshot.messages } }));
          } else {
            for (const m of tail) st.upsertMessage(convId, m);
          }
          st.setRun(convId, null);
          if (!editReply(tail, pending.messageId)) {
            setPending(null);
            setProblem(t("未收到完整的修改结果，笔记未改动"));
          }
          return;
        }
        if (!useStore.getState().runs[convId]) useStore.getState().setRun(convId, snapshot.run);
      } catch (e) {
        if (!live) return;
        if (++failures >= 3) {
          setPending(null);
          setProblem(errorText(e));
          return;
        }
      }
      timer = window.setTimeout(check, 4000);
    };
    timer = window.setTimeout(check, running && !reply ? 8000 : 1200);
    return () => { live = false; clearTimeout(timer); };
  }, [pending, convId, reply, running]);

  // 指令只消费一次。忙碌时显示未发送的指令，避免重开面板后重发。
  const handledAsk = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!visible || !ask || handledAsk.current === ask.seq) return;
    handledAsk.current = ask.seq;
    if (anchor && !isFile) { setWithNote(true); setOutput("note"); }
    if (ask.text) {
      if (run || sending || pending) { setProblem(t("助理正忙，未发送指令：{text}", { text: ask.text })); return; }
      void send(ask.text, [], null, undefined, !!anchor);
    } else setTimeout(() => document.querySelector<HTMLTextAreaElement>(".agent-panel textarea")?.focus(), 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, ask?.seq]);

  /// 把选中的文字（没选就是整篇）按某张表的列整理成行加进去
  const openTablePick = () => {
    if (tablePick) { setTablePick(null); return; }
    Tables.list().then((r) => setTablePick(r.tables)).catch(() => setTablePick([]));
  };
  const addToTable = (tbl: TableMeta) => {
    setTablePick(null);
    if (sel.length > 20000) { setProblem(t("内容超过 20000 个字符，请分批添加")); return; }
    const prompt = extractPrompt(tbl, sel, false) + (sel ? "" : t("\n\n内容就是当前这篇笔记（只取和这张表有关的部分）。"));
    void send(prompt, [], null, { selection: "", output: "answer" });
  };

  /// 挑好素材，发出去；extra 是在输入框里补充的话
  const startStaged = (extra?: string, attachments: Attachment[] = [], effort: ChatMessage["effort"] = null, executionMode?: ChatMessage["executionMode"]) => {
    const st = staged;
    if (!st) return;
    setStaged(null);
    // 挑了好几问：发出去的话里把这几条都列出来，不再只说点进来的那一条
    const chosen = (st.items ?? []).filter((x) => st.picked.includes(x.id));
    let prompt = chosen.length > 1 ? jotPromptMany(st.kind, chosen) : st.req.prompt;
    if (st.target) prompt += "\n" + t("用户已经选好并入「[[{page}]]」，不用再找，直接说明放在哪一节、写成什么样。", { page: st.target });
    if (extra?.trim()) prompt += "\n\n" + extra.trim();
    void send(prompt, attachments, effort, { selection: st.req.selection, output: st.req.output, chats: st.picked }, false, executionMode);
  };

  const newChat = () => selectChat();

  // 从笔记里开的对话多半是一次性的：列表里可以一条条删，也可以把这篇的全部删掉
  const confirm = useConfirm();
  const removeConvs = async (ids: string[]) => {
    const title = ids.length === 1 ? t("删除这个对话？") : t("删除这篇的全部 {n} 个对话？", { n: ids.length });
    if (!(await confirm.ask(title, { body: t("对话里的附件和生成的文件也会一起删除，无法恢复。"), confirm: t("删除"), danger: true }))) return;
    for (const id of ids) {
      await API.remove(id);
      useStore.getState().removeConversation(id);
    }
    if (convId && ids.includes(convId)) newChat();
  };
  const conv = related.find((c) => c.id === convId);

  // 对话已经开始后，这类页面的快捷指令收在输入框上面
  const quick = messages?.length && pageType?.actions.length ? (
    <div className="agent-quick">{pageType.actions.map((a) => <button key={a} disabled={!!run} onClick={() => void send(t(a), [], null)}>{t(a)}</button>)}</div>
  ) : null;
  const toggleFile = (id: string) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const allFiles: AgentFile[] = isFile ? [{ id: subject.id, path: subject.path, size: 0 }] : files;
  const fileChips = allFiles.map((f) => picked.has(f.id) ? (
    <span key={f.id} className="agent-chip file" title={t("{path}（服务器解析后交给助理）", { path: f.path })}><Paperclip size={12} />{fileName(f.path)}<button onClick={() => toggleFile(f.id)} aria-label={t("不带 {name}", { name: fileName(f.path) })}><X size={11} /></button></span>
  ) : (
    <button key={f.id} className="agent-chip add" title={t("把附件「{path}」一起交给助理", { path: f.path })} onClick={() => toggleFile(f.id)}><Paperclip size={12} />{fileName(f.path)}</button>
  ));
  const chips: ReactNode = isFolder ? null : isFile ? <div className="agent-chips">{fileChips}</div> : (withNote || sel || anchor) ? (
    <div className="agent-chips">
      {auth.localLibrary && withNote && <select className="agent-chip" aria-label={t("本机检索范围")}
        title={t("当前正文和命中的片段将发送给模型")} value={searchLocal===undefined?"auto":searchLocal?"library":"note"}
        onChange={e=>search(e.target.value==="auto"?undefined:e.target.value==="library")}>
        <option value="auto">{t("按提问检索")}</option><option value="note">{t("仅当前笔记")}</option>
        <option value="library">{t("个人知识库")}</option>
      </select>}
      {withNote && <span className="agent-chip" title={subject.path}><FileText size={13} />{subject.title}<button onClick={() => setWithNote(false)} aria-label={t("不带这篇笔记")}><X size={11} /></button></span>}
      {anchor && output === "note" && <span className="agent-chip here" title={t("回答会直接写到这里，可以撤销")}><TextCursorInput size={13} />{t("写到{place}", { place: anchorLabel })}<button onClick={onClearAnchor} aria-label={t("不写到这里，让助理自己决定改哪里")}><X size={11} /></button></span>}
      {sel && !(anchor && output === "note" && anchor.text.trim() === sel) && <span className="agent-chip" title={sel}><TextSelect size={13} />{t("选中的「{text}」", { text: selectionLabel(sel, 18) })}<button onClick={() => setWithSel(false)} aria-label={t("不带选中的文字")}><X size={11} /></button></span>}
      {fileChips}
      <button className="agent-chip add" title={t("让助理把{what}整理成行，加进一张表格", { what: sel ? t("选中的文字") : t("这篇笔记里的记录") })} onClick={openTablePick}><Table2 size={12} />{t("加进表格…")}</button>
    </div>
  ) : (
    <div className="agent-chips"><button className="agent-chip add" onClick={() => setWithNote(true)}><Plus size={12} />{t("带上「{title}」", { title: subject.title })}</button>{fileChips}</div>
  );

  const outputPicker = (
    <div className="agent-output" role="radiogroup" aria-label={t("结果放哪")}>
      {OUTPUTS.filter((o) => (withNote && !isFile) || o.v !== "note").map((o) => (
        <button key={o.v} role="radio" aria-checked={output === o.v} className={output === o.v ? "on" : ""} title={o.hint} onClick={() => setOutput(o.v)}>{o.v === "note" && anchor ? t("写到这里") : o.label}</button>
      ))}
    </div>
  );

  const empty = (
    <div className="agent-empty">
      <Sparkles size={22} strokeWidth={1.5} />
      {pageType?.type && <span className="agent-type">{t(pageType.type)}{pageType.category ? ` · ${t(pageType.category)}` : ""}</span>}
      <p>{isFolder ? (auth.localLibrary ? t("可以整理这个文件夹及子文件夹中的分类、目录、命名和内容。修改需确认，范围外内容请另选工作文件夹。") : t("可以整理这个文件夹及子文件夹中的分类、目录、命名和内容。涉及范围外修改时会提示并请求确认。")) : isFile
        ? t("问关于「{title}」的任何事：总结、提取要点、对照笔记写方案。服务器会读出里面的文字（PDF、Word、Excel、PPT），图片直接交给模型看。", { title: subject.title })
        : files.length
          ? t("问关于「{title}」的任何事，或者让助理帮你改写、补充、整理。选中一段文字再问，就只针对那一段。下面的附件点一下就会一起交给助理。", { title: subject.title })
          : t("问关于「{title}」的任何事，或者让助理帮你改写、补充、整理。选中一段文字再问，就只针对那一段。", { title: subject.title })}</p>
      {examples.length > 0 && (
        <div className="agent-examples">
          {(isFolder ? [t("按内容分类并整理这个文件夹"), t("检查命名和目录结构，提出整理建议"), t("查找重复内容，先列出合并建议")] : isFile ? FILE_EXAMPLES : examples).map((e) => (
            <button key={e} onClick={() => {
              const readOnlyQuick = !isFolder && !isFile && !pageType?.actions?.length;
              if (readOnlyQuick) setOutput("answer");
              void send(e, [], null, readOnlyQuick ? { output: "answer" } : undefined);
            }}>{e}</button>
          ))}
        </div>
      )}
    </div>
  );

  // 面板关闭时保留对话和等待中的写回，编辑器换篇时由 key 重置。
  if (!visible) return null;
  return (
    <AgentFrame onClose={onClose} title={<>
        <button className="agent-title" onClick={() => setShowList((v) => !v)} title={isFolder ? t("这个文件夹的对话") : t("这篇笔记的对话")}>
          <span>{conv ? conv.title : pageType?.type ? t("{type}助理", { type: t(pageType.type) }) : t("助理")}</span>
          {related.length > 0 && <small>{t("{n} 个对话", { n: related.length })}<History size={12} /></small>}
        </button>
        {convId && <Link className="icon-btn sm" href={`/c/${convId}`} title={t("在对话页打开")} aria-label={t("在对话页打开")}><FileText size={14} /></Link>}
        <button className="icon-btn sm" onClick={newChat} title={t("新对话")} aria-label={t("新对话")}><Plus size={15} /></button>
    </>}>
      {tablePick && (
        <div className="agent-list">
          {tablePick.length === 0 && <div className="agent-list-empty">{t("还没有表格，先在「表格」里建一张")}</div>}
          {tablePick.map((x) => (
            <button key={x.id} onClick={() => addToTable(x)} disabled={!!run}><Table2 size={13} /><span>{x.name}</span><small>{t("{n} 行", { n: x.rows })}</small></button>
          ))}
        </div>
      )}
      {showList && (
        <div className="agent-list">
          <button className={!convId ? "active" : ""} onClick={newChat}><Plus size={13} />{t("新对话")}</button>
          {related.map((c) => (
            <div key={c.id} className="agent-list-row">
              <button className={c.id === convId ? "active" : ""} onClick={() => selectChat(c.id)}>
                <span>{c.title}</span><small>{new Date(c.updatedAt).toLocaleDateString(locale)}</small>
              </button>
              <button className="agent-list-del" onClick={() => void removeConvs([c.id])} title={t("删除")} aria-label={t("删除")}><Trash2 size={13} /></button>
            </div>
          ))}
          {related.length > 1 && (
            <button className="agent-list-danger" onClick={() => void removeConvs(related.map((c) => c.id))}><Trash2 size={13} />{t("删除这篇的全部对话")}</button>
          )}
        </div>
      )}
      {isFolder && <div className="folder-agent-scope" role="status">{t("工作范围：{path}（含子文件夹）", { path: subject.path })}<div className="muted">{auth.localLibrary ? t("在本机知识库整理；AI 会读取此文件夹内所需内容") : t("云端整理，完成后同步到本机")}</div></div>}
      {confirm.node}
      <MessageList onSend={send} id={convId} messages={messages ?? EMPTY} run={run} loading={!!convId && !messages} onImage={setLightbox} empty={empty} onInsert={onInsert} />
      {journalDay && staged?.items && canMakeApp() && <button className="btn sm" onClick={()=>openApps({
        kind:"journal",day:journalDay,noteId:subject.id,
        questions:(staged.items??[]).filter(q=>staged.picked.includes(q.id)).map(q=>({conv:q.convId,id:q.id,text:q.text,selected:true})),
      })}>{t("做成小应用")}</button>}
      {staged && (
        <JotMaterial kind={staged.kind} items={staged.items} picked={staged.picked} target={staged.target}
          onPicked={(picked) => setStaged((st) => st && { ...st, picked })} onTarget={(target) => setStaged((st) => st && { ...st, target })}
          onCancel={() => setStaged(null)} />
      )}
      {problem && <div className="msg-error" role="alert">{problem}</div>}
      {!run && (sending || pending) && <div className="working" role="status"><i />{sending ? t("正在发送…") : t("正在等待修改结果…")}</div>}
      <Composer disabled={sending || !!pending || (!!run && !!anchor && output === "note")} key={composerKey} running={!!run} onSend={staged?.items ? async (text, att, effort, mode) => startStaged(text, att, effort, mode) : (text, att, effort, mode) => send(text, att, effort, undefined, false, mode)} onStop={() => convId && void API.cancel(convId)}
        placeholder={isFolder ? t("让助理整理这个文件夹…") : staged?.items ? t("可以补充要求（选填），或者直接点「开始」") : anchor && output === "note" ? (anchor.text ? t("要怎么改这段？例如：改成正式语气、变成表格") : t("要在这里写什么？例如：续写一段、插入预算表、把刚才的方案写进来")) : sel ? t("针对选中的文字提问或下指令") : t("问问关于这篇的…")} top={<>{quick}{staged?.items ? null : chips}</>} bottom={isFolder || staged?.items ? null : outputPicker} autoFocus={false} sendLabel={staged?.items ? t("开始") : undefined} />
      {lightbox && <Lightbox url={lightbox} onClose={() => setLightbox(null)} />}
    </AgentFrame>
  );
}

