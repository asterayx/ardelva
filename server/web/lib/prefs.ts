// 只存在这台浏览器上的偏好：主题、回复正文字体、编辑笔记时怎么露出 Markdown 原文
import { useSyncExternalStore } from "react";

export type ThemePref = "system" | "light" | "dark";
export type ReadingFont = "serif" | "sans";
/// 编辑笔记时露出 Markdown 标记的范围：光标所在的整行 / 只有光标碰到的那个标记
export type RevealPref = "line" | "element";

const listeners = new Set<() => void>();
const media = window.matchMedia("(prefers-color-scheme: dark)");

export const prefs = {
  get theme(): ThemePref { return (localStorage.getItem("ardelva.theme") as ThemePref) || "system"; },
  get reading(): ReadingFont { return (localStorage.getItem("ardelva.reading") as ReadingFont) || "serif"; },
  get reveal(): RevealPref { return localStorage.getItem("ardelva.reveal") === "element" ? "element" : "line"; },
  setTheme(t: ThemePref) { localStorage.setItem("ardelva.theme", t); apply(); },
  setReading(r: ReadingFont) { localStorage.setItem("ardelva.reading", r); apply(); },
  setReveal(r: RevealPref) { localStorage.setItem("ardelva.reveal", r); apply(); },
};

/// 偏好变了时通知（编辑器用它重新排版）
export function onPrefsChange(l: () => void): () => void {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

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
    () => `${prefs.theme}|${prefs.reading}|${prefs.reveal}`,
  );
}
