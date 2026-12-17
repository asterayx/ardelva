// 全局状态：对话列表、各对话的消息、运行状态。WebSocket 事件和 REST 结果都汇到这里
import { applyDeltas, type Delta } from "./joinDelta";
import { create } from "zustand";
import { API, type ChatMessage, type ConversationSummary, type Conversation, type RunRecord } from "./api";

interface State {
  conversations: ConversationSummary[];
  listLoaded: boolean;
  /// 对话列表全部读完了（listLoaded 是第一页到了就算）。要在整个列表里找某个对话时看这个
  listComplete: boolean;
  /// convId → 消息（打开过的对话才有）
  messages: Record<string, ChatMessage[]>;
  runs: Record<string, RunRecord | null>;
  connection: "connecting" | "online" | "offline";
  /// 记忆 / 定时任务有变化时递增，相关页面据此刷新
  memoryVersion: number;
  tasksVersion: number;
  calendarVersion: number;
  mailVersion: number;
  /// 会议转写进度变了（meeting_changed）
  meetingsVersion: number;
  configVersion: number;
  /// 已经在这台设备上处理过的 callId（避免重复提交）
  handled: Record<string, true>;

  loadList(): Promise<void>;
  loadConversation(id: string): Promise<ChatMessage[]>;
  /// 更早还有没读下来的消息（按对话）
  more: Record<string, boolean>;
  /// 再往前读一页，返回读完后的整个列表
  loadEarlier(id: string): Promise<ChatMessage[]>;
  upsertConversation(c: Conversation, extra?: Partial<ConversationSummary>): void;
  removeConversation(id: string): void;
  upsertMessage(convId: string, m: ChatMessage): void;
  removeMessage(convId: string, messageId: string): void;
  appendDeltas(batch: Delta[]): void;
  setRun(convId: string, run: RunRecord | null): void;
  /// since：这份任务快照是什么时候的（runClock()）。在那之后单独更新过的对话不动，旧快照不盖住新事件
  setRuns(runs: RunRecord[], since?: number): void;
  markHandled(callId: string): void;
}

