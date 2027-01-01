import { homeTarget, inNote, LAST_CONVERSATION } from "../lib/lastConversation";
import {BrandLinkHost} from "./BrandLinkHost";
import { accountKey } from "../lib/account";
// 「对话」：/chats 是全部对话（按时间分组，可搜索、按来源筛选，正在运行的带脉冲点、跑完没看的带未读点）；/c/:id 只显示打开的对话
// （最近的对话在侧栏「助理」下面）。打开网页（/）直接进上次打开的对话，没有就进最近的随心聊；/chat 是新对话。
// 新对话和从这里开始的对话（subject.via = home）说的话都记进今天手帐的「随心聊」；在笔记助理面板里开始的对话照常发送。
// 多个对话可以同时运行，切走不影响；别的对话跑完了会弹出「“标题”已完成」（见 lib/runWatch.ts）。
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { Folder, Files, ListChecks, PenLine, Pencil, ScanText, MessagesSquare, FileText, NotebookTabs, RotateCcw, Search, SquarePen, Table2, Trash2, X } from "lucide-react";
import { loadConfirmed, useOutbox } from "../lib/outbox";
import { APIError, API, type Attachment, type ChatMessage, type ConversationSummary } from "../lib/api";
import { useStore } from "../lib/store";
import { sync } from "../lib/sync";
import { useRunWatch } from "../lib/runWatch";
import { useRecent } from "../lib/recent";
import { RowMenu, treeActions } from "./notes/Tree";
import { NotesAPI, useNotes, subjectNoteId, type NoteMeta } from "../lib/notes";
import { Composer, ConversationMenu, MessageList, sendChat } from "./Chat";
import { chatFiles, type ChatFile } from "./ChatFiles";
import { ConversationFilesPane } from "./ConversationFilesPane";
import { Lightbox, Modal, TopBar, errorText, toast, useConfirm } from "./common";
import { worthJotting } from "../../src/notes/journal";
import { lang, locale, t, tx } from "../lib/i18n";
import { prefs } from "../lib/prefs";
import { rememberTodayJournal } from "./MobileTabs";
import stillLake from "../Scenes.xcassets/StillLake.imageset/StillLake.svg";

const EMPTY: ChatMessage[] = [];

export { homeTarget, inNote, lastConversationHref, LAST_CONVERSATION } from "../lib/lastConversation";
type Filter = "all" | "home" | "note" | "trash";
const filters = (): { key: Filter; label: string }[] => [{ key: "all", label: t("全部") }, { key: "home", label: t("随心聊") }, { key: "note", label: t("笔记里") }, { key: "trash", label: t("回收站") }];

export const noteTitle = (p: string) => p.split("/").pop()!.replace(/\.md$/i, "");
/// 在笔记的助理面板里开始的对话（其余都算随心聊）

export function groupOf(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const day = 86_400_000;
  if (ts >= today.getTime()) return t("今天");
  if (ts >= today.getTime() - day) return t("昨天");
  if (ts >= today.getTime() - 6 * day) return t("最近 7 天");
  if (d.getFullYear() === today.getFullYear()) return lang === "zh" ? `${d.getMonth() + 1} 月` : d.toLocaleDateString(locale, { month: "long" });
  return t("{year} 年", { year: d.getFullYear() });
}

export function groupConversations(list: ConversationSummary[]) {
  const out: { label: string; items: ConversationSummary[] }[] = [];
  for (const c of list) {
    const g = groupOf(c.updatedAt);
    if (out[out.length - 1]?.label !== g) out.push({ label: g, items: [] });
    out[out.length - 1].items.push(c);
  }
  return out;
}

const timeOf = (ts: number) => {
  const d = new Date(ts);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString(locale, lang === "zh" ? { month: "numeric", day: "numeric" } : { month: "short", day: "numeric" });
};

/// 今天的手帐：打开时、回到页面时、每 5 分钟看一次
function useToday() {
  const [note, setNote] = useState<NoteMeta | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const load = () => NotesAPI.today().then((n) => { if (live) { setErr(null); setNote(n); } }).catch((e) => live && setErr(errorText(e)));
    void load();
    const vis = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", vis);
    const t = window.setInterval(load, 5 * 60_000);
    return () => { live = false; document.removeEventListener("visibilitychange", vis); clearInterval(t); };
  }, []);
  return { note, setNote, err };
}

