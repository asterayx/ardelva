// App 壳（Windows 版 Tauri 2、Android 版 Capacitor）里运行时的桥接层。
// 壳在每个页面加载前注入 window.ardelvaShell（Windows/src-tauri/src/lib.rs 的 init_script、
// Android/android/…/MainActivity.java），只有用户设置的服务器地址那个源能调用壳的命令
// （Windows 按这个源添加 Tauri capability，Android 的 ShellPlugin 检查当前页面的源）。
// 浏览器里打开时这里全是空操作，网页行为不变。

export interface ShellInfo {
  platform: "windows" | "android";
  version: string;
}

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

declare global {
  interface Window {
    ardelvaShell?: ShellInfo;
    __TAURI_INTERNALS__?: { invoke: Invoke };
    /** Android 壳：Capacitor 桥，命令都走 ArdelvaShell.invoke，返回 { value } */
    Capacitor?: { Plugins?: { ArdelvaShell?: { invoke(o: { cmd: string; args?: Record<string, unknown> }): Promise<{ value?: unknown } | undefined> } } };
  }
}

/// 运行在 App 壳里时是壳的信息，否则为 null
export const shell: ShellInfo | null = typeof window !== "undefined" ? window.ardelvaShell ?? null : null;

/// 调用壳的命令（命令名见 server/PROTOCOL.md「App 壳与网页的桥接」）。不在壳里时返回 undefined
export async function shellInvoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T | undefined> {
  if (!shell) return undefined;
  if (shell.platform === "android") {
    const plugin = window.Capacitor?.Plugins?.ArdelvaShell;
    return plugin ? ((await plugin.invoke({ cmd, args }))?.value as T | undefined) : undefined;
  }
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  return invoke ? ((await invoke(cmd, args)) as T) : undefined;
}

/// 点系统通知时壳让网页打开某个页面（`ardelva-shell-open` 事件，detail 是站内路径）
export function onShellOpen(cb: (path: string) => void): () => void {
  const h = (e: Event) => {
    const path = (e as CustomEvent<unknown>).detail;
    if (typeof path === "string" && /^\/(?!\/)/.test(path)) cb(path);
  };
  window.addEventListener("ardelva-shell-open", h);
  return () => window.removeEventListener("ardelva-shell-open", h);
}

/// 窗口不在前台（缩到托盘、最小化、在别的窗口后面，手机上切到后台）时发系统通知，点了打开 path
export function shellNotifyIfAway(title: string, body: string, path: string) {
  if (!shell || (!document.hidden && document.hasFocus())) return;
  void shellInvoke("shell_notify", { title, body, path }).catch(() => undefined);
}
