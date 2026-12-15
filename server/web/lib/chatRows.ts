import type { ChatMessage } from "../../src/protocol";

export type ChatRow =
  | { kind: "message"; message: ChatMessage }
  | { kind: "process"; id: string; steps: ChatMessage[] };

/// 每次用户发言只放一个过程入口。工具产物仍按原来的位置展示。
export function chatRows(messages: ChatMessage[]) {
  const rows: ChatRow[] = [];
  let process: Extract<ChatRow, { kind: "process" }> | undefined;
  for (const m of messages) {
    if (m.role === "user") process = undefined;
    if (!m.isNote && (m.role === "tool" || (m.role === "assistant" && (m.reasoning || m.toolCalls.length)))) {
      if (!process) {
        process = { kind: "process", id: m.id, steps: [] };
        rows.push(process);
      }
      process.steps.push(m);
    }
    if (m.role === "user" || m.isNote || m.files?.length || m.createdTable ||
        (m.role === "assistant" && (m.text || m.isError))) {
      rows.push({ kind: "message", message: m });
    }
  }
  return { rows, currentProcess: process?.id };
}
