/// 各标签页和账号的待保存内容彼此独立。刷新后仍能恢复，不将正文长期留在共享设备上。
let account = "";
export function setDraftAccount(userId: string) { account = userId; }
const pending = new Map<string, unknown>();

export function draftSlot<T>(kind: string, id: string, transient=false) {
  const owner = !transient && (!!account || kind.startsWith("space:"));
  const identity=account;
  const key = JSON.stringify(["ardelva.draft", account, kind, id]);
  const read = (): T | undefined => {
    if (!owner) return undefined;
    if (pending.has(key)) return pending.get(key) as T;
    try { return JSON.parse(sessionStorage.getItem(key) ?? "null") ?? undefined; }
    catch { return undefined; }
  };
  const write = (value: T | undefined) => {
    if (!owner) return;
    if (value === undefined) pending.delete(key);
    else pending.set(key, value);
    try {
      if (value === undefined) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, JSON.stringify(value));
    } catch {
      // 浏览器禁用存储或配额已满，至少在本页切换时保留。不能恢复更旧的副本。
      try { sessionStorage.removeItem(key); } catch { /* 存储不可用 */ }
    }
  };
  return { read, write, enabled: !!owner, currentAccount: () => identity === account };
}

export type NoteDraft = { content: string; baseRev: number; client?: string; manual?: boolean };
