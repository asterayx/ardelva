// 麦克风按钮：点一下开始录音，再点一下停止并识别；Esc 取消。识别出的文字交给 onText。
import { useEffect, useRef, useState } from "react";
import { Mic, Loader2, Square } from "lucide-react";
import { chatPreviewEnabled, voiceInput, voiceSupported } from "../lib/voice";
import { t } from "../lib/i18n";

type State = "idle" | "starting" | "recording" | "transcribing";

export function MicButton({ onText, onPreview, onError, onState, onLevel, disabled }: {
  onPreview: (text: string) => void;
  onText: (text: string) => void;
  onError: (message: string | null) => void;
  /// 录音中返回已录秒数，识别中返回 -1，空闲返回 null（输入框底部显示状态用）
  onState?: (s: number | null) => void;
  /// 实时音量平滑电平（0...1）
  onLevel?: (level: number) => void;
  disabled?: boolean;
}) {
  const [state, setState] = useState<State>("idle");
  const [level, setLevel] = useState(0);
  const rec = useRef<ReturnType<typeof voiceInput> | null>(null);
  const insert = useRef(onText);
  insert.current = onText;
  const started = useRef(0);

  // 录音计时
  useEffect(() => {
    if (state === "recording") {
      onState?.(0);
      const t = setInterval(() => onState?.(Math.floor((Date.now() - started.current) / 1000)), 500);
      return () => clearInterval(t);
    }
    setLevel(0);
    onLevel?.(0);
    onState?.(state === "idle" ? null : -1);
  }, [state]); // eslint-disable-line react-hooks/exhaustive-deps

  // 离开页面时放掉麦克风；录音中按 Esc 取消
  useEffect(() => () => rec.current?.cancel(), []);
  useEffect(() => {
    if (state === "idle") return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { rec.current?.cancel(); rec.current = null; onPreview(""); setState("idle"); } };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [state]);

  if (!voiceSupported()) return null;

  const start = async () => {
    if (rec.current) return;
    onError(null);
    setState("starting");
    const r = voiceInput({
      livePreview: chatPreviewEnabled(),
      draftKey: "chat",
      onLevel(lvl) { setLevel(lvl); onLevel?.(lvl); },
      onStopped: () => { setLevel(0); onLevel?.(0); setState("transcribing"); },
    }, {
      preview: onPreview,
      error: onError,
      result(text) {
        rec.current = null;
        onPreview("");
        if (text) insert.current(text);
        setState("idle");
      },
    });
    rec.current = r;
    try {
      await r.start();
      if (rec.current !== r) return;
      started.current = Date.now();
      setState("recording");
    } catch (e) {
      if (rec.current !== r) return;
      rec.current = null;
      setState("idle");
      onError(e instanceof Error ? e.message : String(e));
    }
  };

  if (state === "transcribing" || state === "starting") {
    return <button className="circle plain" disabled aria-label={t("正在识别")}><Loader2 size={17} className="spin" /></button>;
  }
  if (state === "recording") {
    return (
      <button className="circle mic-on" style={{ "--lvl": level } as React.CSSProperties}
        onClick={() => rec.current?.stop()} aria-label={t("停止录音")} title={t("停止并识别（Esc 取消）")}>
        <Square size={12} fill="currentColor" />
      </button>
    );
  }
  return (
    <button className="circle plain" disabled={disabled} onClick={() => void start()} aria-label={t("语音输入")}
      title={t("语音输入")}>
      <Mic size={18} />
    </button>
  );
}

/// 克制的 3 柱实时拾音条（纯装饰，不占位、不改变状态文字）
export function VoiceMeter({ level }: { level: number }) {
  const clamped = Math.max(0, Math.min(1, level));
  return (
    <span className="voice-meter" aria-hidden="true" style={{ "--lvl": clamped } as React.CSSProperties}>
      <i /><i /><i />
    </span>
  );
}

/// 输入框底部的状态文字
export function voiceStatus(s: number | null): string | null {
  if (s === null) return null;
  if (s < 0) return t("正在识别…");
  return t("正在录音 {time} · 再点一下结束，Esc 取消", { time: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` });
}
