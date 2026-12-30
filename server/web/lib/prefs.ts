// 只存在这台浏览器上的偏好：主题、回复正文字体、编辑笔记时怎么露出 Markdown 原文、打开网页时先显示什么
import { useSyncExternalStore } from "react";
import { shellTheme } from "./shell";

export type ThemePref = "system" | "light" | "dark";
export type ReadingFont = "serif" | "sans";
/// 编辑笔记时露出 Markdown 标记的范围：光标所在的整行 / 只有光标碰到的那个标记
export type RevealPref = "line" | "element";
/// 打开网页（地址是 / 时）先显示什么：今日手帐 / 上次的对话。没选过时宽屏（有侧栏）是今日手帐，手机是对话（首页输入框随手记）
export type HomePref = "journal" | "chat";

const listeners = new Set<() => void>();
const media = window.matchMedia("(prefers-color-scheme: dark)");

export const prefs = {
  get theme(): ThemePref { return (localStorage.getItem("ardelva.theme") as ThemePref) || "system"; },
  get reading(): ReadingFont { return (localStorage.getItem("ardelva.reading") as ReadingFont) || "serif"; },
  get reveal(): RevealPref { return localStorage.getItem("ardelva.reveal") === "element" ? "element" : "line"; },
  get home(): HomePref {
    const v = localStorage.getItem("ardelva.home");
    if (v === "journal" || v === "chat") return v;
    return window.matchMedia("(min-width: 821px)").matches ? "journal" : "chat";
  },
  setTheme(t: ThemePref) { localStorage.setItem("ardelva.theme", t); apply(); },
  setReading(r: ReadingFont) { localStorage.setItem("ardelva.reading", r); apply(); },
  setReveal(r: RevealPref) { localStorage.setItem("ardelva.reveal", r); apply(); },
  setHome(h: HomePref) { localStorage.setItem("ardelva.home", h); apply(); },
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
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.setAttribute("content", dark ? "#121b21" : "#FBFAF7"));
  shellTheme(dark);
  listeners.forEach((l) => l());
}
media.addEventListener("change", apply);

export function usePrefs() {
  return useSyncExternalStore(
    (l) => { listeners.add(l); return () => listeners.delete(l); },
    () => `${prefs.theme}|${prefs.reading}|${prefs.reveal}|${prefs.home}`,
  );
}
