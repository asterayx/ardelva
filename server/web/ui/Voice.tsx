// 麦克风按钮：点一下开始录音，再点一下停止并识别；Esc 取消。识别出的文字交给 onText。
import { useEffect, useRef, useState } from "react";
import { Mic, Loader2, Square } from "lucide-react";
import { Recorder, transcribe, voiceSupported, MAX_RECORD_SECONDS } from "../lib/voice";
import { APIError } from "../lib/api";
import { t } from "../lib/i18n";

type State = "idle" | "recording" | "transcribing";

export function MicButton({ onText, onError, onState, disabled }: {
  onText: (text: string) => void;
  onError: (message: string | null) => void;
  /// 录音中返回已录秒数，识别中返回 -1，空闲返回 null（输入框底部显示状态用）
  onState?: (s: number | null) => void;
  disabled?: boolean;
}) {
  const [state, setState] = useState<State>("idle");
  const rec = useRef<Recorder | null>(null);
  const started = useRef(0);

  // 录音计时
  useEffect(() => {
    if (state === "recording") {
      onState?.(0);
      const t = setInterval(() => onState?.(Math.floor((Date.now() - started.current) / 1000)), 500);
      return () => clearInterval(t);
    }
    onState?.(state === "transcribing" ? -1 : null);
  }, [state]); // eslint-disable-line react-hooks/exhaustive-deps

  // 离开页面时放掉麦克风；录音中按 Esc 取消
  useEffect(() => () => rec.current?.cancel(), []);
  useEffect(() => {
    if (state !== "recording") return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { rec.current?.cancel(); rec.current = null; setState("idle"); } };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [state]);

  if (!voiceSupported()) return null;

  const stop = async () => {
    const r = rec.current;
    if (!r) return;
    rec.current = null;
    setState("transcribing");
    try {
      const blob = await r.stop();
      if (Date.now() - started.current < 600 || blob.size < 1000) { onError(t("录音太短了")); return; }
      const text = await transcribe(blob);
      if (text) onText(text); else onError(t("没有识别出文字"));
    } catch (e) {
      // 409：选中的识别服务只能在 iPhone 上用（Apple 系统识别），或者还没配置
      const msg = e instanceof APIError && e.status === 409
        ? t("{error}。网页版需要服务器端的识别服务，请在 设置 > 外部服务 > 语音识别 里选一个", { error: e.message })
        : e instanceof Error ? e.message : String(e);
      onError(msg);
    } finally {
      setState("idle");
    }
  };

  const start = async () => {
    onError(null);
    const r = new Recorder();
    r.onAutoStop = () => void stop();
    try {
      await r.start();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
      return;
    }
    rec.current = r;
    started.current = Date.now();
    setState("recording");
  };

  if (state === "transcribing") {
    return <button className="circle plain" disabled aria-label={t("正在识别")}><Loader2 size={17} className="spin" /></button>;
  }
  if (state === "recording") {
    return (
      <button className="circle mic-on" onClick={() => void stop()} aria-label={t("停止录音")} title={t("停止并识别（Esc 取消）")}>
        <Square size={12} fill="currentColor" />
      </button>
    );
  }
  return (
    <button className="circle plain" disabled={disabled} onClick={() => void start()} aria-label={t("语音输入")}
      title={t("语音输入（最长 {n} 分钟）", { n: MAX_RECORD_SECONDS / 60 })}>
      <Mic size={18} />
    </button>
  );
}

/// 输入框底部的状态文字
export function voiceStatus(s: number | null): string | null {
  if (s === null) return null;
  if (s < 0) return t("正在识别…");
  return t("正在录音 {time} · 再点一下结束，Esc 取消", { time: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` });
}
