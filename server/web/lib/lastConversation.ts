// 打开网页、切到「助理」时进哪个对话
import { accountKey } from "./account";
import type { ConversationSummary } from "./api";

export const LAST_CONVERSATION = "ardelva.lastConversation";
const LAST = LAST_CONVERSATION;

/// 在笔记旁边开始的对话（首页的随心聊不算）
export const inNote = (c: Pick<ConversationSummary, "subject">) => !!c.subject && c.subject.via !== "home";

/// 上次打开的对话，没有就是最近的随心聊，再没有就是新对话（打开网页、侧栏切到「助理」时去这里）
export function lastConversationHref(conversations: ConversationSummary[]): string {
  const last = localStorage.getItem(accountKey(LAST));
  const pick = conversations.find((c) => c.id === last) ?? conversations.find((c) => !inNote(c));
  return pick ? `/c/${pick.id}` : "/chat";
}
/// 打开网页时进哪个对话；null = 还要等对话列表。
/// 上次打开的对话比较早、不在已经读到的这几页里时要等列表读完，不能先进了别的对话（还会把「上次打开」改掉）；
/// 列表读失败了就不等了：直接去上次那个对话（按 id 打开），没有记录的用已经读到的
export function homeTarget(conversations: ConversationSummary[], list: { loaded: boolean; complete: boolean; failed: boolean }): string | null {
  const last = localStorage.getItem(accountKey(LAST));
  const pending = !!last && !conversations.some((c) => c.id === last);
  if (list.failed) return pending ? `/c/${last}` : lastConversationHref(conversations);
  if (!list.loaded || (!list.complete && pending)) return null;
  return lastConversationHref(conversations);
}
