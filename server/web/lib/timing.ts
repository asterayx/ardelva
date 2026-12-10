// 客户端这边的耗时：点发送 → 服务器确认收到 → 第一个字显示出来。报给服务器，记到这一轮的运行记录（统计页的运行详情里显示）。
// 只报时间，不报内容
import { API } from "./api";

const pending = new Map<string, { t0: number; ack: number | null }>();

export function sendStarted(convId: string) {
  pending.set(convId, { t0: performance.now(), ack: null });
}

/// 服务器确认收到；排进正在进行的任务（queued）的不单独开一轮，不计
export function sendAcked(convId: string, queued: boolean) {
  const p = pending.get(convId);
  if (!p) return;
  if (queued) pending.delete(convId);
  else p.ack = Math.round(performance.now() - p.t0);
}

export function sendFailed(convId: string) { pending.delete(convId); }

/// 这个对话的第一段文字显示出来了（流式输出那一帧更新之后）
export function textShown(convId: string) {
  const p = pending.get(convId);
  if (!p || p.ack == null) return;
  pending.delete(convId);
  const firstTextMs = Math.round(performance.now() - p.t0);
  if (firstTextMs > 10 * 60_000) return;
  API.clientTiming({ convId, platform: "web", ackMs: p.ack, firstTextMs }).catch(() => { /* 只是统计 */ });
}
