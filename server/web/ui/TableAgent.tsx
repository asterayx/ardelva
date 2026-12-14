// 表格页的助理侧栏：和笔记的助理面板同一套对话（Chat 的 MessageList / Composer），自动带上这张表、当前视图、勾选的行
// （服务端 src/tables/index.ts 的 contextFor 附上表结构和数据）。在这里开始的对话关联到这张表，标题旁能找回以前的对话。
// 另有「添加行…」：粘贴一段文字或选一个文件，请助理按表的列整理成行加进来。
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "wouter";
import { FileText, History, ListPlus, Maximize2, Minimize2, Plus, Rows3, Sparkles, Table2, Upload, X } from "lucide-react";
import { API, type Attachment, type ChatMessage } from "../lib/api";
import type { MessageContext } from "../../src/protocol";
import { useStore } from "../lib/store";
import { kindOf, process } from "../lib/attachments";
import { Composer, MessageList, sendChat } from "./Chat";
import { Lightbox, Modal, errorText } from "./common";
import { tableSource, type TableMeta, type TableView } from "../lib/tables";
import { locale, t } from "../lib/i18n";

const EMPTY: ChatMessage[] = [];

/// 页面里的按钮请侧栏发的话（「添加行…」等）
export interface TableAgentRequest { seq: number; prompt: string; attachments?: Attachment[] }

/// 请助理把一段内容整理成这张表的行
export function extractPrompt(table: TableMeta, text: string, hasFile: boolean): string {
  const body = text.trim()
    ? t("\n\n<内容>\n{text}\n</内容>", { text: text.trim().slice(0, 20000) })
    : hasFile ? t("\n\n内容在附件里。") : "";
  return t("把下面的内容按「{table}」的列整理成行，用 table_insert 加进这张表。每条记录一行；只填能从内容里确定的字段，确定不了的留空，不要编造。关联列填对方记录的名字。和表里已有的记录重复的先告诉我，不要重复加。加完列出加了哪些行。", { table: table.name }) + body;
}

