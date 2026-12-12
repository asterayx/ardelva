// 翻译：输入、粘贴或说一段话，由服务器用账号设置里的翻译模型翻译（POST /api/translate，流式）。
// 不上传文档：文档解析出来的文字格式不对，翻出来也乱。与 iOS 的翻译页、翻译扩展、快捷指令用同一个接口，长文字按段落分块，保留 Markdown 格式。
import { useEffect, useRef, useState, type ReactNode } from "react";
import { EditorView, keymap, placeholder } from "@codemirror/view";
import { ArrowRightLeft, Check, ClipboardPaste, Copy, Download, Eraser, Languages, Mic, Square, X } from "lucide-react";
import { API, saveBlob } from "../lib/api";
import { TRANSLATE_LANGUAGES } from "../../src/protocol";
import { Markdown } from "../markdown/Markdown";
import { useStore } from "../lib/store";
import { TopBar, errorText } from "./common";
import { Dictation, dictationField, type DictationOptions } from "./notes/dictation";
import { t } from "../lib/i18n";

const TARGET_KEY = "ardelva.translateTarget";
/// 超过这个长度按长文翻译（分块、显示进度）
const DOCUMENT_CHARS = 3000;

/// App 里的内置网页（embed/screen.tsx）：听写用 App 的录音和转发（embed/nativeSpeech.ts，onInterrupted 是 App 那边录音被打断时），
/// 剪贴板由 App 读写（内置网页读写不了），没有下载
export interface TranslateApp {
  dictation: (onInterrupted: (reason: string | null) => void) => DictationOptions;
  copy: (text: string) => void;
  paste: () => Promise<string>;
}

