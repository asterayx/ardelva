import { isMarkdown } from "../src/notes/paths";
import type { SyncEntry, SyncFile } from "./sync";

const byPath = (a: { path: string }, b: { path: string }) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
const identity = (kind: string, hash: string) => kind + ":" + hash;

/// 计数与执行必须使用同一份配对。一个新文件至多对应一次改名。
export function planChanges(entries: SyncEntry[], local: Map<string, SyncFile>, hashes: Map<string, string>) {
  // A stable ID changing at the same path is a delete + create. Preserve
  // exact spelling here so case-only moves also reach the server.
  const known = new Map(entries.map(e => [e.path,e.id]));
  const missing = entries.filter(e => {
    const f=local.get(e.path);
    return !f || (!!f.id && f.id!==e.id);
  }).sort(byPath);
  const fresh = [...local.values()].filter(f => !known.has(f.path) ||
    (!!f.id && known.get(f.path)!==f.id)).sort(byPath);
  const candidates = new Map<string, SyncFile[]>();
  for (const f of [...fresh].reverse()) {
    const hash = hashes.get(f.path);
    if (!hash || f.dir || f.id) continue;
    const key = identity(isMarkdown(f.path) ? "md" : "file", hash);
    if (!candidates.has(key)) candidates.set(key, []);
    candidates.get(key)!.push(f);
  }
  const moves = new Map<SyncEntry, string>();
  const used = new Set<string>();
  const identified = new Map(fresh.filter(f => f.id).map(f => [f.id,f]));
  for (const e of missing) {
    // The browser keeps stable ids, including across rename + edit in one sync window.
    const match = e.kind === "dir" ? undefined : identified.get(e.id) ?? candidates.get(identity(e.kind, e.hash))?.pop();
    if (match) {
      moves.set(e, match.path);
      used.add(match.path);
    }
  }

  // 所有已跟踪的子文件按原相对路径一起移动时，直接移动目录，保留目录图标和子项 ID。
  // 其余情况先移动文件，最后自底向上删除空目录。
  // 以祖先路径建索引，避免每个消失的目录都扫描整个清单。
  const descendants = new Map<string, SyncEntry[]>();
  for (const e of missing) {
    for (let end = e.path.indexOf("/"); end >= 0; end = e.path.indexOf("/", end + 1)) {
      const dir = e.path.slice(0, end);
      if (!descendants.has(dir)) descendants.set(dir, []);
      descendants.get(dir)!.push(e);
    }
  }
  const covered = new Set<SyncEntry>();
  const folders = new Set(fresh.filter(f => f.dir).map(f => f.path));
  for (const dir of missing) {
    if (dir.kind !== "dir" || covered.has(dir)) continue;
    const children = descendants.get(dir.path) ?? [];
    const first = children.find(e => moves.has(e));
    const to = identified.get(dir.id)?.path ?? (first ? moves.get(first)!.slice(0, dir.path.length-first.path.length) : null);
    if (!to) continue;
    if (!folders.has(to) || used.has(to)) continue;
    const target = (e: SyncEntry) => to + e.path.slice(dir.path.length);
    if (!children.every(e => e.kind === "dir" ? folders.has(target(e)) : moves.get(e) === target(e))) continue;
    moves.set(dir, to);
    used.add(to);
    for (const e of children) {
      covered.add(e);
      used.add(target(e));
      moves.delete(e);
    }
  }
  const removals = missing.filter(e => !moves.has(e) && !covered.has(e))
    .sort((a, b) => Number(a.kind === "dir") - Number(b.kind === "dir") || b.path.length - a.path.length);
  return { moves, removals, newFiles: fresh.filter(f => !used.has(f.path)) };
}
