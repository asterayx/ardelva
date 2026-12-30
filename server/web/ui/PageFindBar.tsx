// Windows Tauri 壳禁用了浏览器默认快捷键（避免抢走 Ctrl+P/L/O），在普通阅读/对话页提供轻量 Ctrl+F 页内查找条
// （笔记编辑器内的 Ctrl+F 由 CodeMirror 自带搜索面板处理，不会重复触发）
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { t } from "../lib/i18n";
import { useEscape } from "./common";

type FindWindow = Window & {
  find?: (
    str?: string,
    caseSensitive?: boolean,
    backwards?: boolean,
    wrapAround?: boolean,
    wholeWord?: boolean,
    searchInFrames?: boolean,
    showDialog?: boolean,
  ) => boolean;
};

export function PageFindBar() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [missed, setMissed] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const close = useCallback(() => {
    setOpen(false);
    setMissed(false);
  }, []);

  useEscape(close, open);

  const runFind = useCallback((q: string, backwards: boolean) => {
    const term = q.trim();
    if (!term) {
      setMissed(false);
      return;
    }
    const fn = (window as FindWindow).find;
    if (typeof fn !== "function") return;
    // WebView2 / Chromium 原生 window.find：支持正向/反向循环查找并自动滚动定位高亮
    const found = fn.call(window, term, false, backwards, true, false, false, false);
    setMissed(!found);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented || e.altKey || e.shiftKey || e.metaKey || !e.ctrlKey) return;
      if (e.key !== "f" && e.key !== "F") return;
      // CodeMirror 编辑器自己处理 Ctrl+F 搜索面板
      if ((e.target as HTMLElement | null)?.closest(".cm-editor")) return;
      e.preventDefault();
      const sel = window.getSelection()?.toString().trim() ?? "";
      setOpen(true);
      if (sel && sel.length <= 80 && !sel.includes("\n")) {
        setQuery(sel);
        setMissed(false);
      }
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (!open) return null;

  return (
    <div className="page-find-bar" role="search" aria-label={t("查找页内文字")}>
      <Search size={14} className="page-find-icon" aria-hidden="true" />
      <input
        ref={inputRef}
        type="search"
        className="page-find-input"
        value={query}
        placeholder={t("查找页内文字")}
        aria-label={t("查找页内文字")}
        onChange={(e) => {
          const next = e.target.value;
          setQuery(next);
          if (!next.trim()) setMissed(false);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            runFind(query, e.shiftKey);
          }
        }}
      />
      {missed && <span className="page-find-miss" role="status">{t("未找到匹配")}</span>}
      <button type="button" className="icon-btn xs" title={t("上一个")} aria-label={t("上一个")} onClick={() => runFind(query, true)}>
        <ChevronUp size={14} />
      </button>
      <button type="button" className="icon-btn xs" title={t("下一个")} aria-label={t("下一个")} onClick={() => runFind(query, false)}>
        <ChevronDown size={14} />
      </button>
      <button type="button" className="icon-btn xs" title={t("关闭")} aria-label={t("关闭")} onClick={close}>
        <X size={14} />
      </button>
    </div>
  );
}
