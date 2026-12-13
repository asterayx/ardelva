import { useSyncExternalStore } from "react";
import { accountKey } from "./account";

export type LibraryTab = "files" | "tables" | "tags";

// Both the home page and drawer can be mounted. A folder has one preference
// across views, independent of which tab or document happens to be visible.
const fallback = new Map<string, string>();
const listeners = new Map<string, Set<() => void>>();
function read(key: string) {
  if (fallback.has(key)) return fallback.get(key);
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
    fallback.delete(key);
  } catch {
    fallback.set(key, value);
  }
  listeners.get(key)?.forEach((fn) => fn());
}
function usePreference(key: string) {
  return useSyncExternalStore(
    (fn) => {
      const set = listeners.get(key) ?? new Set();
      listeners.set(key, set);
      set.add(fn);
      return () => {
        set.delete(fn);
        if (!set.size) listeners.delete(key);
      };
    },
    () => read(key),
  );
}

const tabKey = () => accountKey("library.tab");
export function useLibraryTab(): LibraryTab {
  const tab = usePreference(tabKey());
  return tab === "tables" || tab === "tags" ? tab : "files";
}
export function chooseLibraryTab(tab: LibraryTab) {
  write(tabKey(), tab);
}
const folderKey = (id: string) => accountKey("library.folder." + id);
export function showPersonal(tab: LibraryTab) {
  chooseLibraryTab(tab);
  write(folderKey("personal"), "1");
}
export function useLibraryFolder(id: string, initial = false) {
  const key = folderKey(id);
  const value = usePreference(key);
  return [value == null ? initial : value === "1", (open: boolean) => write(key, open ? "1" : "0")] as const;
}
