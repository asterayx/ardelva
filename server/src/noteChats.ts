// 从笔记（文档）的助理栏里开始的对话多半是一次性的：多少天没动过就自动放进回收站（只是列表里看不见，内容都在，可以恢复）。
// 天数由 NOTE_CHAT_RETENTION_DAYS 配置（默认 7；0 表示不自动清理）。首页（今日手帐）的随心聊、表格的助理对话不删。
import type { Conversation, Env } from "./types";

export const DEFAULT_NOTE_CHAT_DAYS = 7;

export function noteChatRetentionDays(env: Pick<Env, "NOTE_CHAT_RETENTION_DAYS">): number {
  const raw = env.NOTE_CHAT_RETENTION_DAYS;
  if (raw == null || raw.trim() === "") return DEFAULT_NOTE_CHAT_DAYS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_NOTE_CHAT_DAYS;
}

/// 在笔记助理栏里开始的对话（和 App 的 Conversation.startedInNote、网页的 inNote 一致，只是不含表格）
export function isNoteChat(c: Pick<Conversation, "subject">): boolean {
  return c.subject?.kind === "note" && c.subject.via !== "home";
}

/// 到期要放进回收站的对话，以及下一个到期的时间（没有为 null）。busy：正在运行或有排队消息的对话，这次先不动
export function staleNoteChats(convs: Pick<Conversation, "id" | "subject" | "updatedAt">[], now: number, days: number,
                               busy: (id: string) => boolean = () => false): { due: string[]; next: number | null } {
  if (!(days > 0)) return { due: [], next: null };
  const keep = days * 86400_000;
  const due: string[] = [];
  let next: number | null = null;
  for (const c of convs) {
    if (!isNoteChat(c)) continue;
    let at = c.updatedAt + keep;
    if (at <= now) {
      if (!busy(c.id)) { due.push(c.id); continue; }
      at = now + 3600_000; // 还在运行：一小时后再看
    }
    next = Math.min(next ?? Infinity, at);
  }
  return { due, next };
}
