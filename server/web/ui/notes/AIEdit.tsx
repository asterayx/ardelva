// 笔记里的 AI 指令编辑：选中文字或把光标放在某处，⌘J（或单独一行写「@ai 指令」回车）输入指令，
// 服务器返回改好的全文，这里按行显示改动，接受后作为一次编辑写进编辑器（⌘Z 可以撤销）。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { EditorView } from "@codemirror/view";
import { Check, Loader2, RotateCcw, Sparkles, X } from "lucide-react";
import { API } from "../../lib/api";
import { blockDiff, compactDiff, lineDiff } from "../../lib/linediff";
import { Markdown } from "../../markdown/Markdown";
import { computeTablesInMarkdown } from "../../../src/notes/formula";
import { errorText } from "../common";

export interface AIEditRequest {
  id: number;
  view: EditorView;
  path: string;
  /// 直接执行的指令（「@ai …」回车时）
  instruction?: string;
}

type Phase =
  | { k: "input" }
  | { k: "running"; chars: number }
  | { k: "result"; content: string; summary: string; failed: string[] }
  | { k: "error"; msg: string };

const SEL_CHIPS = ["润色", "改得更简洁", "翻译成英文", "整理成列表", "变成表格", "修正错别字"];
const CURSOR_CHIPS = ["续写一段", "插入一个表格", "总结全文放在这里", "列出待办事项"];

