import type { SpaceData, FolderIndex, SpaceOverview, SpaceSearchStats } from "../../src/org/spaceTypes";
import { api, auth } from "./api";
import { t } from "./i18n";

export type Page = SpaceData & { overview?: SpaceOverview; search?: SpaceSearchStats; revision:number; itemCursor: string; more: boolean; unchanged: boolean };
export type FolderCacheScope = { actor?: string; role?: string; version?: number };

const MAX_CACHED_FOLDERS = 16;
const folderCache = new Map<string, { page: Page; actor: string; role: string; version: number }>();

function resolveActor(scope?: FolderCacheScope) {
  return scope?.actor ?? (auth.userId || undefined);
}

function matchesScope(
  entry: { actor: string; role: string; version: number },
  scope?: FolderCacheScope,
) {
  const actor = resolveActor(scope);
  if (actor && entry.actor !== actor) return false;
  if (scope?.role && entry.role !== scope.role) return false;
  if (scope?.version !== undefined && entry.version !== scope.version) return false;
  return true;
}

export function cachedFolder(base: string, scope?: FolderCacheScope): Page | undefined {
  const entry = folderCache.get(base);
  if (!entry) return undefined;
  if (!matchesScope(entry, scope)) {
    const actor = resolveActor(scope);
    if (actor && entry.actor !== actor) {
      for (const [key, item] of folderCache) {
        if (item.actor !== actor) folderCache.delete(key);
      }
    } else {
      folderCache.delete(base);
    }
    return undefined;
  }
  return entry.page;
}

export function rememberFolder(base: string, page?: Page) {
  folderCache.delete(base);
  if (!page || page.overview) return;
  for (const [key, entry] of folderCache) {
    if (entry.actor !== page.actor) folderCache.delete(key);
  }
  folderCache.set(base, { page, actor: page.actor, role: page.role, version: page.version });
  while (folderCache.size > MAX_CACHED_FOLDERS) {
    const oldest = folderCache.keys().next().value;
    if (oldest !== undefined) folderCache.delete(oldest);
  }
}

export function clearFolderCache(base?: string) {
  if (base) folderCache.delete(base);
  else folderCache.clear();
}

export async function readFolder(
  base: string,
  signal: AbortSignal,
  prev?: Page,
  overview = false,
  onProgress?: (page: Page) => void,
  scope?: FolderCacheScope,
  includeSearch = false,
) {
  // A preview is never a reusable directory, even when its revision matches.
  let prior = prev?.overview ? undefined : prev;
  if (prior && !matchesScope({ actor: prior.actor, role: prior.role, version: prior.version }, scope)) {
    prior = undefined;
  }
  if (!overview && !prior) prior = cachedFolder(base, scope);
  const read = (query: string) => api<Page>("GET", base + "?page=1&batch=1" + (query ? "&" + query : ""), undefined, { signal });

  try {
    const searchParam = includeSearch
      ? prior?.search && !prior.search.pending
        ? "search=changed"
        : "search=1"
      : "";
    const firstQuery = overview
      ? "overview=1"
      : [prior ? "since=" + encodeURIComponent(prior.itemCursor) : "", searchParam]
          .filter(Boolean)
          .join("&");
    let page = await read(firstQuery);
    if (page.unchanged && prior && prior.itemCursor === page.itemCursor) {
      page = { ...page, items: prior.items, search: page.search ?? prior.search };
    }
    if (page.more && !signal.aborted) onProgress?.({ ...page, items: [...page.items] });
    // Never combine pages from different permission or content revisions.
    for (let retries = 0; page.more; ) {
      const next = await read("start=" + page.items.length);
      if (next.itemCursor !== page.itemCursor) {
        if (++retries > 2) throw new Error(t("空间内容已更新，请刷新重试"));
        page = await read(includeSearch ? "search=1" : "");
      } else {
        page.items.push(...next.items);
        page.more = next.more;
      }
      if (!signal.aborted) onProgress?.({ ...page, items: [...page.items] });
    }
    if (!overview && !signal.aborted) rememberFolder(base, page);
    return page;
  } catch (e) {
    if (!signal.aborted && !overview) folderCache.delete(base);
    throw e;
  }
}

export async function readIndex(base: string) {
  type Part = FolderIndex & { itemCursor: string; more: boolean };
  const read = (offset: number) => api<Part>("GET", base + "/index?page=1&start=" + offset);
  const result = await read(0);
  while (result.more) {
    const next = await read(result.pages.length);
    if (next.itemCursor !== result.itemCursor || (next.more && !next.pages.length))
      throw Error(t("空间内容已更新，请刷新重试"));
    result.pages.push(...next.pages);
    for (const task of next.tasks) result.tasks.push(task);
    result.more = next.more;
  }
  return result;
}
