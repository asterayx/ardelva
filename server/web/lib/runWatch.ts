// 多个对话同时运行时的提示：别的对话跑完了标成「未读」，并弹出「“标题”已完成」，点一下跳过去。
// 正在打开的对话跑完不提示。未读只记在内存里（刷新后不再显示）。
import { create } from "zustand";
import { useStore } from "./store";
import { sync } from "./sync";
import { t } from "./i18n";
import { shellNotifyIfAway } from "./shell";

interface Notice { convId: string; title: string; error: boolean; at: number }

interface RunWatch {
  unread: Record<string, true>;
  notices: Notice[];
  markRead(convId: string): void;
  dismiss(convId: string): void;
}

export const useRunWatch = create<RunWatch>((set) => ({
  unread: {},
  notices: [],
  markRead: (convId) => set((s) => {
    if (!s.unread[convId] && !s.notices.some((n) => n.convId === convId)) return s;
    const { [convId]: _gone, ...rest } = s.unread;
    return { unread: rest, notices: s.notices.filter((n) => n.convId !== convId) };
  }),
  dismiss: (convId) => set((s) => ({ notices: s.notices.filter((n) => n.convId !== convId) })),
}));

let started = false;

/// 开始监视运行状态（Shell 挂载时调用一次）
export function watchRuns() {
  if (started) return;
  started = true;
  const active = (runs: Record<string, unknown>) => new Set(Object.keys(runs).filter((k) => runs[k]));
  let prev = active(useStore.getState().runs);
  useStore.subscribe((s) => {
    const now = active(s.runs);
    for (const id of prev) {
      if (now.has(id)) continue;
      const conv = s.conversations.find((c) => c.id === id);
      if (!conv) continue;
      const last = s.messages[id]?.at(-1);
      // 模型请求失败时最后一条是错误提示（noteKind），不是带 isError 的回答
      // 从未打开过的后台对话没有 messages，配置错误仍会随摘要更新。
      const failed = !!last?.isError || last?.noteKind === "error" || !!conv.providerSetup;
      // App 壳：窗口不在前台时发系统通知（正在打开的对话也发），点了回到这个对话
      shellNotifyIfAway(conv.title || t("新对话"), failed ? t("任务出错了") : t("任务已完成"), `/c/${id}`);
      if (id === sync.openConversation) continue;
      const notice: Notice = { convId: id, title: conv.title || t("新对话"), error: failed, at: Date.now() };
      useRunWatch.setState((w) => ({
        unread: { ...w.unread, [id]: true },
        notices: [...w.notices.filter((n) => n.convId !== id), notice].slice(-3),
      }));
      setTimeout(() => useRunWatch.getState().dismiss(id), 8000);
    }
    prev = now;
  });
}
