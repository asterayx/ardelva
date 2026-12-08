// 翻译：输入或说一段话、或者上传文档，由服务器用账号设置里的翻译模型翻译（POST /api/translate，流式）。
// 与 iOS 的翻译扩展、快捷指令用同一个接口，长文档按段落分块，保留 Markdown 格式。
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowRightLeft, Check, Copy, Download, FileUp, Languages, Loader2, Square, X } from "lucide-react";
import { API, saveBlob } from "../lib/api";
import { TRANSLATE_LANGUAGES } from "../../src/protocol";
import { Markdown } from "../markdown/Markdown";
import { useStore } from "../lib/store";
import { TopBar, errorText } from "./common";
import { MicButton, voiceStatus } from "./Voice";
import { locale, t } from "../lib/i18n";

const TARGET_KEY = "ardelva.translateTarget";
/// 超过这个长度按文档翻译（分块、显示进度）
const DOCUMENT_CHARS = 3000;

export function TranslatePage({ menu }: { menu: ReactNode }) {
  const configVersion = useStore((s) => s.configVersion);
  const [settingsTarget, setSettingsTarget] = useState<string | null>(null);
  const [target, setTarget] = useState(() => localStorage.getItem(TARGET_KEY) ?? "");
  const [text, setText] = useState("");
  const [doc, setDoc] = useState<{ name: string; text: string } | null>(null);
  const [out, setOut] = useState("");
  const [progress, setProgress] = useState<[number, number] | null>(null);
  const [busy, setBusy] = useState<"reading" | "translating" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [voice, setVoice] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);
  const ac = useRef<AbortController | null>(null);
  const file = useRef<HTMLInputElement>(null);

  const lang = target || settingsTarget || "auto";
  useEffect(() => () => ac.current?.abort(), []);
  // 默认目标语言跟账号设置（iOS 翻译扩展里选的也存在这里）；在这页改过就用这里的
  useEffect(() => {
    API.config().then((c) => setSettingsTarget(c.config.settings.translateTarget ?? null)).catch(() => undefined);
  }, [configVersion]);

  const chooseTarget = (v: string) => { setTarget(v); localStorage.setItem(TARGET_KEY, v); };

  const run = async () => {
    const source = doc?.text ?? text;
    if (!source.trim() || busy) return;
    const document = !!doc || source.length > DOCUMENT_CHARS;
    ac.current = new AbortController();
    setBusy("translating");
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
      setBusy(null);
      setProgress(null);
      ac.current = null;
    }
  };

  /// 上传文档：服务器解析出文字（PDF、Word、Excel、PPT、文本，扫描件会 OCR），再整篇翻译
  const openFile = async (f: File) => {
    setBusy("reading");
    setError(null);
    try {
      const a = await API.attach(f, f.name);
      if (!a.textKey) throw new Error(a.kind === "image" ? t("图片里没有识别出文字") : t("没有从文件里读出文字"));
      const txt = await (await API.blob(a.textKey)).text();
      if (!txt.trim()) throw new Error(t("没有从文件里读出文字"));
      setDoc({ name: f.name, text: txt });
      setOut("");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const copy = async () => {
    await navigator.clipboard.writeText(out);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  const download = () => {
    const base = doc ? t("{name}（译文）", { name: doc.name.replace(/\.[^.]+$/, "") }) : t("翻译（译文）");
    saveBlob(new Blob([out], { type: "text/markdown;charset=utf-8" }), `${base}.md`);
  };

  const source = doc?.text ?? text;
  const status = voiceStatus(voice)
    ?? (busy === "reading" ? t("正在读取文件…") : progress ? t("正在翻译第 {i} / {n} 段…", { i: Math.min(progress[0] + 1, progress[1]), n: progress[1] }) : null);

  return (
    <>
      <TopBar menu={menu} title="" capsule={t("翻译")} />
      <div className="page">
        <div className="page-inner wide">
          <h1 className="page-title">{t("翻译")}</h1>
          <p className="page-sub">{t("输入、粘贴、说一段话，或上传文档（PDF、Word、Excel、PPT、文本）。用设置里的翻译模型，保留原文格式。")}</p>

          <div className="tr-bar">
            <Languages size={16} strokeWidth={1.75} />
            <span className="hint" style={{ fontSize: 13.5 }}>{t("译成")}</span>
            <select className="select" value={lang} onChange={(e) => chooseTarget(e.target.value)} aria-label={t("目标语言")}>
              {TRANSLATE_LANGUAGES.map((l) => <option key={l.code} value={l.code}>{t(l.name)}</option>)}
            </select>
            <div className="spacer" />
            {busy === "translating"
              ? <button className="btn" onClick={() => ac.current?.abort()}><Square size={12} fill="currentColor" />{t("停止")}</button>
              : <button className="btn primary" disabled={!source.trim() || !!busy} onClick={() => void run()}>
                  <ArrowRightLeft size={15} />{t("翻译")}
                </button>}
          </div>

          <div className="tr-grid">
            <div className="tr-pane">
              {doc ? (
                <div className="tr-doc">
                  <div className="tr-doc-head">
                    <FileUp size={15} /><span className="n">{doc.name}</span>
                    <span className="hint">{t("{n} 字", { n: doc.text.length.toLocaleString(locale) })}</span>
                    <button className="icon-btn" onClick={() => { setDoc(null); setOut(""); }} aria-label={t("移除文档")}><X size={14} /></button>
                  </div>
                  <pre className="tr-doc-body">{doc.text.slice(0, 20_000)}{doc.text.length > 20_000 ? "\n…" : ""}</pre>
                </div>
              ) : (
                <textarea
                  className="tr-input" value={text} placeholder={t("要翻译的内容（⌘/Ctrl + Enter 翻译）")}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void run(); } }}
                />
              )}
              <div className="tr-tools">
                <button className="circle plain" disabled={!!busy} onClick={() => file.current?.click()} aria-label={t("上传文档")} title={t("上传文档")}>
                  {busy === "reading" ? <Loader2 size={17} className="spin" /> : <FileUp size={17} />}
                </button>
                <input ref={file} type="file" hidden
                  accept=".pdf,.docx,.xlsx,.pptx,.txt,.md,.csv,.json,.html,.htm,.xml,.srt,.vtt,image/*"
                  onChange={(e) => { const f = e.target.files?.[0]; if (f) void openFile(f); e.target.value = ""; }} />
                {!doc && <MicButton disabled={!!busy} onText={(t) => setText((x) => (x ? x + (/\s$/.test(x) ? "" : "\n") : "") + t)} onError={setError} onState={setVoice} />}
                <div className="spacer" />
                {(text || doc) && !busy && <button className="btn ghost sm" onClick={() => { setText(""); setDoc(null); setOut(""); setError(null); }}>{t("清空")}</button>}
              </div>
            </div>

            <div className="tr-pane out">
              <div className="tr-output">
                {out ? <Markdown text={out} /> : <span className="hint">{busy === "translating" ? t("正在翻译…") : t("译文会显示在这里")}</span>}
              </div>
              <div className="tr-tools">
                <span className="hint">{status}</span>
                <div className="spacer" />
                {out && !busy && <>
                  <button className="btn ghost sm" onClick={() => void copy()}>{copied ? <><Check size={13} />{t("已复制")}</> : <><Copy size={13} />{t("复制")}</>}</button>
                  <button className="btn ghost sm" onClick={download}><Download size={13} />{t("下载")}</button>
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
