/// 流式输出接到已有的文字后面：at 是这段之前服务器已经输出的长度。重复收到的部分跳过；
/// 中间漏了一段（中途才连上）就先不接，等这一步结束时的完整消息
export function joinDelta(cur: string, piece: string | undefined, at: number | undefined): string {
  if (!piece) return cur;
  if (at === undefined || at === cur.length) return cur + piece;
  if (at > cur.length) return cur;
  return at + piece.length > cur.length ? cur + piece.slice(cur.length - at) : cur;
}

import type { ChatMessage } from "../../src/protocol";
export interface Delta { convId: string; messageId: string; text?: string; reasoning?: string; at?: number }

/// 一帧只发布一次状态。按接收顺序应用偏移，每个有变化的对话仅复制一次消息列表。
export function applyDeltas(messages: Record<string, ChatMessage[]>, batch: Delta[]) {
  let next = messages;
  let lastId: string | undefined;
  let index = -1;
  for (const d of batch) {
    const list = next[d.convId];
    if (!Array.isArray(list)) continue;
    if (lastId !== d.convId || index < 0 || list[index]?.id !== d.messageId) {
      index = list.length - 1;
      while (index >= 0 && list[index].id !== d.messageId) index--;
      lastId = d.convId;
    }
    if (index < 0) continue;
    const m = list[index];
    const at = typeof d.at === "number" ? d.at : undefined;
    const text = joinDelta(m.text, d.text, at);
    const reasoning = d.reasoning ? joinDelta(m.reasoning ?? "", d.reasoning, at) : m.reasoning;
    if (text === m.text && reasoning === m.reasoning) continue;
    if (next === messages) next = { ...messages };
    if (list === messages[d.convId]) next[d.convId] = list.slice();
    next[d.convId][index] = { ...m, text, reasoning };
  }
  return next;
}
