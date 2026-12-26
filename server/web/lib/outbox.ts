import { create } from "zustand";
import { API, type ChatMessage } from "./api";
import { draftSlot } from "./drafts";
import { runClock, touchedSince, useStore } from "./store";
import { sendAcked, sendFailed, sendStarted } from "./timing";

type Entry = { localEvidence?: string; convId: string; message: ChatMessage; fresh: boolean; error?: string; sending?: boolean; waiting?: boolean };
export const useOutbox = create<{ items: Entry[] }>(() => ({ items: [] }));
/// 消息已乐观插入本地列表、但 prepare() 或发送尚未结束的会话计数（未持久化，仅用于避免在途发送误显示「重试」）
export const usePreparing = create<{ ids: Record<string, number> }>(() => ({ ids: {} }));
export function beginPreparing(convId: string): () => void {
  usePreparing.setState(s => ({ ids: { ...s.ids, [convId]: (s.ids[convId] ?? 0) + 1 } }));
  let done = false;
  return () => {
    if (done) return;
    done = true;
    usePreparing.setState(s => {
      const n = (s.ids[convId] ?? 1) - 1;
      const next = { ...s.ids };
      if (n <= 0) delete next[convId];
      else next[convId] = n;
      return { ids: next };
    });
  };
}
const slot = () => draftSlot<Entry[]>("chat", "outbox");

export function restoreOutbox() {
  const items = [...new Map((slot().read() ?? []).map(e => [e.message.id, e])).values()];
  useOutbox.setState({ items: items.map(e => ({ ...e, sending: false, waiting: false })) });
}

function update(id: string, entry?: Entry) {
  const items = [...useOutbox.getState().items];
  const index = items.findIndex(e => e.message.id === id);
  if (index >= 0) items.splice(index, 1, ...(entry ? [entry] : []));
  else if (entry) items.push(entry);
  slot().write(items.length ? items : undefined);
  useOutbox.setState({ items });
}

export function discardMessage(id: string) {
  const entry = useOutbox.getState().items.find(e => e.message.id === id);
  if (!entry || (entry.sending && !entry.waiting)) return;
  update(id);
  const state = useStore.getState();
  const run = state.runs[entry.convId];
  if (run?.queued?.some(m => m.id === id)) {
    state.setRun(entry.convId, { ...run, queued: run.queued.filter(m => m.id !== id) });
  }
  state.removeMessage(entry.convId, id);
}

if (typeof window !== "undefined") window.addEventListener("beforeunload", e => {
  if (!useOutbox.getState().items.length) return;
  e.preventDefault();
  e.returnValue = "";
});

export function failedMessage(entry: Entry, error: unknown) {
  const { convId, message } = entry;
  const s = useStore.getState();
  const run = s.runs[convId];
  if (run?.queued?.some(m => m.id === message.id)) {
    s.setRun(convId, { ...run, queued: run.queued.filter(m => m.id !== message.id) });
  }
  update(message.id, { ...entry, sending: false, error: error instanceof Error ? error.message : String(error) });
}

// 同一页面重试保留原选区的回调。刷新后不能再向旧编辑器写入。
const callbacks = new WeakMap<ChatMessage, (convId: string, messageId: string) => void>();

/// 网络超时也可能是回执丢失。沿用同一个消息 ID，让服务器去重，不重复写手帐。
const turns = new Map<string, Promise<unknown>>();

export async function deliver(entry: Entry, onAccepted?: (convId: string, messageId: string) => void) {
  const { convId, message } = entry;
  const existing = useOutbox.getState().items.find(e => e.message.id === message.id);
  // 连点、旧按钮、已由推送确认的重发请求都不能再次入队。
  if (existing?.sending || (entry.sending === false && existing !== entry)) return;
  const previous = turns.get(convId);
  const account = slot();
  update(message.id, { ...entry, sending: true, waiting: !!previous });
  const run = async () => {
    if (!account.currentAccount()) return false;
    return sendEntry(entry, onAccepted);
  };
  const turn = (previous ?? Promise.resolve()).then(run, run);
  turns.set(convId, turn);
  try { return await turn; }
  finally { if (turns.get(convId) === turn) turns.delete(convId); }
}

