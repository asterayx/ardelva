// 编辑栏：网页在笔记上方（Notes.tsx），Mac App 在内置编辑器顶上（embed/editor.tsx；iPhone、iPad 是键盘上方原生的一排，按钮清单同一份 tools.ts）
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Mic, Square } from "lucide-react";
import { t } from "../../lib/i18n";
import { nativeDictation } from "../../embed/nativeSpeech";
import { voiceSupported } from "../../lib/voice";
import { errorText } from "../common";
import { formatTools, plainLabel, type Tool, type ToolMenuItem } from "./tools";
import { Dictation, type DictationService } from "./dictation";
import type { EditorHandle } from "./NoteEditor";

/// 听写由外面管（App 里录音在原生那边）：开没开、停了还在识别整理、点了做什么
export interface DictationControl { on: boolean; busy: boolean; toggle: () => void }

/// 左边一组，右边撤销 / 助理 / 重做；缩进两个只在触屏上有。听写可以按 ⇧⌘D 开始 / 结束，Esc 结束
export function FormatBar({ get, onAttach, onAI, onError, dictate, dictation, speech }: {
  get: () => EditorHandle | null; onAttach: () => void; onAI: () => void;
  onError: (msg: string | null) => void;
  /// 显示听写按钮（不是会议的笔记）
  dictate?: boolean;
  speech?: { native: boolean; configured: boolean; service: DictationService };
  /// 不给就用浏览器的麦克风自己听写
  dictation?: DictationControl;
}) {
  const tools = useMemo(formatTools, []);
  const [dict, setDict] = useState<Dictation | null>(null);
  /// 点了停止、还在识别整理：按钮灰着不能点
  const [stopping, setStopping] = useState(false);
  const [level, setLevel] = useState(0);
  // 换笔记、关掉编辑栏时停掉
  useEffect(() => () => dict?.cancel(), [dict]);
  const toggleOwn = async () => {
    if (dict) { dict.stop(); return; }
    if (speech && !speech.configured) { onError(t("当前组织策略下没有可用的语音识别服务")); return; }
    const view = get()?.view;
    if (!view) return;
    onError(null);
    const d: Dictation = new Dictation(view, (msg) => onError(msg), () => { setDict((cur) => (cur === d ? null : cur)); setStopping(false); setLevel(0); },
      {
        ...(speech?.native ? nativeDictation(reason => { if (reason) onError(reason); d.stop(); }) : {}),
        service: speech?.service,
        draftKey: "note",
        onLevel: (lvl) => setLevel(lvl),
        onStopped: () => { setStopping(true); setLevel(0); },
      });
    setDict(d);
    try { await d.start(); } catch (e) {
      setDict(cur => cur === d ? null : cur);
      setLevel(0);
      onError(errorText(e));
      return;
    }
    if (!d.active) return;
    if (!view.dom.isConnected || view.state.readOnly) { d.cancel(); return; }
    view.focus();
  };
  const on = dictation ? dictation.on : !!dict && !stopping;
  const busy = dictation ? dictation.busy : stopping;
  const toggle = () => { if (busy) return; if (dictation) dictation.toggle(); else void toggleOwn(); };
  const show = !!dictate && (!!dictation || !!speech?.native || voiceSupported());
  const toggleRef = useRef(toggle);
  toggleRef.current = toggle;
  useEffect(() => {
    if (!show) return;
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "d") { e.preventDefault(); toggleRef.current(); }
      else if (e.key === "Escape" && on) toggleRef.current();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [show, on]);
  const run = (tool: Tool | ToolMenuItem, anchor?: HTMLElement) => { const h = get(); if (h) tool.run?.({ h, anchor, attach: onAttach, ai: onAI }); };
  const group = (g: Tool["group"]) => {
    const list = tools.filter((x) => x.group === g);
    return (
      <div className={`fb-group ${g === "hist" ? "fb-hist" : ""}`} style={{ "--n": list.length } as CSSProperties}>
        {list.map((tool) => tool.menu
          ? <ToolMenu key={tool.id} tool={tool} run={run} />
          : <button key={tool.id} type="button" tabIndex={-1} className={`icon-btn sm ${tool.id === "ai" ? "ai-btn" : ""} ${tool.id === "due" ? "due-btn" : ""} ${tool.touch ? "touch-only" : ""}`} title={tool.label} aria-label={plainLabel(tool.label)}
              onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={(e) => run(tool, e.currentTarget)}><tool.icon size={15} /></button>)}
      </div>
    );
  };
  const dictButton = show && (
    <div className="fb-group" style={{ "--n": 1 } as CSSProperties}>
      <button type="button" tabIndex={-1} className={`icon-btn sm fb-dictate ${on ? "dictate-on" : ""}`}
        style={on ? ({ "--lvl": level } as CSSProperties) : undefined}
        onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={toggle}
        disabled={busy}
        title={busy ? t("正在识别和整理…") : on ? t("结束听写（Esc）") : t("听写（⇧⌘D）：从光标处开始，说的话转成文字插进来")}
        aria-label={busy ? t("正在识别和整理…") : on ? t("结束听写") : t("听写")}>
        {on ? <Square size={13} fill="currentColor" /> : <Mic size={15} />}
      </button>
    </div>
  );
  return <div className="format-bar">{group("main")}{dictButton}{group("hist")}</div>;
}

/// 编辑栏上点了弹出小菜单的按钮（标题：正文 / 一到三级标题）；挂到 body 避免移动端横向滚动裁切
function ToolMenu({ tool, run }: { tool: Tool; run: (item: ToolMenuItem) => void }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<CSSProperties | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const place = () => {
      const r = btnRef.current?.getBoundingClientRect();
      if (!r) return;
      const bottomBar = window.innerHeight - r.bottom < 180;
      const left = Math.max(8, Math.min(r.left, window.innerWidth - 184));
      setPos(bottomBar
        ? { position: "fixed", left, bottom: Math.max(8, window.innerHeight - r.top + 4), top: "auto", zIndex: "var(--z-menu)" }
        : { position: "fixed", left, top: r.bottom + 4, zIndex: "var(--z-menu)" });
    };
    place();
    const close = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!btnRef.current?.contains(target) && !menuRef.current?.contains(target)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", esc);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", esc);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);
  return (
    <div className="fb-menu-wrap">
      <button ref={btnRef} type="button" tabIndex={-1} className={`icon-btn sm ${open ? "on" : ""}`} title={tool.label} aria-label={tool.label} aria-haspopup="menu" aria-expanded={open}
        onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={() => setOpen((v) => !v)}><tool.icon size={15} /></button>
      {open && pos && createPortal(
        <div ref={menuRef} className="fb-menu" role="menu" style={pos}>
          {tool.menu!.map((m) => (
            <button key={m.label} type="button" tabIndex={-1} role="menuitem" className={`fb-menu-item ${m.cls ?? ""}`}
              onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()}
              onClick={() => { run(m); setOpen(false); }}>
              <span>{m.label}</span>{m.keys && <kbd>{m.keys}</kbd>}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}
