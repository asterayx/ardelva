import { DictationSession, type DictationOptions, type DictationOutput } from "./dictationSession";
import { faithfulRevision, joiner } from "./dictationRevision";
import { t } from "./i18n";

export const chatPreviewKey = "ardelva.chatLivePreview";
export function chatPreviewEnabled() {
  try { return localStorage.getItem(chatPreviewKey) === "true"; } catch { return false; }
}

export function voiceSupported(): boolean {
  return typeof window !== "undefined" && !!navigator.mediaDevices?.getUserMedia && typeof AudioContext !== "undefined";
}

// 聊天草稿始终由输入框持有。识别期间只显示预览，结束时才插入一次。
export function voiceInput(opts: DictationOptions, callbacks: {
  preview: (text: string) => void;
  result: (text: string) => void;
  error: (message: string) => void;
}) {
  let raw = "", revised = "", last = "";
  let active = false, cancelled = false, warned = false;
  const output: DictationOutput = {
    start() { active = true; },
    mark: () => active ? { edited: false } : null,
    body: () => raw,
    preview(live) {
      if (!active) return;
      const text = raw + joiner(raw, live) + live;
      if (last !== text) callbacks.preview(last = text);
    },
    append(text) {
      const inserted = joiner(raw, text) + text;
      raw += inserted;
      return inserted;
    },
    replace(text) { revised = faithfulRevision(raw, text); },
    finish() { active = false; },
  };
  const session = new DictationSession(output, message => {
    warned = true;
    callbacks.error(message);
  }, () => {
    if (cancelled) return;
    const text = (revised || raw).trim();
    if (!text && !warned) callbacks.error(t("没有识别出文字"));
    callbacks.result(text);
  }, { ...opts, message: true });
  return {
    start: () => session.start(),
    stop: () => session.stop(),
    cancel() { cancelled = true; session.cancel(); },
  };
}