export function TranslatePage({ menu, app }: { menu: ReactNode; app?: TranslateApp }) {
  const configVersion = useStore((s) => s.configVersion);
  const [settingsTarget, setSettingsTarget] = useState<string | null>(null);
  const [target, setTarget] = useState(() => localStorage.getItem(TARGET_KEY) ?? "");
  const [text, setText] = useState("");
  const [out, setOut] = useState("");
  const [progress, setProgress] = useState<[number, number] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dict, setDict] = useState<Dictation | null>(null);
  /// 点了停止、还在识别整理：按钮灰着不能点
  const [stopping, setStopping] = useState(false);
  const [copied, setCopied] = useState(false);
  const ac = useRef<AbortController | null>(null);
  /// 原文框：一个只放纯文字的 CodeMirror，好用和笔记一样的听写（灰字、定时写正文、停止时整段识别、整理）
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const runRef = useRef<() => void>(() => undefined);

  const lang = target || settingsTarget || "auto";
  useEffect(() => () => ac.current?.abort(), []);
  useEffect(() => {
    const v = new EditorView({
      parent: host.current!,
      extensions: [
        EditorView.lineWrapping,
        placeholder(t("要翻译的内容（⌘/Ctrl + Enter 翻译）")),
        dictationField,
        keymap.of([{ key: "Mod-Enter", run: () => { runRef.current(); return true; } }]),
        EditorView.updateListener.of((u) => { if (u.docChanged) setText(u.state.doc.toString()); }),
      ],
    });
    view.current = v;
    return () => { v.destroy(); view.current = null; };
  }, []);
  useEffect(() => () => dict?.cancel(), [dict]);

  /// 改原文（粘贴、清空）：交给编辑器，onChange 会更新 text
  const setSource = (next: (x: string) => string) => {
    const v = view.current;
    if (!v) return;
    const cur = v.state.doc.toString();
    const n = next(cur);
    v.dispatch({ changes: { from: 0, to: cur.length, insert: n }, selection: { anchor: n.length } });
  };
  const append = (more: string) => setSource((x) => (x ? x + (/\s$/.test(x) ? "" : "\n") : "") + more);

  /// 听写：从原文末尾开始（和笔记里的听写同一份）
  const toggleDictation = async () => {
    if (dict) { dict.stop(); return; }
    const v = view.current;
    if (!v) return;
    const end = v.state.doc.length;
    const sep = end && !/\s$/.test(v.state.doc.toString()) ? "\n" : "";
    v.dispatch({ changes: sep ? { from: end, insert: sep } : undefined, selection: { anchor: end + sep.length } });
    v.focus();
    setError(null);
    const opts = { ...app?.dictation((reason) => { if (reason) setError(reason); d.stop(); }), onStopped: () => setStopping(true) };
    const d: Dictation = new Dictation(v, (msg) => setError(msg), () => { setDict((cur) => (cur === d ? null : cur)); setStopping(false); }, opts);
    try { await d.start(); } catch (e) { setError(errorText(e)); return; }
    setDict(d);
  };
  // 默认目标语言跟账号设置（iOS 翻译扩展里选的也存在这里）；在这页改过就用这里的
  useEffect(() => {
    API.config().then((c) => setSettingsTarget(c.config.settings.translateTarget ?? null)).catch(() => undefined);
  }, [configVersion]);

  const chooseTarget = (v: string) => { setTarget(v); localStorage.setItem(TARGET_KEY, v); };

  const run = async () => {
    const source = text;
    if (!source.trim() || busy) return;
    dict?.stop();
    const document = source.length > DOCUMENT_CHARS;
    ac.current = new AbortController();
    setBusy(true);
    setError(null);
    setOut("");
    setProgress(null);
    try {
      const r = await API.translate({ text: source, target: lang, document }, {
        signal: ac.current.signal,
        onDelta: (d) => setOut((x) => x + d),
        onProgress: (i, n) => setProgress(n > 1 ? [i, n] : null),
      });
      setOut(r);
    } catch (e) {
      if (!ac.current?.signal.aborted) setError(errorText(e));
    } finally {
      setBusy(false);
      setProgress(null);
      ac.current = null;
    }
  };

  /// 粘贴：剪贴板里的文字接在原文后面（浏览器不让读剪贴板时提示用 ⌘/Ctrl + V）
  const paste = async () => {
    try {
      const clip = app ? await app.paste() : await navigator.clipboard.readText();
      if (clip) append(clip);
    } catch {
      setError(t("浏览器不让读剪贴板，请在输入框里按 ⌘/Ctrl + V 粘贴"));
    }
  };

  const copy = async () => {
    if (app) app.copy(out);
    else await navigator.clipboard.writeText(out);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  const download = () => {
    saveBlob(new Blob([out], { type: "text/markdown;charset=utf-8" }), `${t("翻译（译文）")}.md`);
  };

  runRef.current = () => void run();
  const status = (progress ? t("正在翻译第 {i} / {n} 段…", { i: Math.min(progress[0] + 1, progress[1]), n: progress[1] }) : null);

  return (
    <>
      <TopBar menu={menu} title="" capsule={t("翻译")} />
      <div className="page">
        <div className="page-inner wide">
          <h1 className="page-title">{t("翻译")}</h1>
          <p className="page-sub">{t("输入、粘贴或说一段话。用设置里的翻译模型，保留原文格式。")}</p>

          <div className="tr-bar">
            <Languages size={16} strokeWidth={1.75} />
            <span className="hint" style={{ fontSize: 13.5 }}>{t("译成")}</span>
            <select className="select" value={lang} onChange={(e) => chooseTarget(e.target.value)} aria-label={t("目标语言")}>
              {TRANSLATE_LANGUAGES.map((l) => <option key={l.code} value={l.code}>{t(l.name)}</option>)}
            </select>
            <div className="spacer" />
            {busy
              ? <button className="btn" onClick={() => ac.current?.abort()}><Square size={12} fill="currentColor" />{t("停止")}</button>
              : <button className="btn primary" disabled={!text.trim()} onClick={() => void run()}>
                  <ArrowRightLeft size={15} />{t("翻译")}
                </button>}
          </div>

          <div className="tr-grid">
            <div className="tr-pane">
              <div ref={host} className="tr-input tr-editor note-editor" />
              <div className="tr-tools">
                <button className="circle plain" disabled={busy} onClick={() => void paste()} aria-label={t("粘贴")} title={t("粘贴")}><ClipboardPaste size={17} /></button>
                <button className={`circle plain${dict && !stopping ? " recording" : ""}`} disabled={busy || stopping} onClick={() => void toggleDictation()}
                  aria-label={stopping ? t("正在识别和整理…") : dict ? t("结束听写") : t("听写")} title={stopping ? t("正在识别和整理…") : dict ? t("结束听写") : t("听写")}>
                  {dict && !stopping ? <Square size={14} fill="currentColor" /> : <Mic size={17} />}
                </button>
                <div className="spacer" />
                {text && !busy && !dict && <button className="circle plain" onClick={() => { setSource(() => ""); setError(null); }} aria-label={t("清空原文")} title={t("清空原文")}><X size={17} /></button>}
              </div>
            </div>

            <div className="tr-pane out">
              <div className="tr-output">
                {out ? <Markdown text={out} /> : <span className="hint">{busy ? t("正在翻译…") : t("译文会显示在这里")}</span>}
              </div>
              <div className="tr-tools">
                <span className="hint">{status}</span>
                <div className="spacer" />
                {out && !busy && <>
                  <button className="btn ghost sm" onClick={() => void copy()}>{copied ? <><Check size={13} />{t("已复制")}</> : <><Copy size={13} />{t("复制")}</>}</button>
                  {!app && <button className="btn ghost sm" onClick={download}><Download size={13} />{t("下载")}</button>}
                  <button className="circle plain" onClick={() => { setOut(""); setError(null); }} aria-label={t("清空译文")} title={t("清空译文")}><Eraser size={16} /></button>
                </>}
              </div>
            </div>
          </div>
          {error && <p className="error-text" style={{ marginTop: 12 }}>{error}</p>}
        </div>
      </div>
    </>
  );
}
