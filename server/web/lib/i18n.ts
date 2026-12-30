// 界面语言：中文（源语言）/ English。
// - 写法：界面文字照常写中文，包一层 t("中文")；英文在 web/i18n/en/*.ts 里按中文原文查（没有翻译时显示中文）。
// - 变量：t("已导入 {n} 个技能", { n: 3 })；英文里 {n:skill:skills} 按数量选单复数。
// - 带链接、加粗等元素的句子用 tx("先 {link} 再继续", { link: <a …/> })，返回 ReactNode。
// - 只包界面文字。笔记里的数据（文件夹名、页面类型、属性名、标题「## 随心聊」这类）不要包，按服务器给的为准。
// 语言属于账号（settings.language，各设备同步）；没登录或没设置时按浏览器语言。切换时整页重新载入。
import { Fragment, createElement, type ReactNode } from "react";

export type Lang = "zh" | "en";
const KEY = "ardelva.lang";

function detect(): Lang {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved === "zh" || saved === "en") return saved;
  } catch { /* 隐私模式 */ }
  const nav = typeof navigator !== "undefined" ? (navigator.languages?.[0] ?? navigator.language ?? "") : "";
  return /^zh\b/i.test(nav) || !nav ? "zh" : "en";
}

export const lang: Lang = detect();
if (typeof document !== "undefined") document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";

let enDict: Record<string, string> = {};
let enLoading: Promise<void> | null = null;

/// 按需加载英文词典：中文环境完全跳过 286 KB 词典下载；英文环境在入口导入业务模块前 await 一次，确保模块顶层 t() 也命中英文
export function initI18n(): Promise<void> {
  if (lang === "zh") return Promise.resolve();
  return (enLoading ??= import("../i18n/en").then((m) => { enDict = m.en; }, () => { enLoading = null; }));
}

/// 日期、数字格式用的 locale
export const locale = lang === "zh" ? "zh-CN" : "en-US";

/// 账号里的语言和这台浏览器不一样时，记下来并重新载入（返回是否要重新载入）
export function adoptLanguage(l: unknown): boolean {
  if ((l !== "zh" && l !== "en") || l === lang) return false;
  try { localStorage.setItem(KEY, l); } catch { /* 隐私模式 */ }
  location.reload();
  return true;
}

/// 只改这台浏览器（账号里的设置由调用方另外保存）
export function setLocalLanguage(l: Lang) {
  try { localStorage.setItem(KEY, l); } catch { /* 隐私模式 */ }
}

type Vars = Record<string, string | number>;

function fill(s: string, vars?: Vars): string {
  if (!vars) return s;
  return s.replace(/\{(\w+)(?::([^:{}]*):([^{}]*))?\}/g, (m, k: string, one?: string, many?: string) => {
    if (!(k in vars)) return m;
    const v = vars[k];
    if (one !== undefined) return Number(v) === 1 ? one : (many ?? one);
    return String(v);
  });
}

/// 界面文字
export function t(zh: string, vars?: Vars): string {
  if (lang === "zh") return keys(fill(zh.replace(/\{(\w+):[^:{}]*:[^{}]*\}/g, "{$1}"), vars));
  return keys(fill(enDict[zh] ?? zh, vars));
}

const apple = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);

/// 文字里的快捷键按 Mac 写（⌘J、⇧⌘Z、⌥N）；Windows、Linux 上换成 Ctrl+J、Ctrl+Shift+Z、Alt+N（处理快捷键的代码本来就同时认 ⌘ 和 Ctrl）
export function keys(s: string): string {
  if (apple || !/[⌘⌥⇧]/.test(s)) return s;
  return s
    .replace(/⌘\/Ctrl ?\+ ?/g, "Ctrl+")
    .replace(/⌘\/Ctrl/g, "Ctrl")
    .replace(/⌘Z \/ Ctrl\+Z/g, "Ctrl+Z")
    .replace(/⇧⌘/g, "Ctrl+Shift+")
    .replace(/⌘↩/g, "Ctrl+Enter")
    .replace(/⌥(?=[-\s])/g, "Alt")
    .replace(/⌘/g, "Ctrl+")
    .replace(/⌥/g, "Alt+")
    .replace(/⇧/g, "Shift+");
}

/// 句子里夹着元素：占位符 {name} 换成 parts[name]
export function tx(zh: string, parts: Record<string, ReactNode>): ReactNode {
  const s = keys(lang === "zh" ? zh : (enDict[zh] ?? zh));
  const out: ReactNode[] = [];
  let last = 0, i = 0;
  for (const m of s.matchAll(/\{(\w+)\}/g)) {
    if (!(m[1] in parts)) continue;
    out.push(s.slice(last, m.index), createElement(Fragment, { key: i++ }, parts[m[1]]));
    last = m.index! + m[0].length;
  }
  out.push(s.slice(last));
  return createElement(Fragment, null, ...out);
}