/// mode：home = 打开网页时（跳到最近的对话）；new = 新对话；list = 全部对话；open = 打开 id
// 打开今日手帐要等个人库第一次同步完（附件多时要一会儿）：稍等片刻还没打开就说明在做什么，并给出先进对话的出口，不留空白页
function OpeningJournal() {
  const [show, setShow] = useState(false);
  useEffect(() => { const timer = setTimeout(() => setShow(true), 1500); return () => clearTimeout(timer); }, []);
  if (!show) return null;
  return <div className="empty" role="status">
    <p>{t("正在打开今日手帐…")}</p>
    <p className="hint">{t("第一次在这台设备上使用时要先同步个人知识库，文件多时需要一会儿。")}</p>
    <Link className="btn sm" href="/chat"><SquarePen size={14} />{t("新对话")}</Link>
  </div>;
}

export function ConversationsPage({ id, mode, menu }: { id?: string; mode: "home" | "new" | "list" | "open"; menu: ReactNode }) {
  const [, navigate] = useLocation();
  const conversations = useStore((s) => s.conversations);
  const loaded = useStore((s) => s.listLoaded);

  // 打开网页：设置里选了「今日手帐」（宽屏默认）就打开今天的手帐（没有就按日记模板新建）；
  // 否则（或手帐打不开）进上次打开的对话，没有就进最近的随心聊，再没有就是新对话
  const journal = mode === "home" && prefs.home === "journal";
  const [journalFailed, setJournalFailed] = useState(false);
  useEffect(() => {
    if (!journal) return;
    let live = true;
    NotesAPI.today()
      .then((n) => { rememberTodayJournal(n.id); if (live) navigate(`/notes/${n.id}`, { replace: true }); })
      // 手帐打不开：和不开手帐时一样，按下面的规矩进对话（同样要等列表读完）
      .catch(() => { if (live) setJournalFailed(true); });
    return () => { live = false; };
  }, [journal, navigate]);
  const complete = useStore((s) => s.listComplete);
  const failed = useStore((s) => s.listFailed);
  useEffect(() => {
    if (mode !== "home" || (journal && !journalFailed)) return;
    const to = homeTarget(conversations, { loaded, complete, failed });
    if (to) navigate(to, { replace: true });
  }, [mode, journal, journalFailed, loaded, complete, failed, conversations, navigate]);
  useEffect(() => { if (id) { localStorage.setItem(accountKey(LAST_CONVERSATION), id); useRecent.getState().touchConversation(id); } }, [id]);

  // 最近的对话列在侧栏「助理」下面；全部对话（搜索、按来源筛选）是单独的一页（/chats），打开的对话占满右边
  if (mode === "list") return <div className="convs list-page"><ConversationList id={id} menu={menu} /></div>;
  if (mode === "home") return <div className="convs"><div className="convs-main">{journal && !journalFailed && <OpeningJournal />}</div></div>;
  return <ConversationPane key={id ?? "new"} id={id} menu={menu} />;
}

function useMessageSearch(query: string, trashed: boolean) {
  const [result, setResult] = useState<{ hits: Map<string, string>; more: boolean; before?: number; error?: boolean }>();
  const [request, setRequest] = useState<{ before?: number; hits?: Map<string, string> }>({});
  useEffect(() => {
    setResult(undefined);
    setRequest({});
  }, [query, trashed]);
  useEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      const hits = new Map(request.hits);
      let before = request.before;
      try {
        // 自动推进少量批次，长历史由用户决定是否继续。
        for (let i = 0; i < 4; i++) {
          const page = await API.searchConversations(query, trashed, controller.signal, before);
          if (controller.signal.aborted) return;
          for (const r of page.hits) if (!hits.has(r.id)) hits.set(r.id, r.snippet);
          before = page.next;
          if (!before || hits.size >= 100) break;
        }
        setResult({ hits, more: !!before, before });
      } catch {
        if (!controller.signal.aborted) setResult({ hits, more: true, error: true, before });
      }
    }, request.before ? 0 : 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, trashed, request]);
  const resume = () => {
    setRequest({ before: result?.before, hits: result?.hits });
    setResult(undefined);
  };
  return { hits: result?.hits ?? request.hits, searching: !!query && !result, incomplete: !!query && (!result || result.more), result, resume };
}

