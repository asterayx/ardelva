// 「团队」页放在 iOS / Mac App 里时（Ardelva/Views/TeamWebView.swift）：App 自己有底部图标和侧栏，
// 网页只画团队这一块。App 在页面加载前注入 window.ardelvaTeamEmbed，浏览器里打开时这里全是空操作。

export type TeamEmbedMessage =
  | { type: "ready" }
  /** 手机上点左上角图标：打开 App 的主菜单 */
  | { type: "menu" }
  /** 在系统浏览器里打开这个会话（Mac App 的网页组件没有 WebRTC，通话要在浏览器里进行） */
  | { type: "browser"; path: string }
  /** 打开一篇个人笔记：App 用自己的笔记页，团队网页留在原处（通话不断） */
  | { type: "note"; id: string }
  /** 未读数、正在进行的通话、来电的人：App 画在自己的图标和提示条上 */
  | { type: "state"; unread: number; call: string | null; ring: string | null };

declare global {
  interface Window {
    /** menu：App 没有常驻侧栏（手机），左上角要有打开主菜单的图标。
     *  focus：窗口有没有焦点说明用户在不在看（Mac）。手机上网页点到输入框才有焦点，不能用它判断。
     *  notes：App 会处理 note 消息（旧版 App 没有） */
    ardelvaTeamEmbed?: { menu: boolean; focus?: boolean; notes?: boolean };
    /** App 切到了别的页面：网页还在后台运行（通话不断），但用户看不到 */
    ardelvaTeamHidden?: boolean;
    webkit?: { messageHandlers?: Record<string, { postMessage(message: unknown): void } | undefined> };
  }
}

export const teamEmbed = typeof window !== "undefined" ? window.ardelvaTeamEmbed ?? null : null;

export function postTeamEmbed(message: TeamEmbedMessage): void {
  if (teamEmbed) window.webkit?.messageHandlers?.ardelvaTeam?.postMessage(message);
}

/// 在 App 里点了个人笔记的链接：交给 App 打开。返回 false 时由网页自己打开
export function openTeamNote(path: string): boolean {
  const id = /^\/notes\/([0-9a-f-]{36})$/i.exec(path)?.[1];
  if (!id || !teamEmbed?.notes) return false;
  postTeamEmbed({ type: "note", id });
  return true;
}

/// 用户现在看得到这一页吗：标签页在前面、窗口有焦点，并且（在 App 里）没有切到别的页面
export function isTeamPageActive(): boolean {
  if (typeof document === "undefined") return true;
  if (typeof window !== "undefined" && window.ardelvaTeamHidden) return false;
  const focused = teamEmbed && !teamEmbed.focus ? true : typeof document.hasFocus === "function" ? document.hasFocus() : true;
  return document.visibilityState === "visible" && focused;
}

/// 看得到 / 看不到变化时通知
export function onTeamPageActive(cb: () => void): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") return () => undefined;
  document.addEventListener("visibilitychange", cb);
  for (const name of ["focus", "blur", "ardelva-team-visible"]) window.addEventListener(name, cb);
  return () => {
    document.removeEventListener("visibilitychange", cb);
    for (const name of ["focus", "blur", "ardelva-team-visible"]) window.removeEventListener(name, cb);
  };
}
