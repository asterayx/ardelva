// 桌面壳（Windows 版，Tauri 2）里运行时的桥接层。
// 壳在每个页面加载前注入 window.ardelvaShell（见 windows/src-tauri/src/lib.rs 的 INIT_SCRIPT），
// 只有用户设置的服务器地址那个源能调用壳的命令（壳运行时按这个源添加 Tauri capability）。
// 浏览器里打开时这里全是空操作，网页行为不变。

export interface ShellInfo {
  platform: "windows";
  version: string;
}

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

declare global {
  interface Window {
    ardelvaShell?: ShellInfo;
    __TAURI_INTERNALS__?: { invoke: Invoke };
  }
}

/// 运行在桌面壳里时是壳的信息，否则为 null
export const shell: ShellInfo | null = typeof window !== "undefined" ? window.ardelvaShell ?? null : null;

/// 调用壳的命令（命令名见 windows/src-tauri/src/lib.rs）。不在壳里时返回 undefined
export async function shellInvoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T | undefined> {
  const invoke = shell ? window.__TAURI_INTERNALS__?.invoke : undefined;
  if (!invoke) return undefined;
  return (await invoke(cmd, args)) as T;
}
