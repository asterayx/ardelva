// App 壳（Windows 版 Tauri 2、Android 版 Capacitor）里运行时的桥接层。
// 壳在每个页面加载前注入 window.ardelvaShell（Windows/src-tauri/src/lib.rs 的 init_script、
// Android/android/…/MainActivity.java），只有用户设置的服务器地址那个源能调用壳的命令
// （Windows 按这个源添加 Tauri capability，Android 的 ShellPlugin 检查当前页面的源）。
// 浏览器里打开时这里全是空操作，网页行为不变。

export interface ShellInfo {
  platform: "windows" | "android";
  version: string;
  /** Windows 壳支持原生 WASAPI Loopback 系统音频直采（无需共享屏幕） */
  systemAudio?: boolean;
}

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

declare global {
  interface Window {
    ardelvaShell?: ShellInfo;
    __TAURI_INTERNALS__?: { invoke: Invoke };
    /** Android 壳：Capacitor 桥，命令都走 ArdelvaShell.invoke，返回 { value } */
    Capacitor?: { Plugins?: { ArdelvaShell?: { invoke(o: { cmd: string; args?: Record<string, unknown> }): Promise<{ value?: unknown } | undefined> } } };
    /** Android 返回键 / 侧滑手势调用：返回 true 表示网页已消费（关闭弹窗/抽屉/收起通话），false 交给壳处理后退或退后台 */
    __ardelvaHandleBack?: () => boolean;
    /** Windows 托盘退出 / 更换服务器前查询：正在通话或会议录音时返回提示文案，否则返回 null */
    __ardelvaBusyReason?: () => string | null;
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

// 模块加载即缓冲壳在 Shell 挂载之前派发的深链与登录错误事件，避免冷启动/登录态检查期间丢事件
let pendingShellOpen: string | null = null;
const shellOpenListeners = new Set<(path: string) => void>();
let pendingAuthError: string | null = null;
const authErrorListeners = new Set<(msg: string) => void>();
const callDeclineListeners = new Set<(meetingId: string) => void>();

if (typeof window !== "undefined") {
  window.addEventListener("ardelva-shell-open", (e: Event) => {
    const path = (e as CustomEvent<unknown>).detail;
    if (typeof path !== "string" || !/^\/(?!\/)/.test(path)) return;
    if (shellOpenListeners.size > 0) {
      shellOpenListeners.forEach((cb) => cb(path));
    } else {
      pendingShellOpen = path;
    }
  });
  window.addEventListener("ardelva-shell-auth-error", (e: Event) => {
    const msg = (e as CustomEvent<unknown>).detail;
    if (typeof msg !== "string" || !msg.trim()) return;
    if (authErrorListeners.size > 0) {
      authErrorListeners.forEach((cb) => cb(msg));
    } else {
      pendingAuthError = msg;
    }
  });
  window.addEventListener("ardelva-shell-call-decline", (e: Event) => {
    const meetingId = (e as CustomEvent<unknown>).detail;
    if (typeof meetingId === "string" && meetingId.trim()) {
      callDeclineListeners.forEach((cb) => cb(meetingId.trim()));
    }
  });
}

/// 点系统通知时壳让网页打开某个页面（`ardelva-shell-open` 事件，detail 是站内路径）
export function onShellOpen(cb: (path: string) => void): () => void {
  shellOpenListeners.add(cb);
  if (pendingShellOpen) {
    const path = pendingShellOpen;
    pendingShellOpen = null;
    queueMicrotask(() => {
      if (shellOpenListeners.has(cb)) cb(path);
    });
  }
  return () => { shellOpenListeners.delete(cb); };
}

/// 壳在 OIDC 兑换登录失败时派发 `ardelva-shell-auth-error`，由页面内错误提示替代原生 alert()
export function onShellAuthError(cb: (msg: string) => void): () => void {
  authErrorListeners.add(cb);
  if (pendingAuthError) {
    const msg = pendingAuthError;
    pendingAuthError = null;
    queueMicrotask(() => {
      if (authErrorListeners.has(cb)) cb(msg);
    });
  }
  return () => { authErrorListeners.delete(cb); };
}

/// Android 原生来电通知栏点「拒绝」时通知网页同步拒接
export function onShellCallDecline(cb: (meetingId: string) => void): () => void {
  callDeclineListeners.add(cb);
  return () => { callDeclineListeners.delete(cb); };
}

const busyProviders = new Map<string, () => string | null>();
let lastReportedBusy: string | null = null;

/// 注册进行中的关键任务（通话 / 会议录音），供 Windows 托盘退出与「更换服务器」防误中断查询
export function registerShellBusyProvider(key: string, check: () => string | null): void {
  busyProviders.set(key, check);
}

export function getShellBusyReason(): string | null {
  for (const check of busyProviders.values()) {
    const reason = check();
    if (reason) return reason;
  }
  return null;
}

/// 将当前是否处于通话/录音状态同步给 Windows 壳，托盘点「退出」或「更换服务器」时自动触发二次确认
export function syncShellBusy(): void {
  if (currentShell()?.platform !== "windows") return;
  const reason = getShellBusyReason();
  if (reason === lastReportedBusy) return;
  lastReportedBusy = reason;
  void shellInvoke("shell_busy", { busy: !!reason, reason: reason ?? "" }).catch(() => undefined);
}

export type ShellAction = "quit" | "change_server";

/// Windows 托盘在通话/录音期间点击「退出」或「更换服务器」时由壳派发，网页弹出确认框
export function onShellAction(cb: (action: ShellAction) => void): () => void {
  const h = (e: Event) => {
    const action = (e as CustomEvent<unknown>).detail;
    if (action === "quit" || action === "change_server") cb(action);
  };
  window.addEventListener("ardelva-shell-action", h);
  return () => window.removeEventListener("ardelva-shell-action", h);
}

/// Windows 壳确认退出（用户在通话/录音确认框中点击确认后调用）
export async function shellQuit(): Promise<boolean> {
  if (currentShell()?.platform !== "windows") return false;
  await shellInvoke("shell_quit");
  return true;
}

if (typeof window !== "undefined") {
  window.__ardelvaBusyReason = getShellBusyReason;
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

/// 当前壳是否支持原生系统音频直采（Windows WASAPI Loopback，无需共享屏幕）
export function canShellSystemAudio(): boolean {
  const s = currentShell();
  return s?.platform === "windows" && s.systemAudio === true;
}

/// 启停 Windows 原生 WASAPI Loopback 系统音频直采；不支持时返回 false
export async function shellSystemAudio(active: boolean): Promise<boolean> {
  if (!canShellSystemAudio()) return false;
  await shellInvoke("shell_system_audio", { active });
  return true;
}

/// 订阅 Windows 壳推送的 16 kHz 单声道 16-bit LE PCM 系统音频块（`ardelva-shell-audio`）
export function onShellAudio(cb: (pcm16: Int16Array) => void): () => void {
  const h = (e: Event) => {
    const b64 = (e as CustomEvent<unknown>).detail;
    if (typeof b64 !== "string" || !b64) return;
    try {
      const bin = atob(b64);
      const len = bin.length & ~1;
      if (!len) return;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
      const view = new DataView(bytes.buffer, bytes.byteOffset, len);
      const pcm = new Int16Array(len >> 1);
      for (let i = 0; i < pcm.length; i++) pcm[i] = view.getInt16(i * 2, true);
      cb(pcm);
    } catch { /* 忽略格式异常的分片 */ }
  };
  window.addEventListener("ardelva-shell-audio", h);
  return () => window.removeEventListener("ardelva-shell-audio", h);
}

/// 订阅 Windows 壳系统音频采集异常结束事件（如输出设备全部不可用）
export function onShellAudioEnded(cb: () => void): () => void {
  const h = () => cb();
  window.addEventListener("ardelva-shell-audio-ended", h);
  return () => window.removeEventListener("ardelva-shell-audio-ended", h);
}

export type ShellAudioRoute = "speaker" | "earpiece" | "bluetooth";

/// 来电高优先级系统提醒（窗口不在前台时在 Windows 托盘 / Android 弹出，点击直达对应会话）
export function shellCallAlert(title: string, body: string, path: string, meetingId?: string): void {
  const s = currentShell();
  if (!s || (!document.hidden && document.hasFocus())) return;
  void shellInvoke("shell_call_alert", { title, body, path, meetingId: meetingId ?? "" }).catch(() =>
    shellInvoke("shell_notify", { title, body, path }).catch(() => undefined),
  );
}

/// 挂断、他端接听或已处理来电时，通知壳清除来电通知并停止 Windows 任务栏闪烁
export function shellCallDismiss(meetingId?: string): void {
  if (!currentShell()) return;
  void shellInvoke("shell_call_dismiss", { meetingId: meetingId ?? "" }).catch(() => undefined);
}

/// 通知 Android 壳启停 Huddle 通话前台服务，锁屏/切后台时保持 WebRTC 语音不断线
export function shellHuddle(active: boolean, meta?: { title?: string; path?: string }): void {
  if (currentShell()?.platform !== "android") return;
  void shellInvoke("shell_huddle", {
    active,
    title: meta?.title ?? "",
    path: meta?.path ?? "",
  }).catch(() => undefined);
}

/// Android 壳切换通话音频输出（扬声器 / 听筒 / 蓝牙）；preferBluetooth=true 时若连着蓝牙耳机优先使用蓝牙
export async function shellAudioRoute(
  route: ShellAudioRoute,
  opts?: { preferBluetooth?: boolean },
): Promise<ShellAudioRoute | undefined> {
  if (currentShell()?.platform !== "android") return undefined;
  return await shellInvoke<ShellAudioRoute>("shell_audio_route", {
    route,
    preferBluetooth: !!opts?.preferBluetooth,
  }).catch(() => undefined);
}

const KEEPALIVE_PREF_KEY = "ardelva.imKeepAlive";

/// 读取 Android 非 GMS 后台团队保活开关（默认开启）
export function getKeepAlivePref(): boolean {
  try {
    return localStorage.getItem(KEEPALIVE_PREF_KEY) !== "0";
  } catch {
    return true;
  }
}

/// 保存并立即同步 Android 非 GMS 后台团队保活开关
export function setKeepAlivePref(enabled: boolean): void {
  try {
    localStorage.setItem(KEEPALIVE_PREF_KEY, enabled ? "1" : "0");
  } catch { /* ignore */ }
  shellKeepAlive(enabled);
}

/// Android 非 GMS 自建长连保活服务开关（保持后台 WebSocket 在线接收团队消息与来电）
export function shellKeepAlive(active: boolean, title?: string): void {
  if (currentShell()?.platform !== "android") return;
  void shellInvoke("shell_keepalive", { active, title: title ?? "" }).catch(() => undefined);
}

/// 同步应用内深浅色主题到 Android 系统栏（状态栏 / 导航栏图标明暗）
export function shellTheme(dark: boolean): void {
  if (currentShell()?.platform !== "android") return;
  void shellInvoke("shell_theme", { dark }).catch(() => undefined);
}

/// 从应用内「设置」进入壳的「更换服务器」页（Windows / Android）
export async function shellChangeServer(): Promise<boolean> {
  if (!currentShell()) return false;
  await shellInvoke("shell_change_server");
  return true;
}

/// Android 登录成功后请求一次系统通知权限（替代连上服务器未登录时提前弹窗）
export function shellRequestNotifications(): void {
  if (currentShell()?.platform !== "android") return;
  void shellInvoke("shell_request_notifications").catch(() => undefined);
}

/// 查询 Android 系统通知权限状态
export async function shellNotificationStatus(): Promise<{ granted: boolean } | null> {
  if (currentShell()?.platform !== "android") return null;
  try {
    const raw = await shellInvoke<{ granted?: boolean } | boolean>("shell_notification_status");
    if (typeof raw === "boolean") return { granted: raw };
    if (raw && typeof raw.granted === "boolean") return { granted: raw.granted };
    return null;
  } catch {
    return null;
  }
}

/// 跳转 Android 系统应用通知设置页
export async function shellOpenNotificationSettings(): Promise<boolean> {
  if (currentShell()?.platform !== "android") return false;
  await shellInvoke("shell_open_notification_settings");
  return true;
}

export interface ShellPushInfo {
  channel: "fcm" | "selfhost";
  token: string;
  environment?: "production" | "sandbox";
}

/// 读取 Android 壳当前的推送通道与设备令牌（Play 版为 fcm，非 GMS / 国产机为 selfhost 安装 ID）
export async function shellPushInfo(): Promise<ShellPushInfo | null> {
  if (currentShell()?.platform !== "android") return null;
  try {
    const raw = await shellInvoke<ShellPushInfo | string>("shell_push_info");
    if (!raw) return null;
    const parsed = typeof raw === "string" ? (JSON.parse(raw) as ShellPushInfo) : raw;
    if (!parsed || typeof parsed.token !== "string" || !parsed.token) return null;
    if (parsed.channel !== "fcm" && parsed.channel !== "selfhost") return null;
    return parsed;
  } catch {
    return null;
  }
}
