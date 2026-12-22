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

function currentShell(): ShellInfo | null {
  return typeof window !== "undefined" ? window.ardelvaShell ?? shell : shell;
}

/// 调用壳的命令（命令名见 server/PROTOCOL.md「App 壳与网页的桥接」）。不在壳里时返回 undefined
export async function shellInvoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T | undefined> {
  const s = currentShell();
  if (!s) return undefined;
  if (s.platform === "android") {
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
  if (!currentShell() || (!document.hidden && document.hasFocus())) return;
  void shellInvoke("shell_notify", { title, body, path }).catch(() => undefined);
}

async function blobToBase64(blob: Blob): Promise<string> {
  if (typeof FileReader !== "undefined") {
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(reader.error ?? new Error("读取文件失败"));
      reader.onload = () => {
        const result = String(reader.result ?? "");
        const comma = result.indexOf(",");
        resolve(comma >= 0 ? result.slice(comma + 1) : result);
      };
      reader.readAsDataURL(blob);
    });
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/// Android 壳保存导出的 Blob 到系统 Downloads/Ardelva；非 Android 壳返回 false
export async function shellSaveBlob(blob: Blob, filename: string): Promise<boolean> {
  if (currentShell()?.platform !== "android") return false;
  const base64 = await blobToBase64(blob);
  await shellInvoke<string>("shell_save_file", {
    filename,
    mime: blob.type || "application/octet-stream",
    base64,
  });
  return true;
}

/// Android 壳拉起系统打印（支持存为 PDF）；非 Android 壳返回 false
export async function shellPrint(title?: string): Promise<boolean> {
  if (currentShell()?.platform !== "android") return false;
  await shellInvoke("shell_print", { title: title || (typeof document !== "undefined" ? document.title : "") || "Ardelva" });
  return true;
}

/// 是否支持通过壳拉起系统分享面板
export function canShellShare(): boolean {
  return currentShell()?.platform === "android";
}

/// 通过 Android 壳拉起系统分享面板；非 Android 壳返回 false
export async function shellShare(data: { title?: string; text?: string; url?: string }): Promise<boolean> {
  if (!canShellShare()) return false;
  await shellInvoke("shell_share", data);
  return true;
}

/// 通知 Android 壳启停会议录音前台服务，锁屏/切后台时保持麦克风采集
export function shellRecording(active: boolean, title?: string): void {
  if (currentShell()?.platform !== "android") return;
  void shellInvoke("shell_recording", { active, title: title ?? "" }).catch(() => undefined);
}
