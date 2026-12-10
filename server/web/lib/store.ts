// 全局状态：对话列表、各对话的消息、运行状态。WebSocket 事件和 REST 结果都汇到这里
import { joinDelta } from "./joinDelta";
import { create } from "zustand";
import { API, type ChatMessage, type ConversationSummary, type Conversation, type RunRecord } from "./api";

interface State {
  conversations: ConversationSummary[];
  listLoaded: boolean;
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
  loadConversation(id: string): Promise<void>;
  upsertConversation(c: Conversation, extra?: Partial<ConversationSummary>): void;
  removeConversation(id: string): void;
  upsertMessage(convId: string, m: ChatMessage): void;
  removeMessage(convId: string, messageId: string): void;
  appendDelta(convId: string, messageId: string, text?: string, reasoning?: string, at?: number): void;
  setRun(convId: string, run: RunRecord | null): void;
  setRuns(runs: RunRecord[]): void;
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

const sortList = (l: ConversationSummary[]) => [...l].sort((a, b) => b.updatedAt - a.updatedAt);

export const useStore = create<State>((set, get) => ({
  conversations: [],
  listLoaded: false,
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

  async loadList() {
    const list = await API.conversations();
    const runs: Record<string, RunRecord | null> = { ...get().runs };
    for (const c of list) runs[c.id] = c.run;
    set({ conversations: sortList(list.map((c) => ({ ...c, preview: plainPreview(c.preview) }))), runs, listLoaded: true });
  },

  async loadConversation(id) {
    const r = await API.conversation(id);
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
      return { messages: { ...s.messages, [id]: messages }, runs: { ...s.runs, [id]: r.run } };
    });
    get().upsertConversation(r.conversation);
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

  appendDelta(convId, messageId, text, reasoning, at) {
    set((s) => {
      const list = s.messages[convId];
      if (!list) return {};
      const i = list.findIndex((m) => m.id === messageId);
      if (i < 0) return {};
      const m = list[i];
      const next = { ...m, text: joinDelta(m.text, text, at), reasoning: reasoning ? joinDelta(m.reasoning ?? "", reasoning, at) : m.reasoning };
      if (next.text === m.text && next.reasoning === m.reasoning) return {};
      return { messages: { ...s.messages, [convId]: list.map((x, j) => (j === i ? next : x)) } };
    });
  },

  setRun(convId, run) {
    set((s) => ({
      runs: { ...s.runs, [convId]: run },
      conversations: s.conversations.map((c) => (c.id === convId ? { ...c, run } : c)),
    }));
  },

  setRuns(list) {
    set((s) => {
      const runs: Record<string, RunRecord | null> = {};
      for (const k of Object.keys(s.runs)) runs[k] = null;
      for (const r of list) runs[r.convId] = r;
      return { runs, conversations: s.conversations.map((c) => ({ ...c, run: runs[c.id] ?? null })) };
    });
  },

  markHandled(callId) {
    set((s) => ({ handled: { ...s.handled, [callId]: true } }));
  },
}));
