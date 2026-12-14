import { existsIn, FOLDER_NAMES, localName } from "../../src/notes/lang";
import { lang, t } from "./i18n";
import { safeFileName, useNotes } from "./notes";

export function newNotePath(dir: string, title: string) {
  const existing = new Set(Object.values(useNotes.getState().notes).map(n => n.path.toLowerCase()));
  const stem = (dir ? dir + "/" : "") + safeFileName(title || t("未命名"));
  let path = stem + ".md";
  for (let i = 2; existing.has(path.toLowerCase()); i++) path = stem + " " + i + ".md";
  return path;
}

export function isInspiration(path: string) {
  return Object.values(FOLDER_NAMES).some(names => path.startsWith(names.inspiration + "/"));
}

export function inspirationPath(now = new Date()) {
  const paths = Object.values(useNotes.getState().notes).map(n => n.path);
  const folder = localName("inspiration", lang, existsIn(paths));
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(pad).join("-");
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(pad).join("-");
  return newNotePath(folder, date + " " + time);
}
