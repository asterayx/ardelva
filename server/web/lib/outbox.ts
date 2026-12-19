import { create } from "zustand";
import { API, type ChatMessage } from "./api";
import { draftSlot } from "./drafts";
import { useStore } from "./store";
import { sendAcked, sendFailed, sendStarted } from "./timing";

type Entry = { localEvidence?: string; convId: string; message: ChatMessage; fresh: boolean; error?: string; sending?: boolean; waiting?: boolean };
export const useOutbox = create<{ items: Entry[] }>(() => ({ items: [] }));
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
    const initialRun = useStore.getState().runs[convId];
    const r = await API.send(convId, message, entry.localEvidence, (tail, run) => {
      const state = useStore.getState();
      const seen = new Map(state.messages[convId]?.map(m => [m.id, m]));
      for (const m of tail) {
        const old = seen.get(m.id);
        if (!old || (m.noteEditFor && !old.noteEditFor) || (m.text.length > old.text.length && m.text.startsWith(old.text))) state.upsertMessage(convId, m);
      }
      if (state.runs[convId] === initialRun) state.setRun(convId, run);
    }, entry.sending === false, waitForTurn);
    if (!account.currentAccount()) return false;
    sendAcked(convId, !!r.queued);
    update(message.id);
    // A direct acceptance despite a locally active run is evidence that our
    // cached state may be stale. Also recover a missed start event.
    if (!useStore.getState().messages[convId] || !useStore.getState().runs[convId] ||
        (initialRun && !r.queued) || entry.error !== undefined || waits > 0) {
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

// Check only the current visible run. A one-row snapshot is cheap; fetch the
// complete recent page only when the server says the run ended or changed.
// Never clear a run just because a timer expired or the network failed.
export async function reconcileRun(convId: string) {
  const current = useStore.getState().runs[convId];
  if (!current) return;
  const account = slot();
  const snapshot = await API.conversationPage(convId, 1);
  if (!account.currentAccount() || useStore.getState().runs[convId] !== current) return;
  if (!snapshot.run || snapshot.run.logId !== current.logId) await loadConfirmed(convId);
}

// 仅核对本次请求实际返回的记录，不能把本机乐观显示的消息当成回执。
export async function loadConfirmed(convId: string) {
  const account = slot();
  const messages = await useStore.getState().loadConversation(convId);
  if (account.currentAccount()) acknowledge(convId, messages);
}
