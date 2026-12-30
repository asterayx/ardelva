// Huddle / WebRTC 通话状态与 API 封装（不静态引入 livekit-client，按需在 HuddleOverlay 中懒加载）
import { create } from "zustand";
import { api, APIError } from "./api";
import { t } from "./i18n";
import { onShellCallDecline, registerShellBusyProvider, shellCallAlert, shellCallDismiss, shellHuddle, syncShellBusy } from "./shell";
import { postTeamEmbed, teamEmbed } from "./teamEmbed";
import type { Meeting } from "./meetings";
import type {
  ImClientPlatform,
  ImIncomingCall,
  ImMeetingJoinResponse,
  ImMeetingKind,
  ImMeetingRtcJoin,
  ImMeetingSummary,
  ImWsEvent,
} from "../../src/im/types";

const base = (orgId: string, path: string) => `/o/${encodeURIComponent(orgId)}/im${path}`;
const channelPath = (orgId: string, chId: string) => `/team/${encodeURIComponent(orgId)}/c/${encodeURIComponent(chId)}`;

export interface NativeHuddleBridgeInfo {
  supported: boolean;
  platform: ImClientPlatform;
  canScreenShare: boolean;
  /** 通话中又有来电时由原生提示（旧版 App 没有） */
  callWaiting?: boolean;
  /** 所有来电都由原生提示（iPhone / iPad 用系统的来电界面），网页不画来电卡片 */
  incomingUI?: boolean;
}

/** Apple 原生 LiveKit 媒体桥（Mac Catalyst 与 iOS App 注入），存在时媒体层由 Swift LiveKit 接管 */
export function getNativeHuddleBridge(): NativeHuddleBridgeInfo | null {
  if (typeof window === "undefined") return null;
  const bridge = (window as unknown as { __ardelvaNativeHuddle?: NativeHuddleBridgeInfo }).__ardelvaNativeHuddle;
  if (!bridge || !bridge.supported) return null;
  return bridge;
}

export function postNativeHuddle(message: Record<string, unknown>): boolean {
  if (!getNativeHuddleBridge()) return false;
  try {
    const webkit = (window as unknown as {
      webkit?: { messageHandlers?: { ardelvaNativeHuddle?: { postMessage(msg: unknown): void } } };
    }).webkit;
    const handler = webkit?.messageHandlers?.ardelvaNativeHuddle;
    if (!handler) return false;
    handler.postMessage(message);
    return true;
  } catch {
    return false;
  }
}

export function detectRtcPlatform(): ImClientPlatform {
  if (typeof window === "undefined") return "desktop";
  const nativeBridge = getNativeHuddleBridge();
  if (nativeBridge) return nativeBridge.platform;
  if (window.ardelvaShell?.platform === "android") return "mobile";
  if (typeof navigator !== "undefined" && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent)) return "mobile";
  if (typeof window.matchMedia === "function" && window.matchMedia("(max-width: 820px)").matches && window.matchMedia("(pointer: coarse)").matches) {
    return "mobile";
  }
  return "desktop";
}

/** 这里能不能通话。App 里由原生 LiveKit 通话；Mac App（Catalyst）的 WKWebView 自己没有 WebRTC，
 *  旧版 App 或没带原生模块的构建只能改用系统浏览器 */
export function canCall(): boolean {
  return typeof window === "undefined" || !!getNativeHuddleBridge() || typeof window.RTCPeerConnection === "function";
}

/** 不能通话时在呼叫、接听之前拦下：不通知服务器，来电继续响。App 里改用系统浏览器打开这个会话 */
function requireCalls(orgId: string, chId: string): void {
  if (canCall()) return;
  if (!teamEmbed) throw new Error(t("这个浏览器不支持通话，请换用新版的 Chrome、Edge 或 Safari"));
  postTeamEmbed({ type: "browser", path: channelPath(orgId, chId) });
  throw new Error(t("Mac App 里暂时不能通话，已在浏览器里打开这个会话，请在那里接听或呼叫"));
}

/** 仅桌面端支持发起纯画面屏幕/窗口共享（D4/D13） */
export function canStartScreenShare(): boolean {
  const nativeBridge = getNativeHuddleBridge();
  if (nativeBridge) return nativeBridge.platform === "desktop" && nativeBridge.canScreenShare;
  if (detectRtcPlatform() !== "desktop") return false;
  return typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getDisplayMedia === "function";
}

