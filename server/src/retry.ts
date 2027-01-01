// 任务出错结束后的「重试」：能不能重试、重试时要撤掉哪些消息。服务器（runner.retry）和网页（显示哪个按钮）用同一份判断。
import type { ChatMessage } from "./protocol";

export type RetryPlan =
  | { kind: "none" }
  /// 提问绑定了文档版本、表格选区或本机内容：要带着最新的内容重新发送，原样重跑会用到过期的内容
  | { kind: "resend" }
  /// 可以原样重跑：user 是这一轮的提问，remove 是重跑前要撤掉的消息
  | { kind: "retry"; user: ChatMessage; remove: string[] };

export function retryPlan(msgs: ChatMessage[]): RetryPlan {
  const last = msgs.at(-1);
  let at = msgs.length - 1;
  while (at >= 0 && !(msgs[at].role === "user" && !msgs[at].isNote)) at--;
  if (!last || at < 0) return { kind: "none" };
  const isErrorNote = last.isNote && (last.noteKind === "error" || last.noteKind === "cancelled");
  const isUnansweredUser = at === msgs.length - 1;
  if (!isErrorNote && !isUnansweredUser) return { kind: "none" };
  const user = msgs[at];
  if (user.context?.revisions || user.context?.table || user.context?.local) return { kind: "resend" };
  // 出错那一步输出到一半的回答（保存时标了 isError）也撤掉：留着的话重跑时模型会收到以这半截回答结尾的历史，
  // 接着半截往下写，或者接口直接拒绝。已经执行完的工具调用和结果留着，不会重复执行
  const remove = isErrorNote ? [last.id] : [];
  for (let i = msgs.length - 2; i > at; i--) {
    const m = msgs[i];
    if (m.role !== "assistant" || m.isNote || !m.isError || m.toolCalls.length) break;
    remove.push(m.id);
  }
  return { kind: "retry", user, remove };
}