export function AIEditPanel({ req, onClose }: { req: AIEditRequest; onClose: () => void }) {
  const { view } = req;
  // 打开时的内容和选区；接受时笔记要还是这个样子
  const snap = useMemo(() => {
    const sel = view.state.selection.main;
    return { content: view.state.doc.toString(), from: sel.from, to: sel.to };
  }, [view]);
  const [text, setText] = useState(req.instruction ?? "");
  const [phase, setPhase] = useState<Phase>({ k: "input" });
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const abort = useRef<AbortController | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const selected = snap.to - snap.from;

  // 放在选区（光标）下面；下面放不下就放上面
  useLayoutEffect(() => {
    const place = () => {
      const c = view.coordsAtPos(snap.to) ?? view.coordsAtPos(snap.from);
      const w = Math.min(560, window.innerWidth - 24);
      const h = box.current?.offsetHeight ?? 160;
      if (!c) { setPos({ left: (window.innerWidth - w) / 2, top: 80 }); return; }
      const left = Math.max(12, Math.min(window.innerWidth - w - 12, c.left - 40));
      let top = c.bottom + 8;
      if (top + h > window.innerHeight - 12) top = Math.max(12, (view.coordsAtPos(snap.from)?.top ?? c.top) - h - 8);
      setPos({ left, top });
    };
    place();
    const scroller = view.scrollDOM.closest(".notes-scroll") ?? window;
    scroller.addEventListener("scroll", place, { passive: true });
    window.addEventListener("resize", place);
    return () => { scroller.removeEventListener("scroll", place); window.removeEventListener("resize", place); };
  }, [view, snap, phase.k]);

  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => { if (req.instruction) void run(req.instruction); else input.current?.focus(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const close = () => { abort.current?.abort(); onClose(); view.focus(); };

  const run = async (instruction: string) => {
    if (!instruction.trim()) return;
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    setPhase({ k: "running", chars: 0 });
    let chars = 0;
    try {
      const r = await API.noteEdit({ content: snap.content, instruction, from: snap.from, to: snap.to, path: req.path }, {
        signal: ac.signal,
        onDelta: (d) => { chars += d.length; setPhase({ k: "running", chars }); },
      });
      if (ac.signal.aborted) return;
      if (r.content === snap.content) setPhase({ k: "error", msg: r.summary ? `没有改动：${r.summary}` : "没有改动" });
      else setPhase({ k: "result", ...r });
    } catch (e) {
      if (!ac.signal.aborted) setPhase({ k: "error", msg: errorText(e) });
    }
  };

  const accept = () => {
    if (phase.k !== "result") return;
    const cur = view.state.doc.toString();
    if (cur !== snap.content) { setPhase({ k: "error", msg: "笔记在 AI 修改期间变了，请重新生成" }); return; }
    const next = phase.content;
    let a = 0;
    while (a < cur.length && a < next.length && cur[a] === next[a]) a++;
    let b = 0;
    while (b < cur.length - a && b < next.length - a && cur[cur.length - 1 - b] === next[next.length - 1 - b]) b++;
    const insert = next.slice(a, next.length - b);
    // 选中改过的部分，一眼看到改了哪里
    view.dispatch({
      changes: { from: a, to: cur.length - b, insert },
      selection: { anchor: a, head: a + insert.length },
      scrollIntoView: true, userEvent: "input.ai",
    });
    onClose();
    view.focus();
  };

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); close(); }
      else if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && phase.k === "result") { e.preventDefault(); accept(); }
    };
    window.addEventListener("keydown", k, true);
    return () => window.removeEventListener("keydown", k, true);
  });

  const [mode, setMode] = useState<"render" | "source">(() => localStorage.getItem("ardelva.aiEditView") === "source" ? "source" : "render");
  const switchView = (v: "render" | "source") => { setMode(v); localStorage.setItem("ardelva.aiEditView", v); };
  const diff = useMemo(() => phase.k !== "result" ? []
    : mode === "source" ? compactDiff(lineDiff(snap.content, phase.content)) : blockDiff(snap.content, phase.content), [phase, snap.content, mode]);
  const chips = selected ? SEL_CHIPS : CURSOR_CHIPS;

  return createPortal(
    <div ref={box} className="ai-edit" style={pos ? { left: pos.left, top: pos.top } : { visibility: "hidden" }} role="dialog" aria-label="AI 编辑">
      <div className="ai-edit-head">
        <Sparkles size={14} />
        <span>{selected ? `修改选中的 ${selected} 个字` : "在光标处添加或修改"}</span>
        <button className="icon-btn sm" aria-label="关闭" onClick={close}><X size={14} /></button>
      </div>
      {(phase.k === "input" || phase.k === "error") && (
        <>
          <textarea ref={input} className="ai-edit-input" rows={2} value={text} autoFocus
            placeholder={selected ? "要怎么改？例如：改成正式的语气、把第 2 列换成百分比" : "要做什么？例如：插入一个三列的预算表、把第 3 行第 2 列改成 50、把「甲方」都换成「客户」"}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void run(text); } }} />
          {phase.k === "error" && <div className="ai-edit-error">{phase.msg}</div>}
          <div className="ai-edit-chips">
            {chips.map((c) => <button key={c} className="chip" onClick={() => { setText(c); void run(c); }}>{c}</button>)}
            <span className="grow" />
            <button className="btn primary sm" disabled={!text.trim()} onClick={() => void run(text)}>生成</button>
          </div>
        </>
      )}
      {phase.k === "running" && (
        <div className="ai-edit-running">
          <Loader2 size={15} className="spin" />
          <span>正在修改：{text}{phase.chars ? `（${phase.chars} 字）` : ""}</span>
          <button className="btn ghost sm" onClick={() => { abort.current?.abort(); setPhase({ k: "input" }); }}>停止</button>
        </div>
      )}
      {phase.k === "result" && (
        <>
          <div className="ai-edit-bar">
            <span className="ai-edit-summary">{phase.summary}</span>
            <div className="seg">
              <button className={mode === "render" ? "on" : ""} onClick={() => switchView("render")}>效果</button>
              <button className={mode === "source" ? "on" : ""} onClick={() => switchView("source")}>源码</button>
            </div>
          </div>
          {mode === "render" ? (
            <div className="ai-diff ai-render">
              {diff.map((d, i) => d.kind === "skip"
                ? <div key={i} className="ai-diff-skip">⋯ {d.count} 段没变</div>
                : <div key={i} className={`ai-block ${d.kind}`}>
                    {d.kind !== "same" && <span className="ai-block-tag">{d.kind === "add" ? "新" : "删"}</span>}
                    <Markdown text={renderable(d.text)} />
                  </div>)}
            </div>
          ) : (
            <div className="ai-diff">
              {diff.map((d, i) => d.kind === "skip"
                ? <div key={i} className="ai-diff-skip">⋯ {d.count} 行没变</div>
                : <div key={i} className={`ai-diff-line ${d.kind}`}><span>{d.kind === "add" ? "+" : d.kind === "del" ? "−" : " "}</span>{d.text || " "}</div>)}
            </div>
          )}
          {phase.failed.length > 0 && <div className="ai-edit-error">有 {phase.failed.length} 处修改没对上原文，已跳过：{phase.failed.join("、")}</div>}
          <div className="ai-edit-chips">
            <button className="btn ghost sm" onClick={() => setPhase({ k: "input" })}><RotateCcw size={13} />调整指令</button>
            <span className="grow" />
            <button className="btn ghost sm" onClick={close}>放弃</button>
            <button className="btn primary sm" onClick={accept} title="⌘↩"><Check size={13} />接受</button>
          </div>
        </>
      )}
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
