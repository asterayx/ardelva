// 团队消息的发件箱：按下发送后立刻显示在会话里，输入框马上可以写下一条；同一会话按先后一条条发。
// 发出去的消息以服务器返回的为准（applyEvent），发件箱里只有还没确认的。失败的留在会话里，可以重试或删除。
import { create } from "zustand";
import { APIError, auth } from "./api";
import { ImAPI, useImStore, type ImAttachment, type ImMessage } from "./im";

export interface OutgoingMessage {
  clientMsgId: string;
  userId: string;
  orgId: string;
  channelId: string;
  /** 发送时的成员授权代次：被移出、重新入群以后旧的不再显示，也不再发 */
  authEpoch: number;
  content: string;
  replyTo: ImMessage | null;
  mentions: string[];
  attachments: ImAttachment[];
  createdAt: number;
  status: "sending" | "failed";
  error?: string;
}

interface OutboxState { items: OutgoingMessage[] }

export const useImOutbox = create<OutboxState>(() => ({ items: [] }));

const authEpochOf = (orgId: string, channelId: string) =>
  useImStore.getState().channelAuthEpoch[`${orgId}:${channelId}`] ?? 0;

/// 还属于当前账号、当前这次入群的
export const outgoingValid = (m: OutgoingMessage): boolean =>
  m.userId === (auth.userId ?? "") && m.authEpoch === authEpochOf(m.orgId, m.channelId);

const patch = (id: string, change: Partial<OutgoingMessage>) =>
  useImOutbox.setState(s => ({ items: s.items.map(m => m.clientMsgId === id ? { ...m, ...change } : m) }));

const drop = (id: string) =>
  useImOutbox.setState(s => ({ items: s.items.filter(m => m.clientMsgId !== id) }));

/// 每个会话一条发送队列：前一条有结果了才发下一条，顺序和按下发送的顺序一致
const queues = new Map<string, Promise<void>>();

function enqueue(clientMsgId: string, key: string) {
  const next = (queues.get(key) ?? Promise.resolve()).then(() => deliver(clientMsgId));
  queues.set(key, next);
  void next.then(() => { if (queues.get(key) === next) queues.delete(key); });
}

async function deliver(clientMsgId: string): Promise<void> {
  const m = useImOutbox.getState().items.find(x => x.clientMsgId === clientMsgId);
  if (!m || m.status !== "sending") return;
  if (!outgoingValid(m)) { drop(clientMsgId); return; }
  // R11-P2-03：带上客户端已确认的连续水位与缺口标志，发送不能越过还没补拉到的消息推进已读
  const st = useImStore.getState();
  const loaded = st.orgId === m.orgId;
  try {
    const { message } = await ImAPI.send(m.orgId, m.channelId, {
      content: m.content,
      clientMsgId: m.clientMsgId,
      replyToId: m.replyTo?.id ?? null,
      mentions: m.mentions,
      attachmentIds: m.attachments.map(f => f.id),
      clientContiguousSeq: loaded ? st.contiguousSeq[m.channelId] ?? 0 : 0,
      ...(!loaded || st.syncGap[m.channelId] ? { syncGap: true } : {}),
    });
    const now = useImStore.getState();
    if (outgoingValid(m) && now.orgId === m.orgId && !now.accessDenied[m.channelId]) {
      now.applyEvent(m.orgId, { type: "message_new", channelId: m.channelId, message });
    }
    drop(clientMsgId);
  } catch (e) {
    if (!outgoingValid(m)) { drop(clientMsgId); return; }
    patch(clientMsgId, {
      status: "failed",
      error: e instanceof Error ? e.message : String(e),
      // 409：服务器认为这个编号对应的是另一条内容，重试时换一个编号；其他错误沿用编号，服务器已收到时不会重复
      ...(e instanceof APIError && e.status === 409 ? { clientMsgId: crypto.randomUUID() } : {}),
    });
  }
}

export function sendOutgoing(m: Pick<OutgoingMessage, "orgId" | "channelId" | "content" | "replyTo" | "mentions" | "attachments">): void {
  const item: OutgoingMessage = {
    ...m,
    clientMsgId: crypto.randomUUID(),
    userId: auth.userId ?? "",
    authEpoch: authEpochOf(m.orgId, m.channelId),
    createdAt: Date.now(),
    status: "sending",
  };
  useImOutbox.setState(s => ({ items: [...s.items.filter(outgoingValid), item] }));
  enqueue(item.clientMsgId, `${item.orgId}:${item.channelId}`);
}

export function retryOutgoing(clientMsgId: string): void {
  const m = useImOutbox.getState().items.find(x => x.clientMsgId === clientMsgId);
  if (!m || m.status !== "failed") return;
  patch(clientMsgId, { status: "sending", error: undefined });
  enqueue(clientMsgId, `${m.orgId}:${m.channelId}`);
}

export function discardOutgoing(clientMsgId: string): void { drop(clientMsgId); }