function ConversationList({ id, menu }: { id?: string; menu: ReactNode }) {
  const [, navigate] = useLocation();
  const conversations = useStore((s) => s.conversations);
  const loaded = useStore((s) => s.listLoaded);
  const runs = useStore((s) => s.runs);
  const unread = useRunWatch((s) => s.unread);
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<Filter>(() => (localStorage.getItem("ardelva.convFilter") as Filter) || "all");
  useEffect(() => localStorage.setItem("ardelva.convFilter", filter), [filter]);
  const [managing, setManaging] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [renaming, setRenaming] = useState<{ conv: ConversationSummary; title: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const confirm = useConfirm();

  useEffect(() => {
    if (filter === "trash") {
      setManaging(false);
      setSelected(new Set());
    }
  }, [filter]);

  const complete = useStore(s => s.listComplete);
  const failed = useStore(s => s.listFailed);
  const { result, hits, searching, incomplete, resume } = useMessageSearch(q.trim(), filter === "trash");
  const groups = useMemo(() => {
    const k = q.trim().toLowerCase();
    const list = conversations.filter((c) =>
      (filter === "all" || (filter === "note") === inNote(c)) &&
      (!k || hits?.has(c.id) || `${c.title} ${c.preview ?? ""} ${c.subject?.path ?? ""}`.toLowerCase().includes(k)));
    return groupConversations(list);
  }, [conversations, q, filter, hits]);
  const visibleIds = useMemo(() => groups.flatMap((g) => g.items.map((c) => c.id)), [groups]);
  const unsent = useOutbox(s => s.items).filter(e => !e.sending && (!q || e.message.text.includes(q)));
  const running = conversations.filter((c) => runs[c.id]).length;

  const toggleSelect = (convId: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(convId)) next.delete(convId);
      else next.add(convId);
      return next;
    });
  };

  const allSelected = visibleIds.length > 0 && visibleIds.every((cid) => selected.has(cid));
  const toggleAll = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allSelected) visibleIds.forEach((cid) => next.delete(cid));
      else visibleIds.forEach((cid) => next.add(cid));
      return next;
    });
  };

  const saveRename = async () => {
    if (!renaming || !renaming.title.trim() || busy) return;
    setBusy(true);
    try {
      const nextTitle = renaming.title.trim();
      await API.rename(renaming.conv.id, nextTitle);
      useStore.getState().upsertConversation({ ...renaming.conv, title: nextTitle });
      setRenaming(null);
    } catch (e) { toast(errorText(e)); }
    finally { setBusy(false); }
  };

  const removeOne = async (c: ConversationSummary) => {
    if (busy) return;
    setBusy(true);
    try {
      const linked = (await API.tasks().catch(() => [])).find((task) => task.convId === c.id);
      let pause = !!linked?.enabled;
      const body = <>
        {t("对话里的附件和生成的文件也会一起删除，无法恢复。")}
        {linked && <p>{t("定时任务「{title}」会获得一个新的空对话。", { title: linked.title })}</p>}
        {linked?.enabled && <label><input type="checkbox" defaultChecked onChange={(e) => { pause = e.target.checked; }} />
          {t("同时停用任务。取消勾选后，任务仍会按计划执行。")}</label>}
      </>;
      if (!(await confirm.ask(t("永久删除这个对话？"), { body, confirm: t("永久删除"), danger: true }))) return;
      await API.remove(c.id, linked ? { taskId: linked.id, taskRevision: String(linked.revision ?? 0), taskAction: pause ? "pause" : "keep" } : undefined);
      useStore.getState().removeConversation(c.id);
      setSelected((prev) => { const next = new Set(prev); next.delete(c.id); return next; });
      if (id === c.id) navigate("/chats", { replace: true });
    } catch (e) { toast(errorText(e)); }
    finally { setBusy(false); }
  };

  const removeSelected = async () => {
    const ids = [...selected].filter((cid) => conversations.some((c) => c.id === cid));
    if (!ids.length || busy) return;
    if (!(await confirm.ask(t("永久删除选中的 {n} 个对话？", { n: ids.length }), {
      body: t("对话里的附件和生成的文件也会一起删除，无法恢复。"),
      confirm: t("永久删除"),
      danger: true,
    }))) return;
    setBusy(true);
    try {
      const tasks = await API.tasks().catch(() => []);
      const taskByConv = new Map(tasks.map((tk) => [tk.convId, tk]));
      let deleted = 0;
      for (const cid of ids) {
        const linked = taskByConv.get(cid);
        await API.remove(cid, linked ? { taskId: linked.id, taskRevision: String(linked.revision ?? 0), taskAction: linked.enabled ? "pause" : "keep" } : undefined);
        useStore.getState().removeConversation(cid);
        deleted++;
      }
      setSelected(new Set());
      setManaging(false);
      toast(t("已删除 {n} 个对话", { n: deleted }));
      if (id && ids.includes(id)) navigate("/chats", { replace: true });
    } catch (e) { toast(errorText(e)); }
    finally { setBusy(false); }
  };

  const selectedCount = [...selected].filter((cid) => conversations.some((c) => c.id === cid)).length;

  return (
    <aside className="convs-side">
      <div className="convs-head">
        {menu}
        <h2>{t("对话")}{running > 0 && <small className="convs-running"><i className="live-dot" />{t("{n} 个在运行", { n: running })}</small>}</h2>
        {filter !== "trash" && conversations.length > 0 && (
          <button
            className="btn ghost sm"
            onClick={() => {
              setManaging((m) => !m);
              setSelected(new Set());
            }}
          >
            {managing ? t("完成") : t("批量管理")}
          </button>
        )}
        <button className="icon-btn" onClick={() => navigate("/chat")} title={t("新对话")} aria-label={t("新对话")}><SquarePen size={17} /></button>
      </div>
      <label className="notes-search"><Search size={14} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("搜标题、内容或笔记名")} />
        {q && <button className="icon-btn xs" onClick={() => setQ("")} aria-label={t("清除")}><X size={13} /></button>}</label>
      <div className="convs-filter" role="tablist" aria-label={t("筛选对话")}>
        {filters().map((f) => <button key={f.key} role="tab" aria-selected={filter === f.key} className={filter === f.key ? "active" : ""} onClick={() => setFilter(f.key)}>{f.label}</button>)}
      </div>
      {managing && filter !== "trash" && (
        <div className="convs-batch-bar">
          <label className="convs-batch-all">
            <input type="checkbox" checked={allSelected} disabled={!visibleIds.length || busy} onChange={toggleAll} />
            <span>{t("全选")}</span>
          </label>
          <span className="hint">{t("已选 {n} 项", { n: selectedCount })}</span>
          <button className="btn danger sm" disabled={!selectedCount || busy} onClick={() => void removeSelected()}>
            <Trash2 size={13} />{t("永久删除")}
          </button>
        </div>
      )}
      {searching && (filter === "trash" || groups.length === 0) && <div role="status" className="notes-empty">{t("正在加载…")}</div>}
      {result?.more && <div className="notes-empty">
        {result.error && <span role="alert">{t("未能搜索历史消息。")}</span>}
        <button className="btn sm" onClick={resume}>{result.error ? t("重试") : t("继续搜索更早的消息")}</button>
      </div>}
      {filter === "trash" ? <TrashList q={q} hits={hits} searching={incomplete} activeId={id} /> : <div className="convs-list">
        {failed ? <div className="notes-empty" role="alert">
          {loaded ? t("只加载了部分对话。") : t("未能加载对话。")}
          <button className="btn sm" onClick={() => void useStore.getState().loadList()}>{t("重试")}</button>
        </div> : !complete && !q.trim() && <div className="notes-empty" role="status">{t("正在加载…")}</div>}
        {filter === "all" && unsent.map(e => <Link key={e.message.id} className="conv-item" href={`/c/${e.convId}`}>
          <div className="conv-title">{t("待发送")}</div><div className="conv-preview">{e.message.text}</div>
        </Link>)}
        {complete && !failed && !unsent.length && conversations.length === 0 && <div className="empty chats-empty">
          <MessagesSquare aria-hidden="true" size={30} strokeWidth={1.5} />
          <strong>{t("还没有对话")}</strong>
          <Link href="/chat" className="btn primary"><SquarePen size={16} />{t("新对话")}</Link>
        </div>}
        {complete && !failed && !incomplete && conversations.length > 0 && groups.length === 0 && <div className="notes-empty">{t("没有找到")}</div>}
        {groups.map((g) => (
          <section key={g.label}>
            <div className="conv-group">{g.label}</div>
            {g.items.map((c) => {
              const body = (
                <>
                  <div className="conv-title">
                    {runs[c.id] ? <i className="live-dot" title={t("正在运行")} /> : unread[c.id] ? <i className="unread-dot" title={t("有新回复")} /> : null}
                    <span>{c.title || t("新对话")}</span><small>{timeOf(c.updatedAt)}</small>
                  </div>
                  <div className="conv-preview">
                    {inNote(c) && <span className="conv-note" title={t("在「{path}」的助理面板里开始的对话", { path: c.subject!.path })}>{c.subject!.kind === "folder" ? <Folder size={11} /> : c.subject!.kind === "table" ? <Table2 size={11} /> : <FileText size={11} />}{noteTitle(c.subject!.path)}</span>}
                    {hits?.get(c.id) ?? c.preview}
                  </div>
                </>
              );
              if (managing) {
                return (
                  <label key={c.id} className={`conv-item conv-row-select ${selected.has(c.id) ? "active" : ""}`}>
                    <input type="checkbox" checked={selected.has(c.id)} disabled={busy} onChange={() => toggleSelect(c.id)} />
                    <div className="conv-row-body">{body}</div>
                  </label>
                );
              }
              return (
                <div key={c.id} className={`conv-row-wrap ${c.id === id ? "active" : ""}`}>
                  {c.providerSetup && !hits?.get(c.id) ? (
                    <div className="conv-item">
                      <Link className="conv-title" href={`/c/${c.id}`}><span>{c.title || t("新对话")}</span><small>{timeOf(c.updatedAt)}</small></Link>
                      <Link className="conv-preview" href="/settings#providers">{c.preview}</Link>
                    </div>
                  ) : (
                    <Link href={`/c/${c.id}`} className={`conv-item ${c.id === id ? "active" : ""}`}>
                      {body}
                    </Link>
                  )}
                  <span className="conv-row-actions">
                    <RowMenu items={[
                      { label: t("重命名"), icon: Pencil, run: () => setRenaming({ conv: c, title: c.title || "" }) },
                      { label: t("永久删除"), icon: Trash2, danger: true, run: () => void removeOne(c) },
                    ]} />
                  </span>
                </div>
              );
            })}
          </section>
        ))}
      </div>}
      {renaming && (
        <Modal title={t("重命名")} onClose={() => { if (!busy) setRenaming(null); }} actions={<>
          <button className="btn ghost" disabled={busy} onClick={() => setRenaming(null)}>{t("取消")}</button>
          <button className="btn primary" disabled={busy || !renaming.title.trim()} onClick={() => void saveRename()}>{t("保存")}</button>
        </>}>
          <input className="input" autoFocus disabled={busy} value={renaming.title} onChange={(e) => setRenaming({ ...renaming, title: e.target.value })}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void saveRename(); } }} />
        </Modal>
      )}
      {confirm.node}
    </aside>
  );
}