/// 列表预览：去掉 Markdown 标记，只留文字
export const plainPreview = (t: string) => t
  .replace(/```[\s\S]*?(```|$)/g, " ")
  .replace(/\$\$[\s\S]*?\$\$/g, " ")
  .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
  .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
  .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
  .replace(/(\*\*|__|~~|`)/g, "")
  .replace(/\|/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, 80);

/// 一次从服务器读多少条消息（往前翻时再读下一页）
const PAGE = 200;

const LIST_PAGE = 100;
let listTurn = 0;
// 每个对话的任务状态最后一次单独更新（WebSocket 事件）是第几次。列表分页、重连快照是先取后用的，
// 用的时候如果这个对话在取之后又更新过，就不用它盖
let runTick = 0;
const runTouched = new Map<string, number>();
export const runClock = () => runTick;
const touchedSince = (id: string, since: number) => (runTouched.get(id) ?? 0) > since;

const sortList = (l: ConversationSummary[]) => [...l].sort((a, b) => b.updatedAt - a.updatedAt);

export const useStore = create<State>((set, get) => ({
  conversations: [],
  listLoaded: false,
  listComplete: false,
  messages: {},
  runs: {},
  connection: "connecting",
  memoryVersion: 0,
  tasksVersion: 0,
  calendarVersion: 0,
  mailVersion: 0,
  meetingsVersion: 0,
  configVersion: 0,
  handled: {},

  // 分页读：第一页（最近的 100 个）到了就显示，其余的在后面一页页接上，对话很多时不用等全部读完
  async loadList() {
    const turn = ++listTurn, started = Date.now();
    const seen = new Set<string>();
    let cursor: string | null = null;
    for (;;) {
      const asked = runTick;
      const page = await API.conversationsPage(LIST_PAGE, cursor);
      if (turn !== listTurn) return;   // 又重新读了一次（重连、换账号）：这一轮作废
      for (const c of page.conversations) seen.add(c.id);
      set((s) => {
        const runs = { ...s.runs };
        // 这一页是请求发出时的状态：之后才到的任务事件比它新
        for (const c of page.conversations) if (!touchedSince(c.id, asked)) runs[c.id] = c.run;
        const fresh = page.conversations.map((c) => ({ ...c, run: touchedSince(c.id, asked) ? s.runs[c.id] ?? null : c.run, preview: plainPreview(c.preview) }));
        const ids = new Set(fresh.map((c) => c.id));
        // 第一页到之前本地的列表整个换掉会让后面的对话闪一下消失：先留着，等全部读完再去掉服务器上已经没有的
        return { conversations: sortList([...fresh, ...s.conversations.filter((c) => !ids.has(c.id))]), runs, listLoaded: true };
      });
      if (!page.next) break;
      cursor = page.next;
    }
    // 读的过程中新建的对话（比这一轮开始还新）留着
    set((s) => ({ listComplete: true, conversations: s.conversations.filter((c) => seen.has(c.id) || c.updatedAt >= started || s.runs[c.id]) }));
  },

  more: {},

  async loadEarlier(id) {
    const first = get().messages[id]?.[0];
    if (!first || !get().more[id]) return get().messages[id] ?? [];
    const r = await API.conversationPage(id, PAGE, first.id);
    set((s) => {
      const list = s.messages[id];
      // 等的时候列表被换掉了（重新加载、切账号）：这一页接不上，丢掉
      if (!list || list[0]?.id !== first.id) return s;
      const have = new Set(list.map((m) => m.id));
      return { messages: { ...s.messages, [id]: [...r.messages.filter((m) => !have.has(m.id)), ...list] }, more: { ...s.more, [id]: !!r.more } };
    });
    return get().messages[id] ?? [];
  },

  async loadConversation(id) {
    const r = await API.conversationPage(id, PAGE);
    set((s) => {
      // 拉取期间流式输出又多出来的文字：服务器存的还是开头那段，保留本地更长的
      const local = new Map((s.messages[id] ?? []).map((m) => [m.id, m]));
      const messages = r.messages.map((m) => {
        const l = local.get(m.id);
        if (!l) return m;
        const text = l.text.length > m.text.length && l.text.startsWith(m.text) ? l.text : m.text;
        const lr = l.reasoning ?? "", mr = m.reasoning ?? "";
        const reasoning = lr.length > mr.length && lr.startsWith(mr) ? lr : m.reasoning;
        return text === m.text && reasoning === m.reasoning ? m : { ...m, text, reasoning };
      });
      // 之前往前翻读下来的更早的消息：这一页的第一条还在本地列表里就留着，接在前面
      const old = s.messages[id] ?? [];
      const at = messages.length ? old.findIndex((m) => m.id === messages[0].id) : -1;
      const kept = at > 0 ? old.slice(0, at) : [];
      return { messages: { ...s.messages, [id]: [...kept, ...messages] }, runs: { ...s.runs, [id]: r.run },
        more: { ...s.more, [id]: at > 0 ? !!s.more[id] : !!r.more } };
    });
    get().upsertConversation(r.conversation);
    return [...r.messages, ...(r.run?.queued ?? [])];
  },

  upsertConversation(c, extra) {
    set((s) => {
      const old = s.conversations.find((x) => x.id === c.id);
      const next: ConversationSummary = { preview: "", run: null, ...old, ...c, ...extra };
      return { conversations: sortList([next, ...s.conversations.filter((x) => x.id !== c.id)]) };
    });
  },

  removeConversation(id) {
    set((s) => {
      const messages = { ...s.messages };
      delete messages[id];
      return { conversations: s.conversations.filter((c) => c.id !== id), messages };
    });
  },

  upsertMessage(convId, m) {
    set((s) => {
      const list = s.messages[convId];
      const conversations = s.conversations.map((c) =>
        c.id === convId ? { ...c, preview: m.role !== "tool" && !m.isNote && m.text ? plainPreview(m.text) : c.preview, updatedAt: Math.max(c.updatedAt, m.createdAt) } : c);
      if (!list) return { conversations: sortList(conversations) };
      const i = list.findIndex((x) => x.id === m.id);
      const next = i >= 0 ? list.map((x, j) => (j === i ? m : x)) : [...list, m];
      return { messages: { ...s.messages, [convId]: next }, conversations: sortList(conversations) };
    });
  },

  removeMessage(convId, messageId) {
    set((s) => {
      const list = s.messages[convId];
      if (!list) return {};
      return { messages: { ...s.messages, [convId]: list.filter((m) => m.id !== messageId) } };
    });
  },

  appendDeltas(batch) {
    set(s => {
      const messages = applyDeltas(s.messages, batch);
      return messages === s.messages ? s : { messages };
    });
  },

  setRun(convId, run) {
    runTouched.set(convId, ++runTick);
    set((s) => ({
      runs: { ...s.runs, [convId]: run },
      conversations: s.conversations.map((c) => (c.id === convId ? { ...c, run } : c)),
    }));
  },

  setRuns(list, since = runTick) {
    set((s) => {
      const runs: Record<string, RunRecord | null> = {};
      for (const k of Object.keys(s.runs)) runs[k] = touchedSince(k, since) ? s.runs[k] : null;
      for (const r of list) if (!touchedSince(r.convId, since)) runs[r.convId] = r;
      return { runs, conversations: s.conversations.map((c) => ({ ...c, run: runs[c.id] ?? null })) };
    });
  },

  markHandled(callId) {
    set((s) => ({ handled: { ...s.handled, [callId]: true } }));
  },
}));