/** P1-12：向 iOS 原生 CallKit 桥回传真实接听/连接结果（非 iOS WKWebView 时静默忽略） */
export function reportNativeCallResult(meetingId: string, ok: boolean, error?: string): void {
  if (typeof window === "undefined" || !meetingId) return;
  try {
    const webkit = (window as unknown as {
      webkit?: { messageHandlers?: { ardelvaCallResult?: { postMessage(msg: unknown): void } } };
    }).webkit;
    webkit?.messageHandlers?.ardelvaCallResult?.postMessage({
      meetingId,
      ok,
      ...(error ? { error } : {}),
    });
  } catch { /* 非原生容器忽略 */ }
}

const cancelledMeetings = new Map<string, number>();

export function isCallCancelled(meetingId: string): boolean {
  const exp = cancelledMeetings.get(meetingId);
  if (!exp) return false;
  if (exp <= Date.now()) {
    cancelledMeetings.delete(meetingId);
    return false;
  }
  return true;
}

export function cancelNativeCall(meetingId: string): void {
  if (!meetingId) return;
  cancelledMeetings.set(meetingId, Date.now() + 60_000);
  const st = useHuddleStore.getState();
  if (st.activeCall?.meeting.id === meetingId) {
    void st.leaveCall();
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("ardelva-call-cancel", (ev: Event) => {
    const detail = (ev as CustomEvent<{ meetingId?: string }>).detail;
    if (detail?.meetingId) cancelNativeCall(detail.meetingId);
  });
}

export const HuddleAPI = {
  rtcStatus: (orgId: string) =>
    api<{ configured: boolean; provider: string | null; source: string | null }>("GET", base(orgId, "/rtc-status")),
  getActive: (orgId: string, chId: string) =>
    api<{ meeting: ImMeetingSummary | null }>("GET", base(orgId, `/channels/${encodeURIComponent(chId)}/meetings/active`)),
  start: (orgId: string, chId: string, kind: ImMeetingKind) =>
    api<ImMeetingJoinResponse>("POST", base(orgId, `/channels/${encodeURIComponent(chId)}/meetings`), {
      kind,
      platform: detectRtcPlatform(),
    }),
  join: (orgId: string, chId: string, meetingId: string, answerTicket?: string) =>
    api<ImMeetingJoinResponse>("POST", base(orgId, `/channels/${encodeURIComponent(chId)}/meetings/${encodeURIComponent(meetingId)}/join`), {
      platform: detectRtcPlatform(),
      ...(answerTicket ? { answerTicket } : {}),
    }),
  decline: (orgId: string, chId: string, meetingId: string) =>
    api<{ ok: boolean }>("POST", base(orgId, `/channels/${encodeURIComponent(chId)}/meetings/${encodeURIComponent(meetingId)}/decline`), {}),
  leave: (orgId: string, chId: string, meetingId: string, rtcIdentity?: string) =>
    api<{ ok: boolean; ended?: boolean; stale?: boolean }>("POST", base(orgId, `/channels/${encodeURIComponent(chId)}/meetings/${encodeURIComponent(meetingId)}/leave`), {
      ...(rtcIdentity ? { rtcIdentity } : {}),
    }),
  end: (orgId: string, chId: string, meetingId: string) =>
    api<{ ok: boolean }>("POST", base(orgId, `/channels/${encodeURIComponent(chId)}/meetings/${encodeURIComponent(meetingId)}/end`), {}),
  kick: (orgId: string, chId: string, meetingId: string, actorId: string) =>
    api<{ ok: boolean; meeting?: ImMeetingSummary | null }>("POST", base(orgId, `/channels/${encodeURIComponent(chId)}/meetings/${encodeURIComponent(meetingId)}/kick`), { actorId }),
  heartbeat: (orgId: string, chId: string, meetingId: string, rtcIdentity?: string) =>
    api<{ ok: boolean; stale?: boolean }>("POST", base(orgId, `/channels/${encodeURIComponent(chId)}/meetings/${encodeURIComponent(meetingId)}/heartbeat`), {
      ...(rtcIdentity ? { rtcIdentity } : {}),
    }),
  claimScreenShare: (orgId: string, chId: string, meetingId: string, force = false, rtcIdentity?: string) =>
    api<{ ok?: boolean; meeting?: ImMeetingSummary; conflict?: boolean; currentSharerId?: string; currentSharerName?: string }>(
      "POST",
      base(orgId, `/channels/${encodeURIComponent(chId)}/meetings/${encodeURIComponent(meetingId)}/screen-share/claim`),
      { platform: detectRtcPlatform(), force, ...(rtcIdentity ? { rtcIdentity } : {}) },
    ),
  releaseScreenShare: (orgId: string, chId: string, meetingId: string, rtcIdentity?: string) =>
    api<{ ok: boolean; stale?: boolean }>(
      "POST",
      base(orgId, `/channels/${encodeURIComponent(chId)}/meetings/${encodeURIComponent(meetingId)}/screen-share/release`),
      { ...(rtcIdentity ? { rtcIdentity } : {}) },
    ),
  /** 开始记录纪要：服务器建好会议笔记，返回录音要传到哪个会议。已经有人在记录时返回 409 */
  startNotes: (orgId: string, chId: string, meetingId: string, rtcIdentity: string) =>
    api<{ meeting: ImMeetingSummary; note: Meeting }>(
      "POST",
      base(orgId, `/channels/${encodeURIComponent(chId)}/meetings/${encodeURIComponent(meetingId)}/notes`),
      { rtcIdentity },
    ),
  /** 停止记录：转写、整理、分享给参会人由服务器接着做 */
  stopNotes: (orgId: string, chId: string, meetingId: string) =>
    api<{ ok: boolean }>("POST", base(orgId, `/channels/${encodeURIComponent(chId)}/meetings/${encodeURIComponent(meetingId)}/notes/stop`), {}),
};

export interface ActiveHuddle {
  orgId: string;
  channelId: string;
  channelName: string;
  meeting: ImMeetingSummary;
  rtc: ImMeetingRtcJoin;
  minimized: boolean;
  initialVideo: boolean;
}

/** R11-P2-02：短期记录已处理/已结束通话（5 分钟 TTL），防止迟到的旧频道列表把已处理来电重新拉起响铃 */
const HANDLED_CALL_TTL_MS = 5 * 60_000;
const handledCallIds = new Map<string, number>();
let incomingExpireTimer: ReturnType<typeof setTimeout> | null = null;

function pruneHandledCalls(now = Date.now()) {
  for (const [id, until] of handledCallIds) {
    if (until <= now) handledCallIds.delete(id);
  }
}

function markCallHandled(meetingId: string, now = Date.now()) {
  if (!meetingId) return;
  pruneHandledCalls(now);
  handledCallIds.set(meetingId, now + HANDLED_CALL_TTL_MS);
}

function isCallHandled(meetingId: string, now = Date.now()): boolean {
  pruneHandledCalls(now);
  return (handledCallIds.get(meetingId) ?? 0) > now;
}

function clearIncomingExpireTimer() {
  if (incomingExpireTimer !== null) {
    clearTimeout(incomingExpireTimer);
    incomingExpireTimer = null;
  }
}

interface HuddleState {
  incomingCall: ImIncomingCall | null;
  activeCall: ActiveHuddle | null;
  meetingsByChannel: Record<string, ImMeetingSummary | null>;
  screenShareRevoked: { meetingId: string; by: string; at: number } | null;
  /** R11-P2-02：来电响铃实时事件版本号，用于阻止旧频道列表回包覆盖较新的 WS 来电或复活已处理来电 */
  ringingVersion: number;

  setChannelMeeting(chId: string, meeting: ImMeetingSummary | null): void;
  setIncomingCalls(calls: ImIncomingCall[], opts?: { expectedVersion?: number }): void;
  startCall(orgId: string, chId: string, channelName: string, kind: ImMeetingKind): Promise<void>;
  joinCall(orgId: string, chId: string, channelName: string, meetingId: string, initialVideo?: boolean, answerTicket?: string): Promise<void>;
  acceptIncoming(withVideo?: boolean): Promise<void>;
  /** 断线以后重新加入同一个通话：服务器给新的凭证，参会状态从「离开」变回「在通话」 */
  rejoinCall(): Promise<void>;
  declineIncoming(): Promise<void>;
  leaveCall(): Promise<void>;
  endCall(): Promise<void>;
  setMinimized(minimized: boolean): void;
  clearActiveCall(): void;
  applyWsEvent(orgId: string, ev: ImWsEvent): void;
  reset(): void;
}

export const useHuddleStore = create<HuddleState>((set, get) => {
  const scheduleIncomingExpiry = (call: ImIncomingCall | null) => {
    clearIncomingExpireTimer();
    if (!call) return;
    const delay = call.expiresAt - Date.now();
    if (delay <= 0) {
      set((s) => (s.incomingCall?.meetingId === call.meetingId ? { incomingCall: null } : s));
      return;
    }
    incomingExpireTimer = setTimeout(() => {
      incomingExpireTimer = null;
      set((s) => (s.incomingCall?.meetingId === call.meetingId ? { incomingCall: null } : s));
    }, Math.min(delay, 10 * 60_000));
    (incomingExpireTimer as unknown as { unref?: () => void }).unref?.();
  };

  return {
    incomingCall: null,
    activeCall: null,
    meetingsByChannel: {},
    screenShareRevoked: null,
    ringingVersion: 0,

    setChannelMeeting(chId, meeting) {
      set((s) => ({
        meetingsByChannel: { ...s.meetingsByChannel, [chId]: meeting },
        activeCall: s.activeCall && s.activeCall.channelId === chId && meeting && s.activeCall.meeting.id === meeting.id
          ? { ...s.activeCall, meeting }
          : s.activeCall,
      }));
    },

    setIncomingCalls(calls, opts) {
      // R11-P2-02：若请求发起后已收到更新的来电/停铃/接听/拒绝实时事件，忽略旧列表中的响铃快照
      if (opts?.expectedVersion !== undefined && opts.expectedVersion !== get().ringingVersion) {
        return;
      }
      const now = Date.now();
      const valid = calls.find((c) => c.expiresAt > now && !isCallHandled(c.meetingId, now)) ?? null;
      const cur = get().activeCall;
      if (valid && cur && cur.meeting.id === valid.meetingId) return;
      set({ incomingCall: valid });
      scheduleIncomingExpiry(valid);
    },

    async startCall(orgId, chId, channelName, kind) {
      const prev = get().activeCall;
      if (prev && prev.channelId === chId) {
        set({ activeCall: { ...prev, minimized: false } });
        postNativeHuddle({ action: "maximize", meetingId: prev.meeting.id });
        return;
      }
      requireCalls(orgId, chId);
      // NEW-P0-02：先向服务端校验并创建新通话，成功后再离开旧通话，防止失败请求误断当前进行中的通话
      const res = await HuddleAPI.start(orgId, chId, kind);
      const currentPrev = get().activeCall;
      if (currentPrev && currentPrev.meeting.id !== res.meeting.id) {
        await HuddleAPI.leave(currentPrev.orgId, currentPrev.channelId, currentPrev.meeting.id, currentPrev.rtc.identity).catch(() => undefined);
      }
      markCallHandled(res.meeting.id);
      shellHuddle(true, { title: channelName, path: channelPath(orgId, chId) });
      set((s) => {
        const nextIncoming = s.incomingCall?.meetingId === res.meeting.id ? null : s.incomingCall;
        if (nextIncoming !== s.incomingCall) scheduleIncomingExpiry(nextIncoming);
        return {
          incomingCall: nextIncoming,
          ringingVersion: s.ringingVersion + 1,
          activeCall: {
            orgId,
            channelId: chId,
            channelName,
            meeting: res.meeting,
            rtc: res.rtc,
            minimized: false,
            initialVideo: kind === "direct_video",
          },
          meetingsByChannel: { ...s.meetingsByChannel, [chId]: res.meeting },
        };
      });
    },

    async joinCall(orgId, chId, channelName, meetingId, initialVideo = false, answerTicket) {
      // P1-12 / R4-P2-01：若原生 CallKit 接听已超时取消，阻止迟到的 Web 自动入房并输出国际化提示
      if (answerTicket && isCallCancelled(meetingId)) {
        throw new Error(t("通话接听已超时取消"));
      }
      const prev = get().activeCall;
      if (prev && prev.meeting.id === meetingId) {
        set({ activeCall: { ...prev, minimized: false } });
        postNativeHuddle({ action: "maximize", meetingId: prev.meeting.id });
        return;
      }
      requireCalls(orgId, chId);
      // NEW-P0-02：先完成服务端 join 与票据核验，成功后再离开旧通话，拒绝未授权或无效链接中断当前通话
      const res = await HuddleAPI.join(orgId, chId, meetingId, answerTicket);
      if (answerTicket && isCallCancelled(meetingId)) {
        await HuddleAPI.leave(orgId, chId, meetingId, res.rtc.identity).catch(() => undefined);
        throw new Error(t("通话接听已超时取消"));
      }
      const currentPrev = get().activeCall;
      if (currentPrev && currentPrev.meeting.id !== res.meeting.id) {
        await HuddleAPI.leave(currentPrev.orgId, currentPrev.channelId, currentPrev.meeting.id, currentPrev.rtc.identity).catch(() => undefined);
      }
      markCallHandled(meetingId);
      shellCallDismiss(meetingId);
      shellHuddle(true, { title: channelName, path: channelPath(orgId, chId) });
      set((s) => {
        const nextIncoming = s.incomingCall?.meetingId === meetingId ? null : s.incomingCall;
        if (nextIncoming !== s.incomingCall) scheduleIncomingExpiry(nextIncoming);
        return {
          incomingCall: nextIncoming,
          ringingVersion: s.ringingVersion + 1,
          activeCall: {
            orgId,
            channelId: chId,
            channelName,
            meeting: res.meeting,
            rtc: res.rtc,
            minimized: false,
            initialVideo,
          },
          meetingsByChannel: { ...s.meetingsByChannel, [chId]: res.meeting },
        };
      });
    },

    async rejoinCall() {
      const cur = get().activeCall;
      if (!cur) return;
      let res: ImMeetingJoinResponse;
      try {
        res = await HuddleAPI.join(cur.orgId, cur.channelId, cur.meeting.id);
      } catch (e) {
        // 断线期间通话已经结束
        if (e instanceof APIError && e.status === 404 && get().activeCall?.meeting.id === cur.meeting.id) get().clearActiveCall();
        throw e;
      }
      if (get().activeCall?.meeting.id !== cur.meeting.id) {
        // 等回答的时候用户挂断了
        await HuddleAPI.leave(cur.orgId, cur.channelId, cur.meeting.id, res.rtc.identity).catch(() => undefined);
        return;
      }
      set((s) => ({
        screenShareRevoked: null,
        activeCall: s.activeCall && { ...s.activeCall, meeting: res.meeting, rtc: res.rtc },
        meetingsByChannel: { ...s.meetingsByChannel, [cur.channelId]: res.meeting },
      }));
    },

    async acceptIncoming(withVideo) {
      const call = get().incomingCall;
      if (!call) return;
      requireCalls(call.orgId, call.channelId);
      markCallHandled(call.meetingId);
      shellCallDismiss(call.meetingId);
      clearIncomingExpireTimer();
      set((s) => ({ incomingCall: null, ringingVersion: s.ringingVersion + 1 }));
      await get().joinCall(
        call.orgId,
        call.channelId,
        call.channelName,
        call.meetingId,
        withVideo ?? call.kind === "direct_video",
      );
    },

    async declineIncoming() {
      const call = get().incomingCall;
      if (!call) return;
      markCallHandled(call.meetingId);
      shellCallDismiss(call.meetingId);
      clearIncomingExpireTimer();
      set((s) => ({ incomingCall: null, ringingVersion: s.ringingVersion + 1 }));
      await HuddleAPI.decline(call.orgId, call.channelId, call.meetingId).catch(() => undefined);
    },

    async leaveCall() {
      const cur = get().activeCall;
      if (!cur) return;
      shellHuddle(false);
      set({ activeCall: null, screenShareRevoked: null });
      await HuddleAPI.leave(cur.orgId, cur.channelId, cur.meeting.id, cur.rtc.identity).catch(() => undefined);
    },

    async endCall() {
      const cur = get().activeCall;
      if (!cur) return;
      markCallHandled(cur.meeting.id);
      shellCallDismiss(cur.meeting.id);
      shellHuddle(false);
      set((s) => ({ activeCall: null, screenShareRevoked: null, ringingVersion: s.ringingVersion + 1 }));
      await HuddleAPI.end(cur.orgId, cur.channelId, cur.meeting.id).catch(() => undefined);
    },

    setMinimized(minimized) {
      const cur = get().activeCall;
      if (!cur) return;
      set({ activeCall: { ...cur, minimized } });
      if (!minimized) {
        postNativeHuddle({ action: "maximize", meetingId: cur.meeting.id });
      }
    },

    clearActiveCall() {
      shellHuddle(false);
      set({ activeCall: null, screenShareRevoked: null });
    },

    applyWsEvent(_orgId, ev) {
      if (ev.type === "hello_ack" && ev.ringing) {
        get().setIncomingCalls(ev.ringing);
        return;
      }
      if (ev.type === "call_invite") {
        const now = Date.now();
        // R11-P2-02：WS 来电邀请同样校验 expiresAt 与短期已处理去重，过期或已处理的旧邀请绝不响铃
        if (ev.call.expiresAt <= now || isCallHandled(ev.call.meetingId, now)) return;
        const cur = get().activeCall;
        if (cur && cur.meeting.id === ev.call.meetingId) return;
        set((s) => ({ incomingCall: ev.call, ringingVersion: s.ringingVersion + 1 }));
        scheduleIncomingExpiry(ev.call);
        shellCallAlert(
          ev.call.callerName,
          ev.call.kind === "direct_video" ? t("邀请你进行视频通话") : t("邀请你进行语音通话"),
          channelPath(ev.call.orgId, ev.call.channelId),
          ev.call.meetingId,
        );
        return;
      }
      if (ev.type === "call_handled") {
        markCallHandled(ev.meetingId);
        shellCallDismiss(ev.meetingId);
        set((s) => {
          const nextIncoming = s.incomingCall?.meetingId === ev.meetingId ? null : s.incomingCall;
          if (nextIncoming !== s.incomingCall) scheduleIncomingExpiry(nextIncoming);
          return { incomingCall: nextIncoming, ringingVersion: s.ringingVersion + 1 };
        });
        return;
      }
      if (ev.type === "meeting_updated") {
        get().setChannelMeeting(ev.channelId, ev.meeting);
        return;
      }
      if (ev.type === "meeting_ended") {
        markCallHandled(ev.meetingId);
        shellCallDismiss(ev.meetingId);
        if (get().activeCall?.meeting.id === ev.meetingId) shellHuddle(false);
        set((s) => {
          const nextIncoming = s.incomingCall?.meetingId === ev.meetingId ? null : s.incomingCall;
          if (nextIncoming !== s.incomingCall) scheduleIncomingExpiry(nextIncoming);
          return {
            incomingCall: nextIncoming,
            ringingVersion: s.ringingVersion + 1,
            activeCall: s.activeCall?.meeting.id === ev.meetingId ? null : s.activeCall,
            meetingsByChannel: { ...s.meetingsByChannel, [ev.channelId]: null },
          };
        });
        return;
      }
      if (ev.type === "screen_share_revoked") {
        set({
          screenShareRevoked: {
            meetingId: ev.meetingId,
            by: ev.takenByName,
            at: Date.now(),
          },
        });
        return;
      }
      if (ev.type === "revoked") {
        clearIncomingExpireTimer();
        shellHuddle(false);
        set((s) => ({ incomingCall: null, activeCall: null, screenShareRevoked: null, ringingVersion: s.ringingVersion + 1 }));
      }
    },

    reset() {
      clearIncomingExpireTimer();
      handledCallIds.clear();
      shellHuddle(false);
      set((s) => ({ incomingCall: null, activeCall: null, meetingsByChannel: {}, screenShareRevoked: null, ringingVersion: s.ringingVersion + 1 }));
    },
  };
});

// Android 原生来电通知栏点击「拒绝」时，同步停铃并通知服务端拒接
onShellCallDecline((meetingId) => {
  markCallHandled(meetingId);
  const s = useHuddleStore.getState();
  if (s.incomingCall?.meetingId === meetingId) {
    void s.declineIncoming();
  }
});

registerShellBusyProvider("huddle", () => (useHuddleStore.getState().activeCall ? t("当前正在团队通话中") : null));
useHuddleStore.subscribe(() => syncShellBusy());
