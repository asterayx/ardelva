// 首页：对话式的今日手帐。在这里说的每句话都带上时间记进今天手帐的「随心聊」（「随手记」留给自己写），同时交给助理回答或去做；
// 对话挂在今天的手帐上（subject = 手帐），一天一篇手帐、默认接着当天最近的对话。过了零点自动换到新一天的手帐和新对话。
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocation } from "wouter";
import { NotebookTabs, SquarePen } from "lucide-react";
import { API, type Attachment, type ChatMessage } from "../lib/api";
import { useStore } from "../lib/store";
import { sync } from "../lib/sync";
import { NotesAPI, type NoteMeta } from "../lib/notes";
import { Composer, MessageList, sendChat } from "./Chat";
import { Lightbox, TopBar, errorText } from "./common";
import symbol from "../symbol.svg";

const EMPTY: ChatMessage[] = [];

/// 只是客气话、不值得记的短回复
const TRIVIAL = /^(好的?|好吧|嗯+|哦+|噢+|行|可以|收到|知道了|明白了?|谢谢(你|啦)?|多谢|辛苦了|ok(ay)?|thanks?( you)?|thx|👍|🙏)[\s!！。.~～]*$/i;
export const worthJotting = (t: string) => !!t.trim() && !TRIVIAL.test(t.trim());

const title = (n: NoteMeta) => n.path.split("/").pop()!.replace(/\.md$/i, "");

export function HomePage({ menu, fresh }: { menu: ReactNode; fresh?: boolean }) {
  const [, navigate] = useLocation();
  const [note, setNote] = useState<NoteMeta | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const conversations = useStore((s) => s.conversations);
  const listLoaded = useStore((s) => s.listLoaded);
  /// undefined = 还没选；null = 新话题
  const [convId, setConvId] = useState<string | null | undefined>(fresh ? null : undefined);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const noteRef = useRef<NoteMeta | null>(null);
  noteRef.current = note;

  // 今天的手帐：打开时、回到页面时、每 5 分钟看一次（过了零点就换成新的一天）
  useEffect(() => {
    let live = true;
    const load = () => NotesAPI.today().then((n) => {
      if (!live) return;
      setErr(null);
      if (noteRef.current && noteRef.current.id !== n.id) setConvId(null);
      setNote(n);
    }).catch((e) => live && setErr(errorText(e)));
    void load();
    const vis = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", vis);
    const t = window.setInterval(load, 5 * 60_000);
    return () => { live = false; document.removeEventListener("visibilitychange", vis); clearInterval(t); };
  }, []);

  // 默认接着今天最近的对话（只算在首页聊的；在手帐的助理面板里改笔记的对话不算）
  const related = useMemo(() => note ? conversations.filter((c) => (c.subject?.id === note.id || c.subject?.path === note.path) && c.subject.via !== "note") : [], [conversations, note]);
  useEffect(() => {
    if (convId !== undefined || !note || !listLoaded) return;
    setConvId(related.length ? [...related].sort((a, b) => b.updatedAt - a.updatedAt)[0].id : null);
  }, [convId, note, listLoaded, related]);

  const id = convId ?? undefined;
  const messages = useStore((s) => (id ? s.messages[id] : undefined));
  const run = useStore((s) => (id ? s.runs[id] ?? null : null));
  useEffect(() => {
    sync.openConversation = id;
    if (!id || useStore.getState().messages[id]) return;
    useStore.getState().loadConversation(id).catch(() => setConvId(null));
  }, [id]);

  const send = useCallback(async (text: string, attachments: Attachment[], effort: ChatMessage["effort"]) => {
    let n = noteRef.current;
    let target = id;
    if (worthJotting(text)) {
      try {
        const r = await NotesAPI.jot(text);
        // 记到的是另一篇：已经是新的一天了，换成新手帐和新对话
        if (n && r.note.id !== n.id) target = undefined;
        n = r.note;
        setNote(r.note);
      } catch { /* 没记上也照样问 */ }
    }
    if (!n) n = await NotesAPI.today();
    const ref = { id: n.id, path: n.path };
    await sendChat({
      id: target, text, attachments, effort,
      context: { note: ref, output: "answer", source: "home" },
      subject: { kind: "note", ...ref },
      onCreated: (c) => setConvId(c),
    });
    if (fresh) navigate("/", { replace: true });
  }, [id, fresh, navigate]);

  const empty = (
    <div className="welcome home-welcome"><div>
      <img src={symbol} alt="" />
      <h2>有什么可以帮你？</h2>
      {err ? <p className="error-text">打不开今日手帐：{err}</p>
        : <p>说的每句话都会带上时间记进今天手帐的「随心聊」{note ? <span className="nowrap">（<a href={`/notes/${note.id}`} onClick={(e) => { e.preventDefault(); navigate(`/notes/${note.id}`); }}>{title(note)}</a>），</span> : "，"}<br />问题和要办的事交给助理。</p>}
    </div></div>
  );

  return (
    <>
      <TopBar menu={menu} title={note ? title(note) : ""} bordered={!!id}>
        {id && <button className="btn ghost sm" onClick={() => setConvId(null)} title="今天开始一个新话题（同样记进今日手帐）"><SquarePen size={14} />新话题</button>}
        {note && <button className="btn ghost sm" onClick={() => navigate(`/notes/${note.id}`)} title="打开今天的手帐"><NotebookTabs size={14} />手帐</button>}
      </TopBar>
      <MessageList id={id} messages={messages ?? EMPTY} run={run} loading={!!id && !messages} onImage={setLightbox} empty={empty} />
      <Composer key={id ?? `new-${note?.id ?? ""}`} running={!!run} onSend={send} onStop={() => id && API.cancel(id)}
        placeholder="问点什么，或者记一笔…" />
      {lightbox && <Lightbox url={lightbox} onClose={() => setLightbox(null)} />}
    </>
  );
}
