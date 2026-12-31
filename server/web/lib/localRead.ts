// 本机只读工具必须由发起请求的知识库执行，包括手动确认和断线重连。
const names = new Set(["note_list", "note_search", "note_read", "table_list", "table_query"]);
export const isLocalReadTool = (name: string) => names.has(name);

export function localReadMode(name: string, library: string | undefined, current: string | undefined, confirm = false) {
  if (!library || library !== current || !isLocalReadTool(name)) return null;
  return confirm ? "confirm" : "auto";
}