export function TableAgentPanel({ sourceSeq, table, view, selected, onClearSelected, onClose, request }: {
  sourceSeq?: number;
  table: TableMeta;
  view: TableView;
  /// 勾选的行 id
  selected: string[];
  onClearSelected: () => void;
  onClose: () => void;
  request: TableAgentRequest | null;
}) {
  const conversations = useStore((s) => s.conversations);
  const related = useMemo(() => conversations.filter((c) => c.subject?.kind === "table" && c.subject.id === table.id), [conversations, table.id]);
  const [convId, setConvId] = useState<string | undefined>(undefined);
  const [showList, setShowList] = useState(false);
  const [withRows, setWithRows] = useState(true);
  const [full, setFull] = useState(false);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const messages = useStore((s) => (convId ? s.messages[convId] : undefined));
  const run = useStore((s) => (convId ? s.runs[convId] ?? null : null));

  useEffect(() => { setConvId(undefined); setShowList(false); }, [table.id]);
  useEffect(() => { setWithRows(true); }, [selected.length]);
  useEffect(() => {
    if (!convId || useStore.getState().messages[convId]) return;
    useStore.getState().loadConversation(convId).catch(() => setConvId(undefined));
  }, [convId]);

  const rows = withRows ? selected : [];
  const isDefaultView = view.id === table.views[0]?.id && !view.filters.length;
  const send = async (text: string, attachments: Attachment[], effort: ChatMessage["effort"]) => {
    const context: MessageContext = {
      table: { id: table.id, name: table.name, view: view.id, seq:await tableSource(table.id,view,rows,sourceSeq), rows: rows.length ? rows : null },
      output: "answer",
    };
    const id = await sendChat({
      id: convId, text, attachments, effort, context,
      subject: { kind: "table", id: table.id, path: table.name },
      onCreated: (newId) => setConvId(newId),
    });
    setConvId(id);
  };

  // 页面里的按钮请侧栏做的事（每个请求只发一次）
  const handled = useRef(0);
  useEffect(() => {
    if (!request || request.seq === handled.current || run) return;
    handled.current = request.seq;
    void send(request.prompt, request.attachments ?? [], null).catch(e=>window.alert(errorText(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request, run]);

  const hasDate = table.columns.some((c) => c.type === "date");
  const hasNumber = table.columns.some((c) => c.type === "number" || c.type === "formula");
  const examples = [
    t("总结这张表的情况"),
    t("找出重复、缺漏或可疑的行"),
    ...(hasDate && hasNumber ? [t("按月汇总，和上个月比一比")] : []),
    ...(selected.length ? [t("对比勾选的这几行")] : []),
  ];
  const conv = related.find((c) => c.id === convId);

  const chips = (
    <div className="agent-chips">
      <span className="agent-chip" title={t("助理会看到这张表的列和数据")}><Table2 size={13} />{table.name}{!isDefaultView && <small>· {view.name}</small>}</span>
      {rows.length > 0 && (
        <span className="agent-chip" title={t("勾选的行会一起交给助理")}><Rows3 size={13} />{t("勾选的 {n} 行", { n: rows.length })}
          <button onClick={() => { setWithRows(false); onClearSelected(); }} aria-label={t("不带勾选的行")}><X size={11} /></button>
        </span>
      )}
    </div>
  );

  const empty = (
    <div className="agent-empty">
      <Sparkles size={22} strokeWidth={1.5} />
      <p>{t("问关于「{name}」的任何事：汇总、对比、找问题，或者让助理帮你加行、改数据、调整列。勾选几行再问，就只针对那几行。", { name: table.name })}</p>
      <div className="agent-examples">
        {examples.map((e) => <button key={e} onClick={() => void send(e, [], null)}>{e}</button>)}
      </div>
    </div>
  );

  return (
    <aside className={`agent-panel ${full ? "full" : ""}`}>
      <div className="agent-head">
        <Sparkles size={15} strokeWidth={1.75} />
        <button className="agent-title" onClick={() => setShowList((v) => !v)} title={t("这张表的对话")}>
          <span>{conv ? conv.title : t("助理")}</span>
          {related.length > 0 && <small>{t("{n} 个对话", { n: related.length })}<History size={12} /></small>}
        </button>
        {convId && <Link className="icon-btn sm" href={`/c/${convId}`} title={t("在对话页打开")} aria-label={t("在对话页打开")}><FileText size={14} /></Link>}
        <button className="icon-btn sm" onClick={() => { setConvId(undefined); setShowList(false); }} title={t("新对话")} aria-label={t("新对话")}><Plus size={15} /></button>
        <button className="icon-btn sm mobile-only" onClick={() => setFull((v) => !v)} title={full ? t("收成半屏") : t("展开")} aria-label={full ? t("收成半屏") : t("展开")}>{full ? <Minimize2 size={14} /> : <Maximize2 size={14} />}</button>
        <button className="icon-btn sm" onClick={onClose} title={t("关闭")} aria-label={t("关闭助理")}><X size={15} /></button>
      </div>
      {showList && (
        <div className="agent-list">
          <button className={!convId ? "active" : ""} onClick={() => { setConvId(undefined); setShowList(false); }}><Plus size={13} />{t("新对话")}</button>
          {related.map((c) => (
            <button key={c.id} className={c.id === convId ? "active" : ""} onClick={() => { setConvId(c.id); setShowList(false); }}>
              <span>{c.title}</span><small>{new Date(c.updatedAt).toLocaleDateString(locale)}</small>
            </button>
          ))}
        </div>
      )}
      <MessageList id={convId} messages={messages ?? EMPTY} run={run} loading={!!convId && !messages} onImage={setLightbox} empty={empty} />
      <Composer key={`${table.id}:${convId ?? "new"}`} running={!!run} onSend={send} onStop={() => convId && void API.cancel(convId)}
        placeholder={rows.length ? t("针对勾选的行提问或下指令") : t("问问关于这张表的…")} top={chips} autoFocus={false} />
      {lightbox && <Lightbox url={lightbox} onClose={() => setLightbox(null)} />}
    </aside>
  );
}

/// 「添加行…」：粘贴文字或选一个文件（邮件、合同、截图、PDF、表格），请助理整理成行
export function AddRowsDialog({ table, onClose, onSubmit }: {
  table: TableMeta;
  onClose: () => void;
  onSubmit: (prompt: string, attachments: Attachment[]) => void;
}) {
  const [text, setText] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const atts: Attachment[] = [];
      if (file) atts.push(await process({ id: crypto.randomUUID(), file, kind: kindOf(file), status: "processing" }));
      onSubmit(extractPrompt(table, text, !!file), atts);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };
  return (
    <Modal title={t("让助理添加行")} onClose={onClose} actions={<>
      <button className="btn ghost" onClick={onClose}>{t("取消")}</button>
      <button className="btn primary" disabled={busy || (!text.trim() && !file)} onClick={() => void submit()}><ListPlus size={15} />{busy ? t("正在上传…") : t("交给助理")}</button>
    </>}>
      <p className="muted" style={{ marginTop: 0 }}>{t("粘贴一段文字（邮件、聊天记录、名单），或者选一个文件（PDF、Word、Excel、图片），助理会按「{name}」的列整理成行加进来，加完告诉你加了什么。", { name: table.name })}</p>
      <textarea className="input" rows={8} value={text} onChange={(e) => setText(e.target.value)} placeholder={t("在这里粘贴…")} style={{ width: "100%", resize: "vertical" }} autoFocus />
      <div className="dt-add-file">
        <button className="btn sm ghost" onClick={() => input.current?.click()}><Upload size={14} />{file ? file.name : t("选文件")}</button>
        {file && <button className="icon-btn xs" onClick={() => setFile(null)} aria-label={t("移除")}><X size={12} /></button>}
        <input ref={input} type="file" hidden onChange={(e) => { setFile(e.target.files?.[0] ?? null); e.target.value = ""; }} />
      </div>
      {error && <div className="todo-err">{error}</div>}
    </Modal>
  );
}
