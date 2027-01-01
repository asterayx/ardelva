// 本地先显示的用户消息不能作为回执。只认服务端推送、服务端对话记录和发送响应。
import type { RunRecord } from "../../src/protocol";
export type Receipt = { ok: true; queued?: boolean; duplicate?: boolean; run?: RunRecord };
type Pending = { receipt?: Receipt; resolve: (receipt: Receipt) => void };
const pending = new Map<string, Map<string, Pending>>();

export function confirmDelivery(convId: string, messageId: string, queued = false) {
  const send = pending.get(convId)?.get(messageId);
  if (send && (!queued || send.receipt?.queued !== false)) {
    send.receipt = { ok: true, queued };
    send.resolve(send.receipt);
  }
}

export function temporaryFailure(e: unknown) {
  const status = (e as { status?: number } | null)?.status;
  return status === undefined || [0, 408, 500, 502, 503, 504, 520, 521, 522, 523, 524].includes(status);
}

export class UnconfirmedDelivery extends Error {}

export async function deliver(
  convId: string, messageId: string,
  post: () => Promise<Receipt>,
  lookup: () => Promise<Receipt | undefined>,
  sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
): Promise<Receipt> {
  const sends = pending.get(convId) ?? new Map<string, Pending>();
  pending.set(convId, sends);
  // 服务端推送本身就是回执，无需等卡住的 POST、退避或历史查询结束。
  const push = new Promise<Receipt>(resolve => sends.set(messageId, { resolve }));
  const confirmed = () => sends.get(messageId)?.receipt;
  try {
    for (const delay of [800, 2500, 0]) {
      const received = confirmed();
      if (received) return received;
      try {
        const result = await Promise.race([post(), push]);
        if (result?.ok === true) return result;
      } catch (e) {
        if (!temporaryFailure(e)) throw e;
      }
      if (delay) await Promise.race([sleep(delay), push]);
      const echo = confirmed();
      if (echo) return echo;
      try {
        const receipt = await Promise.race([lookup(), push]);
        if (receipt) return receipt;
      } catch (e) {
        if ((e as { status?: number })?.status !== 404 && !temporaryFailure(e)) throw e;
      }
    }
    const last = confirmed();
    if (last) return last;
    throw new UnconfirmedDelivery();
  } finally {
    sends.delete(messageId);
    if (!sends.size) pending.delete(convId);
  }
}
