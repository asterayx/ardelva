import { type ReactNode, type RefObject, useEffect, useState } from "react";
import { BookOpen, CloudCheck, ListTree, Pencil } from "lucide-react";
import { t } from "../../lib/i18n";
import { copyDocument, fullSelection } from "./documentCopy";
import { bodyRange, readingSelect } from "./readingSelect";
import type { EditorHandle, SaveState } from "./NoteEditor";

export function NotePage({
  active = true,
  outline,
  header,
  agent,
  agentVisible = true,
  children,
}: {
  active?: boolean;
  outline?: boolean;
  header: ReactNode;
  agent?: ReactNode;
  agentVisible?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={`notes ${active ? "has-note" : ""} ${outline ? "with-outline" : ""} ${agent && agentVisible ? "with-agent" : ""}`}
    >
      <div className="notes-main">
        {header}
        {children}
      </div>
      {agent}
    </div>
  );
}

export function NoteControls({
  reading,
  toggleMode,
  toggleOutline,
}: {
  reading: boolean;
  toggleMode?: () => void;
  toggleOutline: () => void;
}) {
  return (
    <>
      {toggleMode && (
        <button
          className={`icon-btn ${reading ? "on" : ""}`}
          title={reading ? t("编辑") : t("阅读")}
          aria-label={reading ? t("编辑") : t("阅读")}
          aria-pressed={reading}
          onClick={toggleMode}
        >
          {reading ? <Pencil size={16} /> : <BookOpen size={16} />}
        </button>
      )}
      <button className="icon-btn" title={t("大纲")} aria-label={t("大纲")} onClick={toggleOutline}>
        <ListTree size={16} />
      </button>
    </>
  );
}

const OUTLINE_KEY = "ardelva.notes.outline";
export function useNoteLayout(editor: RefObject<EditorHandle | null>, active = true) {
  const [showOutline, setShowOutline] = useState(() => localStorage.getItem(OUTLINE_KEY) !== "0");
  useEffect(() => {
    if (!active) return;
    const off = readingSelect(() => editor.current?.view ?? null);
    // 只读时编辑器拿不到焦点：⌘A 选正文，⌘C 自己复制选中的部分
    const onKey = (e: KeyboardEvent) => {
      const view = editor.current?.view;
      const key = e.key.toLowerCase();
      if (!view || !view.state.readOnly || !(e.metaKey || e.ctrlKey) || (key !== "c" && key !== "a")) return;
      const active = document.activeElement as HTMLElement | null;
      if (
        (active && /^(INPUT|TEXTAREA)$/.test(active.tagName)) ||
        (active?.isContentEditable && !view.dom.contains(active))
      )
        return;
      if (key === "a") {
        e.preventDefault();
        const r = bodyRange(view);
        view.dispatch({ selection: { anchor: r.from, head: r.to } });
        return;
      }
      const r = view.state.selection.main;
      if (r.empty) return;
      e.preventDefault();
      const src=editor.current?.copySource;
      const text=view.state.sliceDoc(r.from,r.to);
      if (src && fullSelection(view)) void copyDocument(text,src);
      else void navigator.clipboard.writeText(text);
    };
    document.addEventListener("keydown", onKey);
    return () => {
      off();
      document.removeEventListener("keydown", onKey);
    };
  }, [active, editor]);
  const [outlinePop, setOutlinePop] = useState(false);
  /// side：右侧放得下大纲栏（助理面板开着时那里让给了助理）
  const toggleOutline = (side = true) => {
    // 宽屏切换右侧栏；窄屏、或右侧让给了助理面板时弹出（否则点了没有任何反应）
    if (!side || window.matchMedia("(max-width: 1180px)").matches) {
      setOutlinePop((v) => !v);
      return;
    }
    setShowOutline((v) => {
      localStorage.setItem(OUTLINE_KEY, v ? "0" : "1");
      return !v;
    });
  };

  return { showOutline, outlinePop, setOutlinePop, toggleOutline };
}
export function SaveBadge({
  state,
  local = false,
}: {
  local?: boolean;
  state: { s: SaveState; msg?: string };
}) {
  const text = {
    saved: local ? t("已存至本机") : t("已同步"),
    dirty: t("编辑中"),
    saving: t("正在保存…"),
    error: t("未保存"),
  }[state.s];
  return (
    <span className={`save-badge ${state.s}`} role="status" title={state.msg || text}>
      {state.s === "saved" && <CloudCheck size={15} aria-hidden="true" />}
      <span>{text}</span>
    </span>
  );
}
