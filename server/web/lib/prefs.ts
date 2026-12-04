// 只存在这台浏览器上的偏好：主题、回复正文字体
import { useSyncExternalStore } from "react";

export type ThemePref = "system" | "light" | "dark";
export type ReadingFont = "serif" | "sans";

const listeners = new Set<() => void>();
const media = window.matchMedia("(prefers-color-scheme: dark)");

export const prefs = {
  get theme(): ThemePref { return (localStorage.getItem("ardelva.theme") as ThemePref) || "system"; },
  get reading(): ReadingFont { return (localStorage.getItem("ardelva.reading") as ReadingFont) || "serif"; },
  setTheme(t: ThemePref) { localStorage.setItem("ardelva.theme", t); apply(); },
  setReading(r: ReadingFont) { localStorage.setItem("ardelva.reading", r); apply(); },
};

export function apply() {
  const dark = prefs.theme === "dark" || (prefs.theme === "system" && media.matches);
  const root = document.documentElement;
  root.dataset.theme = dark ? "dark" : "light";
  root.dataset.reading = prefs.reading;
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.setAttribute("content", dark ? "#161618" : "#FBFAF7"));
  listeners.forEach((l) => l());
}
media.addEventListener("change", apply);

export function usePrefs() {
  return useSyncExternalStore(
    (l) => { listeners.add(l); return () => listeners.delete(l); },
    () => `${prefs.theme}|${prefs.reading}`,
  );
}
