// 助理写进笔记前的改动预览：在写入的位置旁边按段显示改动（红删绿加），接受后作为一次编辑写进编辑器（⌘Z 可以撤销）。
// 内容来自右边的助理侧栏（点 ✨ 时记下的选区或光标），要调整就回侧栏接着说。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { EditorView } from "@codemirror/view";
import { Check, MessageSquare, Sparkles, X } from "lucide-react";
import { blockDiff, compactDiff, lineDiff } from "../../lib/linediff";
import { Markdown } from "../../markdown/Markdown";
import { computeTablesInMarkdown } from "../../../src/notes/formula";
import { t } from "../../lib/i18n";

export interface ChangeRequest {
  id: number;
  view: EditorView;
  /// 打开时的全文和改好的全文
  before: string;
  after: string;
  /// 改动的位置（放预览框用）
  from: number;
  to: number;
  summary: string;
}

export function ChangePreview({ req, onClose, onAdjust }: { req: ChangeRequest; onClose: (accepted: boolean) => void; onAdjust?: () => void }) {
  const { view } = req;
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);

  // 放在改动位置下面；下面放不下就放上面
  useLayoutEffect(() => {
    const place = () => {
      const c = view.coordsAtPos(req.to) ?? view.coordsAtPos(req.from);
      const w = Math.min(560, window.innerWidth - 24);
      const h = box.current?.offsetHeight ?? 160;
      if (!c) { setPos({ left: (window.innerWidth - w) / 2, top: 80 }); return; }
      const left = Math.max(12, Math.min(window.innerWidth - w - 12, c.left - 40));
      let top = c.bottom + 8;
      if (top + h > window.innerHeight - 12) top = Math.max(12, (view.coordsAtPos(req.from)?.top ?? c.top) - h - 8);
      setPos({ left, top });
    };
    view.dispatch({ scrollIntoView: true, selection: { anchor: req.from, head: req.to } });
    place();
    const scroller = view.scrollDOM.closest(".notes-scroll") ?? window;
    scroller.addEventListener("scroll", place, { passive: true });
    window.addEventListener("resize", place);
    return () => { scroller.removeEventListener("scroll", place); window.removeEventListener("resize", place); };
  }, [view, req]);

  const close = () => { onClose(false); view.focus(); };

  const accept = () => {
    const cur = view.state.doc.toString();
    if (cur !== req.before) { setError(t("笔记在这期间变了，请回侧栏再写一次")); return; }
    const next = req.after;
    let a = 0;
    while (a < cur.length && a < next.length && cur[a] === next[a]) a++;
    let b = 0;
    while (b < cur.length - a && b < next.length - a && cur[cur.length - 1 - b] === next[next.length - 1 - b]) b++;
    const insert = next.slice(a, next.length - b);
    // 选中改过的部分：一眼看到改了哪里，接着在侧栏说「再短一点」也是改这一段
    view.dispatch({
      changes: { from: a, to: cur.length - b, insert },
      selection: { anchor: a, head: a + insert.length },
      scrollIntoView: true, userEvent: "input.ai",
    });
    onClose(true);
    view.focus();
  };

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); close(); }
      else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); accept(); }
    };
    window.addEventListener("keydown", k, true);
    return () => window.removeEventListener("keydown", k, true);
  });

  const [mode, setMode] = useState<"render" | "source">(() => localStorage.getItem("ardelva.aiEditView") === "source" ? "source" : "render");
  const switchView = (v: "render" | "source") => { setMode(v); localStorage.setItem("ardelva.aiEditView", v); };
  const diff = useMemo(() => mode === "source" ? compactDiff(lineDiff(req.before, req.after)) : blockDiff(req.before, req.after), [req, mode]);

  return createPortal(
    <div ref={box} className="ai-edit" style={pos ? { left: pos.left, top: pos.top } : { visibility: "hidden" }} role="dialog" aria-label={t("确认助理的修改")}>
      <div className="ai-edit-head">
        <Sparkles size={14} />
        <span>{req.summary}</span>
        <button className="icon-btn sm" aria-label={t("关闭")} onClick={close}><X size={14} /></button>
      </div>
      <div className="ai-edit-bar">
        <span className="ai-edit-summary">{t("确认后写进笔记，⌘Z 可以撤销")}</span>
        <div className="seg">
          <button className={mode === "render" ? "on" : ""} onClick={() => switchView("render")}>{t("效果")}</button>
          <button className={mode === "source" ? "on" : ""} onClick={() => switchView("source")}>{t("源码")}</button>
        </div>
      </div>
      {mode === "render" ? (
        <div className="ai-diff ai-render">
          {diff.map((d, i) => d.kind === "skip"
            ? <div key={i} className="ai-diff-skip">⋯ {t("{n} 段没变", { n: d.count })}</div>
            : <div key={i} className={`ai-block ${d.kind}`}>
                {d.kind !== "same" && <span className="ai-block-tag">{d.kind === "add" ? t("新") : t("删")}</span>}
                <Markdown text={renderable(d.text)} />
              </div>)}
        </div>
      ) : (
        <div className="ai-diff">
          {diff.map((d, i) => d.kind === "skip"
            ? <div key={i} className="ai-diff-skip">⋯ {t("{n} 行没变", { n: d.count })}</div>
            : <div key={i} className={`ai-diff-line ${d.kind}`}><span>{d.kind === "add" ? "+" : d.kind === "del" ? "−" : " "}</span>{d.text || " "}</div>)}
        </div>
      )}
      {error && <div className="ai-edit-error">{error}</div>}
      <div className="ai-edit-chips">
        {onAdjust && <button className="btn ghost sm" onClick={() => { onClose(false); onAdjust(); }} title={t("回侧栏告诉助理怎么改")}><MessageSquare size={13} />{t("接着调整")}</button>}
        <span className="grow" />
        <button className="btn ghost sm" onClick={close}>{t("放弃")}</button>
        <button className="btn primary sm" onClick={accept} title="⌘↩"><Check size={13} />{t("接受")}</button>
      </div>
    </div>,
    document.body,
  );
}

/// 预览用：公式表格算出结果，[[双链]] 显示成文字，开头的属性显示成代码块
function renderable(block: string): string {
  if (/^---\n[\s\S]*\n---$/.test(block)) return "```yaml\n" + block.slice(4, -4) + "\n```";
  return computeTablesInMarkdown(block)
    .replace(/!?\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
    .replace(/!?\[\[([^\]]+)\]\]/g, "$1");
}