async function sendEntry(entry: Entry, onAccepted?: (convId: string, messageId: string) => void) {
  const account = slot();
  if (onAccepted) callbacks.set(entry.message, onAccepted);
  const { convId, message } = entry;
  const queued = useOutbox.getState().items.find(e => e.message.id === message.id);
  if (!queued) return;
  if (queued.waiting) update(message.id, { ...entry, sending: true, waiting: false });
  let waits = 0;
  const waitForTurn = async () => {
    if (!account.currentAccount()) throw Error("登录身份已更新");
    update(message.id, { ...entry, sending: true, waiting: true });
    // 收到运行结束推送就检查历史。切后台漏掉推送时，定时查询兜底。
    await new Promise<void>(resolve => {
      const finish = () => { clearTimeout(timer); unsubscribe(); cancel(); resolve(); };
      const timer = setTimeout(finish, Math.min(5000 * 2 ** waits++, 30000));
      const cancel = useOutbox.subscribe(s => {
        if (!s.items.some(e => e.message.id === message.id)) finish();
      });
      const unsubscribe = useStore.subscribe((state, before) => {
        if (before.runs[convId] && !state.runs[convId]) finish();
      });
    });
    if (!account.currentAccount() || !useOutbox.getState().items.some(e => e.message.id === message.id)) {
      throw new DOMException("已取消", "AbortError");
    }
    update(message.id, { ...entry, sending: true, waiting: false });
  };
  sendStarted(convId);
  try {
    // 运行状态可能从空变为运行中再回到空，不能只比前后值。
    const since = runClock();
    const r = await API.send(convId, message, entry.localEvidence, (tail, run) => {
      const state = useStore.getState();
      const seen = new Map(state.messages[convId]?.map(m => [m.id, m]));
      for (const m of tail) {
        const old = seen.get(m.id);
        if (!old || (m.noteEditFor && !old.noteEditFor) || (m.text.length > old.text.length && m.text.startsWith(old.text))) state.upsertMessage(convId, m);
      }
      if (!touchedSince(convId, since)) state.setRun(convId, run);
    }, entry.sending === false, waitForTurn);
    if (!account.currentAccount()) return false;
    // 在移出 outbox 前先落入服务端随回执返回的 run，消除 HTTP 成功到 WS 推送之间的空窗期
    if (r.run && !touchedSince(convId, since)) useStore.getState().setRun(convId, r.run);
    sendAcked(convId, !!r.queued);
    update(message.id);
    if (!useStore.getState().messages[convId] || entry.error !== undefined || waits > 0 || (r.duplicate && !r.run)) {
      void loadConfirmed(convId).catch(() => undefined);
    }
  } catch (error) {
    if (!account.currentAccount()) return false;
    sendFailed(convId);
    if (useOutbox.getState().items.some(e => e.message.id === message.id)) failedMessage(entry, error);
    return false;
  }
  accept(convId, message);
  return true;
}

function accept(convId: string, message: ChatMessage) {
  const accepted = callbacks.get(message);
  callbacks.delete(message);
  accepted?.(convId, message.id);
}

/// 刷新后服务器已确认的消息无需手动重发。
export function acknowledge(convId: string, messages: ChatMessage[]) {
  for (const e of useOutbox.getState().items) {
    if (!e.sending && e.convId === convId && messages.some(m => m.id === e.message.id)) {
      update(e.message.id);
      accept(convId, e.message);
    }
  }
}

/// 对话显示运行中时隔多久向服务器核对一次（毫秒）；测试里会改短
export const RUN_CHECK = { every: 5000 };

// 连接没断但漏收了结束事件时，停止按钮会一直留着，下一条消息也一直排队。
// 先只取一条消息看服务器的任务状态；服务器确认已经没有任务才重读这个对话。
// 网络出错、超时都不算结束；这期间任务状态又更新过（新事件、重连快照）就以那边为准。
export async function checkRun(convId: string) {
  if (!useStore.getState().runs[convId]) return;
  // 发送回执还在路上：服务器可能还没开始这一轮，这时的「没有任务」不能当成已经结束
  if (useOutbox.getState().items.some(e => e.convId === convId && e.sending && !e.waiting)) return;
  const account = slot(), since = runClock();
  const r = await API.conversationPage(convId, 1);
  if (r.run || !account.currentAccount() || touchedSince(convId, since)) return;
  await loadConfirmed(convId);
}

// 仅核对本次请求实际返回的记录，不能把本机乐观显示的消息当成回执。
export async function loadConfirmed(convId: string) {
  const account = slot();
  const messages = await useStore.getState().loadConversation(convId);
  if (account.currentAccount()) acknowledge(convId, messages);
}
