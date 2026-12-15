import { create } from "zustand";
import { API, type ChatMessage } from "./api";
import { draftSlot } from "./drafts";
import { useStore } from "./store";
import { sendAcked, sendFailed, sendStarted } from "./timing";

type Entry = { localEvidence?: string; convId: string; message: ChatMessage; fresh: boolean; error?: string; sending?: boolean };
export const useOutbox = create<{ items: Entry[] }>(() => ({ items: [] }));
const slot = () => draftSlot<Entry[]>("chat", "outbox");

export function restoreOutbox() {
  const items = slot().read() ?? [];
  useOutbox.setState({ items: items.map(e => ({ ...e, sending: false })) });
}

function update(id: string, entry?: Entry) {
  const items = useOutbox.getState().items.filter(e => e.message.id !== id);
  if (entry) items.push(entry);
  slot().write(items.length ? items : undefined);
  useOutbox.setState({ items });
}

export function discardMessage(id: string) {
  if (useOutbox.getState().items.some(e => e.message.id === id && !e.sending)) update(id);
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
export async function deliver(entry: Entry, onAccepted?: (convId: string, messageId: string) => void) {
  const account = slot();
  if (onAccepted) callbacks.set(entry.message, onAccepted);
  const { convId, message } = entry;
  if (useOutbox.getState().items.some(e => e.message.id === message.id && e.sending)) return;
  update(message.id, { ...entry, sending: true });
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
    }, entry.sending === false);
    if (!account.currentAccount()) return false;
    sendAcked(convId, !!r.queued);
    update(message.id);
    if (!useStore.getState().messages[convId] || entry.error !== undefined) {
      void useStore.getState().loadConversation(convId).catch(() => undefined);
    }
  } catch (error) {
    if (!account.currentAccount()) return false;
    sendFailed(convId);
    failedMessage(entry, error);
    return false;
  }
  const accepted = callbacks.get(message);
  callbacks.delete(message);
  accepted?.(convId, message.id);
  return true;
}

/// 刷新后服务器已确认的消息无需手动重发。
export function acknowledge(convId: string, messages: ChatMessage[]) {
  for (const e of useOutbox.getState().items) {
    if (e.convId === convId && messages.some(m => m.id === e.message.id)) update(e.message.id);
  }
}
