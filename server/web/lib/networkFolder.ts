import type { SpaceData, FolderIndex, SpaceOverview, SpaceSearchStats } from "../../src/org/spaceTypes";
import { api } from "./api";
import { t } from "./i18n";

export type Page = SpaceData & { overview?: SpaceOverview; search?: SpaceSearchStats; revision:number; itemCursor: string; more: boolean; unchanged: boolean };
export async function readFolder(base: string, signal: AbortSignal, prev?: Page, overview = false) {
  // A preview is never a reusable directory, even when its revision matches.
  if(prev?.overview)prev=undefined;
  const read = (query: string) => api<Page>("GET", base + "?page=1&batch=1&" + query, undefined, { signal });

  let page = await read(overview ? "overview=1" : prev ? "since=" + encodeURIComponent(prev.itemCursor) : "");
  if (page.unchanged && prev && prev.itemCursor === page.itemCursor) page.items = prev.items;
  // Never combine pages from different permission or content revisions.
  for (let retries = 0; page.more; ) {
    const next = await read("start=" + page.items.length);
    if (next.itemCursor !== page.itemCursor) {
      if (++retries > 2) throw new Error(t("空间内容已更新，请刷新重试"));
      page = await read("");
    } else {
      page.items.push(...next.items);
      page.more = next.more;
    }
  }

  return page;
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