/// 对话的回收站：笔记助理栏里多天没动过的对话自动放到这里（服务器 NOTE_CHAT_RETENTION_DAYS），内容都在，可以恢复或彻底删除
function TrashList({ q, activeId, hits, searching }: { q: string; activeId?: string; hits?: Map<string, string>; searching: boolean }) {
  const [list, setList] = useState<ConversationSummary[] | null>(null);
  const [days, setDays] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const confirm = useConfirm();
  // 列表里的对话变了（恢复、别处有新消息）：重新取
  const count = useStore((s) => s.conversations.length);
  useEffect(() => {
    let live = true;
    API.trashedConversations().then((r) => { if (live) { setList(r.conversations); setDays(r.days); } }, (e) => live && setError(errorText(e)));
    return () => { live = false; };
  }, [count]);
  const k = q.trim().toLowerCase();
  const shown = (list ?? []).filter((c) => !k || hits?.has(c.id) || `${c.title} ${c.preview ?? ""} ${c.subject?.path ?? ""}`.toLowerCase().includes(k));
  const act = async (fn: () => Promise<unknown>, id: string) => {
    try { await fn(); setList((l) => l?.filter((c) => c.id !== id) ?? null); } catch (e) { setError(errorText(e)); }
  };
  const remove = async (c: ConversationSummary) => {
    try {
      const linked = (await API.tasks()).find((task) => task.convId === c.id);
      let pause = !!linked?.enabled;
      const body = <>
        {t("对话里的附件和生成的文件也会一起删除，无法恢复。")}
        {linked && <p>{t("定时任务「{title}」会获得一个新的空对话。", { title: linked.title })}</p>}
        {linked?.enabled && <label><input type="checkbox" defaultChecked onChange={(e) => { pause = e.target.checked; }} />
          {t("同时停用任务。取消勾选后，任务仍会按计划执行。")}</label>}
      </>;
      if (!(await confirm.ask(t("删除这个对话？"), { body, confirm: t("删除"), danger: true }))) return;
      await act(() => API.remove(c.id, linked ? { taskId: linked.id, taskRevision: String(linked.revision ?? 0), taskAction: pause ? "pause" : "keep" } : undefined), c.id);
    } catch (e) { setError(errorText(e)); }
  };
  return (
    <div className="convs-list">
      {days != null && days > 0 && <div className="convs-trash-hint">{t("笔记助理栏里 {n} 天没动过的对话会自动放到这里，内容都还在。点「恢复」回到对话列表，打开后再说话也会自动恢复。", { n: days })}</div>}
      {error && <div className="notes-empty">{error}</div>}
      {list && !searching && shown.length === 0 && <div className="notes-empty">{k ? t("没有找到") : t("回收站是空的")}</div>}
      {shown.map((c) => (
        <div key={c.id} className={`conv-item conv-trashed ${c.id === activeId ? "active" : ""}`}>
          <Link href={`/c/${c.id}`} className="conv-trashed-main">
            <div className="conv-title"><span>{c.title || t("新对话")}</span><small>{timeOf(c.updatedAt)}</small></div>
            <div className="conv-preview">
              {c.subject && <span className="conv-note">{c.subject.kind === "folder" ? <Folder size={11} /> : c.subject.kind === "table" ? <Table2 size={11} /> : <FileText size={11} />}{noteTitle(c.subject.path)}</span>}
              {hits?.get(c.id) ?? c.preview}
            </div>
          </Link>
          <div className="conv-trashed-actions">
            <button className="btn ghost sm" onClick={() => void act(() => API.restore(c.id), c.id)}><RotateCcw size={13} />{t("恢复")}</button>
            <button className="btn ghost sm danger-text" onClick={() => void remove(c)}><Trash2 size={13} />{t("彻底删除")}</button>
          </div>
        </div>
      ))}
      {confirm.node}
    </div>
  );
}

