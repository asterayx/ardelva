// 本地先显示的用户消息不能作为回执。只认服务端推送、服务端对话记录和发送响应。
type Receipt = { ok: true; queued?: boolean };
const pending = new Map<string, Map<string, Receipt | undefined>>();

export function confirmDelivery(convId: string, messageId: string, queued = false) {
  const sends = pending.get(convId);
  if (sends?.has(messageId) && (!queued || sends.get(messageId)?.queued !== false)) {
    sends.set(messageId, { ok: true, queued });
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
  const sends = pending.get(convId) ?? new Map<string, Receipt | undefined>();
  pending.set(convId, sends);
  sends.set(messageId, undefined);
  try {
    for (const delay of [800, 2500, 0]) {
      const confirmed = sends.get(messageId);
      if (confirmed) return confirmed;
      try {
        const result = await post();
        if (result?.ok === true) return result;
      } catch (e) {
        if (!temporaryFailure(e)) throw e;
      }
      if (delay) await sleep(delay);
      const echo = sends.get(messageId);
      if (echo) return echo;
      try {
        const receipt = await lookup();
        if (receipt) return receipt;
      } catch (e) {
        if ((e as { status?: number })?.status !== 404 && !temporaryFailure(e)) throw e;
      }
    }
    const last = sends.get(messageId);
    if (last) return last;
    throw new UnconfirmedDelivery();
  } finally {
    sends.delete(messageId);
    if (!sends.size) pending.delete(convId);
  }
}
