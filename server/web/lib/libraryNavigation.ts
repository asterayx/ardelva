import { createContext, useContext, useSyncExternalStore } from "react";
import type { MyOrgs } from "./orgs";
import { accountKey } from "./account";

export type LibraryTab = "files" | "tables" | "tags";

// Both the home page and drawer can be mounted. A folder has one preference
// across views, independent of which tab or document happens to be visible.
const fallback = new Map<string, string>();
const listeners = new Map<string, Set<() => void>>();
let native: { values:Record<string,string>; save:(key:string,value:string)=>void } | undefined;
export function setLibraryPreferences(values:Record<string,string>,save:(key:string,value:string)=>void){
  native={values,save};
  listeners.forEach(set=>set.forEach(fn=>fn()));
}
function read(key: string) {
  if(native)return native.values[key];
  if (fallback.has(key)) return fallback.get(key);
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, value: string) {
  if(native){
    native.values[key]=value;
    native.save(key,value);
  } else try {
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

const tabKey = () => native?"tab":accountKey("library.tab");
export function useLibraryTab(): LibraryTab {
  const tab = usePreference(tabKey());
  return tab === "tables" || tab === "tags" ? tab : "files";
}
export function chooseLibraryTab(tab: LibraryTab) {
  write(tabKey(), tab);
}
const folderKey = (id: string) => native?id:accountKey("library.folder." + id);
// An empty selection means personal. Store the organization id so a membership
// change can never silently switch the user to another company's tree.
// Keep the existing key when switching between compact and desktop layouts.
const libraryKey = () => accountKey("library.mobileOrg");
export function useSelectionFor(mine: MyOrgs | null | undefined) {
  const selected = usePreference(libraryKey());
  const orgs = mine?.spacesEnabled === false ? [] : mine?.orgs ?? [];
  const org = orgs.find(o => o.id === selected);
  return { orgs, org, loading: !!selected && mine === undefined, invited: !!mine?.invites.length && mine.spacesEnabled !== false };
}
export const LibrarySelection = createContext<ReturnType<typeof useSelectionFor>>({
  orgs: [], org: undefined, loading: false, invited: false,
});
export const useLibrarySelection = () => useContext(LibrarySelection);
export function chooseLibrary(org: string) {
  write(libraryKey(), org);
}
export function showPersonal(tab: LibraryTab) {
  if (!native) chooseLibrary("");
  chooseLibraryTab(tab);
}
export function newPersonalTable(navigate: (href: string) => void) {
  showPersonal("tables");
  navigate("/tables?new=1");
}
export function expandSpacePath(org: string, spaces: string[], folders: string[], tab: LibraryTab) {
  chooseLibrary(org);
  chooseLibraryTab(tab);
  let key = "library";
  for (const space of spaces) {
    key = "space/" + org + "/" + space;
    write(folderKey(key), "1");
  }
  const root = key + "/dir/";
  let path = "";
  for (const part of folders) {
    path += part + "/";
    key = root + path;
    write(folderKey(key), "1");
  }
  return key;
}

export function useLibraryFolder(id: string, initial = false) {
  const key = folderKey(id);
  const value = usePreference(key);
  return [value == null ? initial : value === "1", (open: boolean) => write(key, open ? "1" : "0")] as const;
}