const FILES_PANE_KEY = "ardelva.conv.filesPane";

function readFilesPref(): "auto" | "open" | "closed" {
  try {
    const v = localStorage.getItem(FILES_PANE_KEY);
    if (v === "0") return "closed";
    if (v === "1") return "open";
  } catch { /* ignore storage errors */ }
  return "auto";
}

function useWideDesktop() {
  const [wide, setWide] = useState(() => typeof matchMedia !== "undefined" ? matchMedia("(min-width: 1081px)").matches : true);
  useEffect(() => {
    if (typeof matchMedia === "undefined") return;
    const mq = matchMedia("(min-width: 1081px)");
    const onChange = () => setWide(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return wide;
}

function ConversationPane({ id, menu }: { id?: string; menu: ReactNode }) {
  const [, navigate] = useLocation();
  const messages = useStore((s) => (id ? s.messages[id] : undefined));
  const run = useStore((s) => (id ? s.runs[id] ?? null : null));
  const conv = useStore((s) => s.conversations.find((c) => c.id === id));
  const [loadError, setLoadError] = useState<unknown>();
  const starter = useRef<((text: string) => void) | null>(null);
  const [attempt, setAttempt] = useState(0);
  const unsent = useOutbox(s => s.items.some(e => e.convId === id && e.fresh));
  const [lightbox, setLightbox] = useState<string | null>(null);
  const { note, setNote, err } = useToday();
  const noteRef = useRef<NoteMeta | null>(null);
  noteRef.current = note;
  const convRef = useRef(conv);
  convRef.current = conv;

  // 流式输出时 messages 每帧都是新数组；文件列表未变化时保持原引用，避免 60fps 重绘右侧文件栏
  const rawFiles = chatFiles(messages ?? EMPTY);
  const filesKey = rawFiles.map((f) => `${f.id}:${f.filename}:${f.remoteKey}`).join("\n");
  const filesRef = useRef({ key: filesKey, list: rawFiles });
  if (filesRef.current.key !== filesKey) filesRef.current = { key: filesKey, list: rawFiles };
  const files = filesRef.current.list;
  const convsRef = useRef<HTMLDivElement>(null);
  const wide = useWideDesktop();
  const [autoWide, setAutoWide] = useState(true);
  useEffect(() => {
    const el = convsRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const sync = () => {
      const w = el.clientWidth;
      if (w > 0) setAutoWide(w >= 1020);
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const [filesPref, setFilesPref] = useState<"auto" | "open" | "closed">(readFilesPref);
  const [narrowOpen, setNarrowOpen] = useState(false);
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null);

  // 对话里新产生文件时自动选中最新那份
  const lastFileId = files[files.length - 1]?.id ?? null;
  const prevLastFileId = useRef<string | null>(lastFileId);
  useEffect(() => {
    if (lastFileId && lastFileId !== prevLastFileId.current) {
      setSelectedFileId(lastFileId);
    }
    prevLastFileId.current = lastFileId;
  }, [lastFileId]);

  const filesOpen = wide
    ? (filesPref === "open" || (filesPref === "auto" && autoWide && files.length > 0))
    : narrowOpen;

  const setPaneOpen = useCallback((next: boolean) => {
    if (wide) {
      const pref = next ? "open" : "closed";
      setFilesPref(pref);
      try { localStorage.setItem(FILES_PANE_KEY, next ? "1" : "0"); } catch { /* ignore */ }
    } else {
      setNarrowOpen(next);
    }
  }, [wide]);

  const closeFilesPane = useCallback(() => setPaneOpen(false), [setPaneOpen]);
  useEffect(() => {
    if (wide || !filesOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") closeFilesPane(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [wide, filesOpen, closeFilesPane]);
  const handleStop = useCallback(() => { if (id) void API.cancel(id); }, [id]);

  const openFileInPane = useCallback((file: ChatFile) => {
    setSelectedFileId(file.id);
    setPaneOpen(true);
  }, [setPaneOpen]);

  useEffect(() => {
    sync.openConversation = id;
    if (id) useRunWatch.getState().markRead(id);
    if (!id || useStore.getState().messages[id]) return;
    let live = true;
    loadConfirmed(id).catch(e => { if (live) setLoadError(e); });
    return () => { live = false; };
  }, [id, attempt]);
  // 正在看的对话跑完了不算未读
  useEffect(() => { if (id && !run) useRunWatch.getState().markRead(id); }, [id, run]);

  const send = useCallback(async (text: string, attachments: Attachment[], effort: ChatMessage["effort"], executionMode?: ChatMessage["executionMode"]) => {
    const onCreated = (c: string) => navigate(`/c/${c}`, { replace: true });
    const c = convRef.current;
    // 在笔记助理面板里开始的对话：照常发送
    if (id && c && inNote(c)) {
      await sendChat({ id, text, attachments, effort, executionMode, onCreated });
      return;
    }
    // 随心聊：消息先显示；记进手帐、拿今天的手帐在后台做，做完再发给助理
    const refOf = (n: NoteMeta) => ({ id: n.id, path: n.path });
    const contextOf = (n: NoteMeta | null) => n ? { note: refOf(n), output: "answer" as const, source: "home" as const } : null;
    const cur = noteRef.current;
    await sendChat({
      id, text, attachments, effort, executionMode, onCreated,
      context: contextOf(cur),
      subject: cur ? { kind: "note", ...refOf(cur), via: "home" } : null,
      prepare: async () => {
        let n = noteRef.current;
        if (worthJotting(text)) {
          try {
            n = (await NotesAPI.jot(text)).note;
            setNote(n);
          } catch { /* 没记上也照样问 */ }
        }
        if (!n) n = await NotesAPI.today().catch(() => null);
        return n ? { context: contextOf(n), subject: { kind: "note", ...refOf(n), via: "home" } } : undefined;
      },
    });
  }, [id, navigate, setNote]);

  // 手机上和 iOS 一样：对话页左上角是主菜单（全部对话在主菜单的「助理」里）
  const back = menu;
  if (loadError && !messages && !unsent) {
    const missing = loadError instanceof APIError && loadError.status === 404;
    return (
      <div className="convs">
        <div className="convs-main">
          <TopBar menu={back} title="" />
          <div className="welcome"><div><h2>{missing ? t("对话不存在") : t("对话加载失败")}</h2>
            <p>{missing ? t("它可能已经在其他设备上删除了。") : errorText(loadError)}</p>
            {/* 已经删掉的对话重试也没用：给一条出路；加载失败才是重试 */}
            {missing ? <Link className="btn" href="/chats">{t("全部对话")}</Link>
              : <button className="btn" onClick={() => { setLoadError(undefined); setAttempt(x => x + 1); }}>{t("重试")}</button>}</div></div>
        </div>
      </div>
    );
  }

  const empty = (
    <div className="welcome home-welcome"><div className="start-panel">
      <img src={stillLake} alt="" width={540} height={158} />
      <h2>{t("有什么可以帮你？")}</h2>
      {err ? <p role="alert" className="error-text">{t("打不开今日手帐：{error}", { error: err })}</p>
        : <p>{tx("对话会记入{journal}的「随心聊」。", {
            journal: note ? <Link href={`/notes/${note.id}`}>{t("今日手帐")}</Link> : t("今日手帐"),
          })}</p>}
      <div className="starters">
        {[
          { icon: ScanText, title: t("提炼要点"), prompt: t("请总结以下材料，列出关键结论和需要确认的问题。") },
          { icon: ListChecks, title: t("安排今天"), prompt: t("帮我整理今天的任务，按优先级列出时间安排。") },
          { icon: PenLine, title: t("润色文字"), prompt: t("请保留原意，把下面这段话改得更简洁自然。") },
        ].map(({ icon: Icon, title, prompt }) =>
          // 提示词会继续编辑当前草稿。保持输入焦点，避免按下到松开之间按钮移位。
          <button key={title} title={prompt} onMouseDown={e => e.preventDefault()} onClick={() => starter.current?.(prompt)}>
            <span className="starter-icon"><Icon size={18} strokeWidth={1.75} /></span>{title}
          </button>)}
      </div>
    </div></div>
  );

  return (
    <div ref={convsRef} className={`convs ${filesOpen ? "with-files" : ""}`}>
      <div className="convs-main">
        <TopBar menu={back} title={id ? conv?.title ?? "" : ""} bordered={!!id}>
          {conv?.subject?.kind === "folder" && <FolderScopeLink subject={conv.subject} />}
          {conv?.subject?.kind === "table" && <a className="btn ghost sm subject-link" href={`/tables/${conv.subject.id}`} onClick={(e) => { e.preventDefault(); navigate(`/tables/${conv.subject!.id}`); }} title={t("在表格「{name}」的助理面板里开始的对话", { name: conv.subject.path })}><Table2 size={14} />{conv.subject.path}</a>}
          {conv?.subject && conv.subject.kind === "note" && inNote(conv) && <a className="btn ghost sm subject-link" href={`/notes/${conv.subject.id}`} onClick={(e) => { e.preventDefault(); navigate(`/notes/${subjectNoteId(conv.subject!)}`); }} title={t("在「{path}」的助理面板里开始的对话", { path: conv.subject.path })}><FileText size={14} />{noteTitle(conv.subject.path)}</a>}
          {(!conv || !inNote(conv)) && note && <button className="btn ghost sm" onClick={() => navigate(`/notes/${note.id}`)} title={t("打开今天的手帐")}><NotebookTabs size={14} /><span className="hide-mobile">{t("手帐")}</span></button>}
          {id && <button className="btn ghost sm mobile-only" onClick={() => navigate("/chat")} title={t("新对话")}><SquarePen size={14} /><span className="hide-mobile">{t("新对话")}</span></button>}
          {id && (
            <button
              className={`btn ghost sm conv-files-toggle ${filesOpen ? "on" : ""}`}
              onClick={() => setPaneOpen(!filesOpen)}
              title={t("本对话文件")}
              aria-label={t("本对话文件")}
              aria-pressed={filesOpen}
            >
              <Files size={14} />
              <span className="hide-mobile">{t("文件")}</span>
              {files.length > 0 && <span className="conv-files-count">{files.length}</span>}
            </button>
          )}
          {id && conv && <ConversationMenu id={id} title={conv.title} />}
        </TopBar>
        <BrandLinkHost personalScope={!!conv?.subject && (conv.subject.kind!=="note" || inNote(conv))}><MessageList onSend={send} onOpenFile={openFileInPane} id={id} messages={messages ?? EMPTY} run={run} loading={!!id && !messages && !unsent} onImage={setLightbox} empty={id ? undefined : empty} /></BrandLinkHost>
        <Composer daily key={id ?? "new"} draftId={id ?? "new"} starter={starter} running={!!run} onSend={send} onStop={handleStop} placeholder={t("问点什么，或者记一笔…")} />
        {lightbox && <Lightbox url={lightbox} onClose={() => setLightbox(null)} />}
      </div>
      {id && filesOpen && !wide && <div className="conv-files-scrim" aria-hidden="true" onClick={closeFilesPane} />}
      {id && filesOpen && (
        <ConversationFilesPane
          files={files}
          selectedId={selectedFileId}
          onSelect={setSelectedFileId}
          onClose={closeFilesPane}
        />
      )}
    </div>
  );
}

/// 别的对话跑完时的提示（放在 Shell 里，哪个页面都能看到），点一下打开那个对话
export function RunNotices() {
  const notices = useRunWatch((s) => s.notices);
  const [, navigate] = useLocation();
  if (!notices.length) return null;
  return (
    <div className="run-notices" role="status" aria-live="polite">
      {notices.map((n) => (
        <div key={n.convId} className={`run-notice ${n.error ? "error" : ""}`}>
          <button className="run-notice-body" onClick={() => { useRunWatch.getState().dismiss(n.convId); navigate(`/c/${n.convId}`); }}>
            <b>{n.title}</b><span><i>{n.error ? t("任务出错了") : t("任务已完成")}</i> · {t("点击查看")}</span>
          </button>
          <button className="icon-btn xs" onClick={() => useRunWatch.getState().dismiss(n.convId)} aria-label={t("关闭")}><X size={13} /></button>
        </div>
      ))}
    </div>
  );
}

function FolderScopeLink({ subject }: { subject: { id: string; path: string } }) {
  const folder = useNotes((s) => s.notes[subject.id]);
  return <button className="btn ghost sm subject-link" disabled={!folder || folder.deleted} onClick={() => folder && void treeActions.organizeFolder(folder.path)}>
    <Folder size={14} />{t("工作范围：{path}（含子文件夹）", { path: folder?.path ?? subject.path })}
  </button>;
}
