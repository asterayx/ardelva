// 一个原生录音会话对应一个离线页面。会议音频来自已有录音，不再打开麦克风。
import { CaptionSession } from "../lib/meetingCaptions";
import { voiceInput } from "../lib/voice";
import { apiReply, installFetchShim } from "./apiBridge";
import { post } from "./bridge";
import { nativeDictation, nativeStream, pcmOf, speechHooks } from "./nativeSpeech";

installFetchShim();
let chat: ReturnType<typeof voiceInput> | undefined;
let captions: CaptionSession | undefined;

function start(mode: string, livePreview = false) {
  if (chat || captions) return;
  if (mode === "captions") {
    // 定稿的黑字、还在说的灰字分两条发（App 一侧每条只取 text）
    captions = new CaptionSession(c => { post("caption", { text: c.text }); post("captionLive", { text: c.live }); },
      message => post("captionError", { message }), nativeStream);
    captions.start();
    return;
  }
  let stopped = false;
  const options = nativeDictation(reason => {
    if (reason) post("error", { message: reason });
    chat?.stop();
  });
  const input = voiceInput({ ...options, livePreview, onStopped: () => { stopped = true; post("stopping"); } }, {
    preview: text => post("preview", { text }),
    error: message => post("error", { message }),
    result: text => post("result", { text }),
  });
  chat = input;
  void input.start().then(() => {
    if (chat === input && !stopped) post("recording");
  }).catch(error => {
    if (chat !== input) return;
    post("error", { message: error instanceof Error ? error.message : String(error) });
    post("result", { text: "" });
  });
}

Object.assign(window, { ardelva: {
  ...speechHooks, apiReply, start,
  pcm(data: string) {
    if (captions) captions.push(pcmOf(data));
    else speechHooks.pcm(data);
  },
  stop() { chat?.stop(); captions?.stop(); },
  cancel() { chat?.cancel(); chat = undefined; captions?.stop(); captions = undefined; },
} });
post("ready");
