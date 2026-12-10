// App 壳（Windows、Android）能执行的设备工具（剪贴板、本地通知、打开链接）：在 WebSocket hello 里上报，
// 服务器选中这台设备时自动执行（需要确认的在对话里的卡片上点「在此设备执行」）。
// 说明和参数以服务器的 STANDARD_DEVICE_TOOLS 为准，这里只上报名字。浏览器里不上报任何工具。
import type { ClientToolSpec, PendingCall } from "../../src/protocol";
import { shell, shellInvoke } from "./shell";

/// 工具名 → 对应的内置工具开关 id（settings.disabledBuiltins，和 iOS 的 BuiltinTools 一致）
const TOOLS: Record<string, { builtin: string; sideEffect: boolean; requiresApproval: boolean }> = {
  schedule_notification: { builtin: "notify", sideEffect: true, requiresApproval: false },
  clipboard_read: { builtin: "clipboard", sideEffect: false, requiresApproval: false },
  clipboard_write: { builtin: "clipboard", sideEffect: true, requiresApproval: false },
  open_url: { builtin: "open_url", sideEffect: true, requiresApproval: true },
};

const DISABLED_KEY = "ardelva.shell.disabledBuiltins";
let disabled = new Set<string>(readDisabled());

function readDisabled(): string[] {
  try { const v = JSON.parse(localStorage.getItem(DISABLED_KEY) ?? "[]"); return Array.isArray(v) ? v.map(String) : []; } catch { return []; }
}

/// 这台设备现在能执行的工具（hello / device 消息里上报）
export function shellToolSpecs(): ClientToolSpec[] {
  if (!shell) return [];
  return Object.entries(TOOLS)
    .filter(([, v]) => !disabled.has(v.builtin))
    .map(([name, v]) => ({ name, description: "", schema: { type: "object", properties: {} }, sideEffect: v.sideEffect, requiresApproval: v.requiresApproval }));
}

/// 账号配置里的内置工具开关变了：记下来，返回上报的工具是否有变化
export function setDisabledBuiltins(list: string[]): boolean {
  const next = new Set(list);
  const changed = Object.values(TOOLS).some((v) => disabled.has(v.builtin) !== next.has(v.builtin));
  disabled = next;
  localStorage.setItem(DISABLED_KEY, JSON.stringify([...next]));
  return changed;
}

export function shellExecutable(name: string): boolean {
  return !!shell && name in TOOLS && !disabled.has(TOOLS[name].builtin);
}

/// 服务器交给这台设备、不需要确认、壳能执行的调用
export function autoRunnable(p: PendingCall, sessionId: string | null): boolean {
  return p.kind === "client_tool" && !p.confirm && !!sessionId && p.deviceId === sessionId && shellExecutable(p.name);
}

/// 交给壳执行，返回给模型的结果文字
export async function runShellTool(name: string, args: string): Promise<string> {
  const out = await shellInvoke<string>("shell_device_tool", { name, arguments: args || "{}" });
  return out ?? "";
}
