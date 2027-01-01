// 全局 LiveKit Huddle 会议层（按需懒加载）：
// 1. 1:1 来电响铃卡片（多端接听/拒接即时同步停铃）
// 2. 全局悬浮小窗（切换资料/助理/计划/会话不断会）
// 3. 桌面端纯画面共享桌面/窗口（audio: false，冲突抢占提示），移动端隐藏共享发起并支持横屏全屏 + 双指缩放观看
// 4. 通话纪要：谁先点谁记录（复用 meetings.ts 的分段录音），服务器整理好后只分享给参会人
import { useCallback, useEffect, useRef, useState, type TouchEvent } from "react";
import {
  Room,
  RoomEvent,
  Track,
  type LocalTrackPublication,
  type Participant,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
} from "livekit-client";
import {
  Bluetooth, FileText, Maximize2, Mic, MicOff, Minimize2, MonitorUp, Phone, PhoneOff,
  RotateCcw, Smartphone, Video, VideoOff, Volume2,
} from "lucide-react";
import { APIError } from "../lib/api";
import { t } from "../lib/i18n";
import {
  HuddleAPI,
  canCall,
  canStartScreenShare,
  getNativeHuddleBridge,
  isCallCancelled,
  postNativeHuddle,
  reportNativeCallResult,
  useHuddleStore,
  type ActiveHuddle,
} from "../lib/huddle";
import { useRecorder } from "../lib/meetings";
import { callAudio, type CallAudio } from "../lib/callAudio";
import { shell, shellAudioRoute, shellHuddle, type ShellAudioRoute } from "../lib/shell";
import { errorText, toast, useConfirm } from "./common";
import { startRingback } from "../lib/ringback";
import { avatarLetter, avatarTone } from "./TeamPeople";
import "./team.css"; // 头像颜色：不在团队页时接听也要有
import "./huddle.css";

interface TrackSlot {
  id: string;
  identity: string;
  name: string;
  isLocal: boolean;
  speaking: boolean;
  micMuted: boolean;
  videoTrack: Track | null;
}

interface ScreenSlot {
  identity: string;
  name: string;
  isLocal: boolean;
  track: Track;
}

function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function VideoTrackView({ track, className, style, muted = false }: {
  track: Track;
  className?: string;
  style?: React.CSSProperties;
  muted?: boolean;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    track.attach(el);
    return () => { track.detach(el); };
  }, [track]);
  return <video ref={ref} className={className} style={style} autoPlay playsInline muted={muted} />;
}

function AudioTrackView({ track }: { track: RemoteTrack }) {
  const ref = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    track.attach(el);
    return () => { track.detach(el); };
  }, [track]);
  return <audio ref={ref} autoPlay />;
}

/** 屏幕共享画布：移动端支持双指捏合缩放（1x–4x）、单指拖拽平移、双击复位与全屏横屏观看 */
function ScreenShareStage({ screen }: { screen: ScreenSlot }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [isFullscreen, setIsFullscreen] = useState(false);
  const gestureRef = useRef<{
    mode: "none" | "pinch" | "pan";
    startDist: number;
    startScale: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    lastTap: number;
  }>({ mode: "none", startDist: 0, startScale: 1, startX: 0, startY: 0, origX: 0, origY: 0, lastTap: 0 });

  useEffect(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, [screen.track]);

  useEffect(() => {
    const onFs = () => setIsFullscreen(document.fullscreenElement === wrapRef.current);
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);

  const toggleFullscreen = async () => {
    const el = wrapRef.current;
    if (!el) return;
    try {
      if (document.fullscreenElement === el) {
        await document.exitFullscreen();
        try { (window.screen?.orientation as { unlock?: () => void } | undefined)?.unlock?.(); } catch {}
      } else if (el.requestFullscreen) {
        await el.requestFullscreen();
        try {
          await (window.screen?.orientation as { lock?: (o: string) => Promise<void> } | undefined)?.lock?.("landscape");
        } catch { /* 桌面或 iOS Safari 不支持强制锁横屏时静默忽略 */ }
      }
    } catch { /* 忽略用户取消 */ }
  };

  const resetZoom = () => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  };

  const onTouchStart = (e: TouchEvent<HTMLDivElement>) => {
    const g = gestureRef.current;
    if (e.touches.length === 2) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      g.mode = "pinch";
      g.startDist = Math.hypot(dx, dy) || 1;
      g.startScale = scale;
      return;
    }
    if (e.touches.length === 1) {
      const now = Date.now();
      if (now - g.lastTap < 280) {
        g.lastTap = 0;
        if (scale > 1.05) resetZoom();
        else setScale(2);
        return;
      }
      g.lastTap = now;
      if (scale > 1) {
        g.mode = "pan";
        g.startX = e.touches[0].clientX;
        g.startY = e.touches[0].clientY;
        g.origX = offset.x;
        g.origY = offset.y;
      }
    }
  };

  const onTouchMove = (e: TouchEvent<HTMLDivElement>) => {
    const g = gestureRef.current;
    if (g.mode === "pinch" && e.touches.length === 2) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const dist = Math.hypot(dx, dy) || 1;
      const next = Math.max(1, Math.min(4, g.startScale * (dist / g.startDist)));
      setScale(next);
      if (next <= 1.01) setOffset({ x: 0, y: 0 });
    } else if (g.mode === "pan" && e.touches.length === 1 && scale > 1) {
      setOffset({
        x: g.origX + (e.touches[0].clientX - g.startX),
        y: g.origY + (e.touches[0].clientY - g.startY),
      });
    }
  };

  const onTouchEnd = () => {
    gestureRef.current.mode = "none";
  };

  return (
    <div
      ref={wrapRef}
      className="huddle-screen-wrap"
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
    >
      <VideoTrackView
        track={screen.track}
        className="huddle-screen-video"
        muted={screen.isLocal}
        style={{ transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})` }}
      />
      <div className="huddle-screen-bar">
        <span className="huddle-screen-tag">
          <MonitorUp size={13} />
          {screen.isLocal ? t("你正在共享屏幕") : t("{name} 正在共享屏幕", { name: screen.name })}
        </span>
        <span className="huddle-screen-tools">
          {scale > 1.05 && (
            <button type="button" className="icon-btn xs" onClick={resetZoom} title={t("重置缩放")} aria-label={t("重置缩放")}>
              <RotateCcw size={13} />
            </button>
          )}
          {/* iPhone 的浏览器不支持网页元素全屏，不放一个点了没反应的按钮 */}
          {document.fullscreenEnabled && <button
            type="button"
            className="icon-btn xs"
            onClick={() => void toggleFullscreen()}
            title={isFullscreen ? t("退出全屏") : t("全屏横屏")}
            aria-label={isFullscreen ? t("退出全屏") : t("全屏横屏")}
          >
            {isFullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>}
        </span>
      </div>
    </div>
  );
}

/** 谁在记录纪要。所有参会人都看得到：声音正在被记下来，结束后自动分享，不用自己再记一份 */
const notesNotice = (call: ActiveHuddle) => t("{name} 正在记录纪要，结束后自动分享给参会人", { name: call.meeting.notesByName ?? "" });
const notesMine = () => t("你正在记录纪要，结束后自动分享给参会人");
const notesStarted = () => t("已开始记录纪要，参会人都会看到提示");
const notesStopped = () => t("正在整理纪要，完成后自动分享给参会人");

function ActiveHuddleSession({ call }: { call: ActiveHuddle }) {
  const leaveCall = useHuddleStore((s) => s.leaveCall);
  const endCall = useHuddleStore((s) => s.endCall);
  const rejoinCall = useHuddleStore((s) => s.rejoinCall);
  const setMinimized = useHuddleStore((s) => s.setMinimized);
  const screenShareRevoked = useHuddleStore((s) => s.screenShareRevoked);
  const { ask, node: confirmNode } = useConfirm();

  const roomRef = useRef<Room | null>(null);
  const [connState, setConnState] = useState<"connecting" | "connected" | "reconnecting" | "error">("connecting");
  const [micOn, setMicOn] = useState(true);
  const [camOn, setCamOn] = useState(call.initialVideo);
  const [screenOn, setScreenOn] = useState(false);
  const [audioRoute, setAudioRoute] = useState<ShellAudioRoute>(call.initialVideo ? "speaker" : "earpiece");
  const [slots, setSlots] = useState<TrackSlot[]>([]);
  const [screenSlot, setScreenSlot] = useState<ScreenSlot | null>(null);
  const [remoteAudios, setRemoteAudios] = useState<RemoteTrack[]>([]);
  const [elapsedMs, setElapsedMs] = useState(0);
  const isAndroidShell = shell?.platform === "android";

  useEffect(() => {
    if (!isAndroidShell) return;
    let alive = true;
    const preferred: ShellAudioRoute = call.initialVideo ? "speaker" : "earpiece";
    void shellAudioRoute(preferred, { preferBluetooth: true }).then((applied) => {
      if (alive && applied) setAudioRoute(applied);
    });
    return () => { alive = false; };
  }, [isAndroidShell, call.meeting.id, call.initialVideo]);

  const cycleAudioRoute = useCallback(async () => {
    const order: ShellAudioRoute[] = ["speaker", "earpiece", "bluetooth"];
    const next = order[(order.indexOf(audioRoute) + 1) % order.length];
    const applied = await shellAudioRoute(next);
    if (next === "bluetooth" && applied && applied !== "bluetooth") {
      toast(t("未连接蓝牙音频设备"));
      // 无蓝牙设备时在扬声器与听筒间切换，避免点一次“无变化”
      const fallback: ShellAudioRoute = audioRoute === "speaker" ? "earpiece" : "speaker";
      const second = await shellAudioRoute(fallback);
      setAudioRoute(second ?? fallback);
      return;
    }
    setAudioRoute(applied ?? next);
  }, [audioRoute]);

  // 通话纪要：录双方的声音，用会议录音的切段和上传；谁先点谁记录，整理和分享在服务器上做
  const recorder = useRecorder();
  const [noteMeetingId, setNoteMeetingId] = useState<string | null>(null);
  const [noteBusy, setNoteBusy] = useState(false);
  const noteMeetingIdRef = useRef<string | null>(null);
  const callAudioRef = useRef<CallAudio | null>(null);
  const callAliveRef = useRef(true);
  const noteRecording = !!noteMeetingId && recorder.meetingId === noteMeetingId;
  const notesByOther = !noteRecording && !!call.meeting.notesBy;

  /** 停止本机录音。通话结束、断线时服务器自己会接着整理，不用另外通知 */
  const stopBoundNoteRecorder = useCallback(() => {
    const boundId = noteMeetingIdRef.current;
    noteMeetingIdRef.current = null;
    setNoteMeetingId(null);
    const audio = callAudioRef.current;
    callAudioRef.current = null;
    // 先让录音收下最后一段，再撤声音
    void (boundId ? useRecorder.getState().stop(boundId).catch(() => undefined) : Promise.resolve()).then(() => audio?.stop());
  }, []);

  const canShare = canStartScreenShare() && call.rtc.canScreenShare;
  const startedAt = call.meeting.startedAt || call.meeting.createdAt;

  useEffect(() => {
    const tick = () => setElapsedMs(Date.now() - startedAt);
    tick();
    const id = window.setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [startedAt]);

  const rebuildTracks = useCallback((room: Room) => {
    const participants: Participant[] = [room.localParticipant, ...room.remoteParticipants.values()];
    const nextSlots: TrackSlot[] = [];
    let nextScreen: ScreenSlot | null = null;
    const nextAudios: RemoteTrack[] = [];

    for (const p of participants) {
      const isLocal = p === room.localParticipant;
      let camTrack: Track | null = null;
      let micMuted = true;
      for (const pub of p.trackPublications.values()) {
        if (pub.source === Track.Source.Camera && pub.track && !pub.isMuted) {
          camTrack = pub.track;
        }
        if (pub.source === Track.Source.Microphone) {
          micMuted = pub.isMuted || !pub.track;
          if (!isLocal && pub.track && pub.track.kind === Track.Kind.Audio) {
            nextAudios.push(pub.track as RemoteTrack);
          }
        }
        if (pub.source === Track.Source.ScreenShare && pub.track && !pub.isMuted) {
          nextScreen = {
            identity: p.identity,
            name: p.name || p.identity,
            isLocal,
            track: pub.track,
          };
        }
      }
      nextSlots.push({
        id: p.identity,
        identity: p.identity,
        name: p.name || p.identity,
        isLocal,
        speaking: p.isSpeaking,
        micMuted,
        videoTrack: camTrack,
      });
    }
    setSlots(nextSlots);
    setScreenSlot(nextScreen);
    setRemoteAudios(nextAudios);
    setScreenOn(!!room.localParticipant.isScreenShareEnabled);
    setMicOn(!!room.localParticipant.isMicrophoneEnabled);
    setCamOn(!!room.localParticipant.isCameraEnabled);
  }, []);

  // 建立 LiveKit 连接
  useEffect(() => {
    let alive = true;
    callAliveRef.current = true;
    const room = new Room({ adaptiveStream: true, dynacast: true });
    roomRef.current = room;
    setConnState("connecting");
    let hb: number | null = null;
    const stopHeartbeat = () => {
      if (hb !== null) {
        clearInterval(hb);
        hb = null;
      }
    };

    const refresh = () => { if (alive) rebuildTracks(room); };
    const onLocalUnpub = (pub: LocalTrackPublication) => {
      if (pub.source === Track.Source.ScreenShare) {
        void HuddleAPI.releaseScreenShare(call.orgId, call.channelId, call.meeting.id, call.rtc.identity).catch(() => undefined);
      }
      refresh();
    };
    const onSub = (_t: RemoteTrack, _pub: RemoteTrackPublication, _p: RemoteParticipant) => refresh();

    room
      .on(RoomEvent.ParticipantConnected, refresh)
      .on(RoomEvent.ParticipantDisconnected, refresh)
      .on(RoomEvent.TrackSubscribed, onSub)
      .on(RoomEvent.TrackUnsubscribed, onSub)
      // 取消订阅的事件发出时，轨道还在列表里，那时重画会留下停在最后一帧的共享画面；撤下以后再画一次
      .on(RoomEvent.TrackUnpublished, refresh)
      .on(RoomEvent.TrackMuted, refresh)
      .on(RoomEvent.TrackUnmuted, refresh)
      .on(RoomEvent.LocalTrackPublished, refresh)
      .on(RoomEvent.LocalTrackUnpublished, onLocalUnpub)
      .on(RoomEvent.ActiveSpeakersChanged, refresh)
      .on(RoomEvent.Reconnecting, () => { if (alive) setConnState("reconnecting"); })
      .on(RoomEvent.Reconnected, () => { if (alive) { setConnState("connected"); refresh(); } })
      .on(RoomEvent.Disconnected, () => {
        // P1-11 / P0-08：永久断线时同步标记通话失效，停止心跳续租，并取消绑定到当前通话的纪要麦克风采集
        callAliveRef.current = false;
        stopHeartbeat();
        stopBoundNoteRecorder();
        if (alive) setConnState("error");
      });

    (async () => {
      try {
        await room.connect(call.rtc.url, call.rtc.token);
        if (!alive || isCallCancelled(call.meeting.id)) {
          void room.disconnect();
          if (isCallCancelled(call.meeting.id)) {
            void useHuddleStore.getState().leaveCall();
          }
          return;
        }
        setConnState("connected");
        // P1-12：通知 iOS 原生 CallKit 媒体连接已就绪，此时才真正 fulfill CXAnswerCallAction
        reportNativeCallResult(call.meeting.id, true);
        // 仅在真正连接成功后启动 30 秒续租心跳
        hb = window.setInterval(() => {
          void HuddleAPI.heartbeat(call.orgId, call.channelId, call.meeting.id, call.rtc.identity).catch(() => undefined);
        }, 30_000);
        await room.localParticipant.setMicrophoneEnabled(true)
          .then(() => {
            // P1-14：麦克风权限授出后重试启动 Android 前台通话服务（避免首次未授权时启动失败后缺失前台通知）
            if (alive) {
              void shellHuddle(true, {
                title: call.channelName,
                path: `/team/${encodeURIComponent(call.orgId)}/c/${encodeURIComponent(call.channelId)}`,
              });
            }
          })
          .catch(() => undefined);
        if (call.initialVideo) {
          await room.localParticipant.setCameraEnabled(true).catch(() => undefined);
        }
        refresh();
      } catch (e) {
        callAliveRef.current = false;
        stopHeartbeat();
        stopBoundNoteRecorder();
        reportNativeCallResult(call.meeting.id, false, errorText(e));
        if (!alive) return;
        setConnState("error");
      }
    })();

    return () => {
      alive = false;
      callAliveRef.current = false;
      stopHeartbeat();
      stopBoundNoteRecorder();
      roomRef.current = null;
      void room.disconnect();
    };
  }, [call.orgId, call.channelId, call.channelName, call.meeting.id, call.rtc.url, call.rtc.token, call.initialVideo, rebuildTracks, stopBoundNoteRecorder]);

  // P0-08 / R4-P0-03：若服务端将当前会议置为结束或将自己踢出，立刻标记通话失效并停止对应纪要录制
  const myActorId = call.rtc.identity.split("#")[0];
  useEffect(() => {
    const mePart = call.meeting.participants.find((p) => p.actorId === myActorId);
    if (
      call.meeting.status === "ended"
      || call.meeting.status === "missed"
      || call.meeting.status === "declined"
      || mePart?.state === "kicked"
    ) {
      callAliveRef.current = false;
      stopBoundNoteRecorder();
    }
  }, [call.meeting.status, call.meeting.participants, myActorId, stopBoundNoteRecorder]);

  // 被他人抢占屏幕共享时立刻停止本地推流
  useEffect(() => {
    if (!screenShareRevoked || screenShareRevoked.meetingId !== call.meeting.id) return;
    const room = roomRef.current;
    if (room?.localParticipant.isScreenShareEnabled) {
      void room.localParticipant.setScreenShareEnabled(false).catch(() => undefined);
    }
    setScreenOn(false);
    toast(t("{name} 已接管屏幕共享", { name: screenShareRevoked.by }));
  }, [screenShareRevoked, call.meeting.id]);

  const toggleMic = async () => {
    const room = roomRef.current;
    if (!room) return;
    try {
      await room.localParticipant.setMicrophoneEnabled(!micOn);
      rebuildTracks(room);
    } catch (e) {
      toast(errorText(e));
    }
  };

  const toggleCam = async () => {
    const room = roomRef.current;
    if (!room) return;
    try {
      await room.localParticipant.setCameraEnabled(!camOn);
      rebuildTracks(room);
    } catch (e) {
      toast(errorText(e));
    }
  };

  const toggleScreenShare = async () => {
    const room = roomRef.current;
    if (!room || !canShare) return;
    if (screenOn) {
      await room.localParticipant.setScreenShareEnabled(false).catch(() => undefined);
      await HuddleAPI.releaseScreenShare(call.orgId, call.channelId, call.meeting.id, call.rtc.identity).catch(() => undefined);
      rebuildTracks(room);
      return;
    }
    try {
      await HuddleAPI.claimScreenShare(call.orgId, call.channelId, call.meeting.id, false, call.rtc.identity);
    } catch (e) {
      if (e instanceof APIError && e.status === 409) {
        const sharer = call.meeting.screenSharerName || t("其他成员");
        const ok = await ask(t("{name} 正在共享屏幕，是否接管共享？", { name: sharer }), { confirm: t("接管共享") });
        if (!ok) return;
        try {
          await HuddleAPI.claimScreenShare(call.orgId, call.channelId, call.meeting.id, true, call.rtc.identity);
        } catch (err) {
          toast(errorText(err));
          return;
        }
      } else {
        toast(errorText(e));
        return;
      }
    }
    try {
      // D13：仅共享桌面/窗口画面，不共享系统音频（audio: false）
      await room.localParticipant.setScreenShareEnabled(true, { audio: false });
      rebuildTracks(room);
    } catch (e) {
      await HuddleAPI.releaseScreenShare(call.orgId, call.channelId, call.meeting.id, call.rtc.identity).catch(() => undefined);
      const msg = errorText(e);
      if (!/NotAllowedError|Permission denied|cancel/i.test(msg)) toast(msg);
    }
  };

  const toggleMeetingNotes = async () => {
    const room = roomRef.current;
    if (noteBusy || !room) return;
    setNoteBusy(true);
    const { orgId, channelId } = call, callId = call.meeting.id;
    const alive = () => callAliveRef.current && useHuddleStore.getState().activeCall?.meeting.id === callId;
    try {
      if (noteRecording) {
        stopBoundNoteRecorder();
        await HuddleAPI.stopNotes(orgId, channelId, callId);
        toast(notesStopped());
        return;
      }
      if (useRecorder.getState().meetingId) {
        toast(t("正在录另一场会议，先停止那边的录音"));
        return;
      }
      const { note, meeting } = await HuddleAPI.startNotes(orgId, channelId, callId, call.rtc.identity);
      if (!alive()) return;
      useHuddleStore.getState().setChannelMeeting(channelId, meeting);
      noteMeetingIdRef.current = note.id;
      setNoteMeetingId(note.id);
      try {
        const audio = callAudioRef.current = callAudio(room);
        await useRecorder.getState().start(note, false, { call: audio });
      } catch (e) {
        stopBoundNoteRecorder();
        await HuddleAPI.stopNotes(orgId, channelId, callId).catch(() => undefined);
        throw e;
      }
      // 启动录音的时候通话已经结束、被移出
      if (!alive()) { stopBoundNoteRecorder(); return; }
      if (useRecorder.getState().meetingId === note.id) toast(notesStarted());
    } catch (e) {
      toast(errorText(e));
    } finally {
      setNoteBusy(false);
    }
  };

  const handleRetry = async () => {
    setConnState("connecting");
    try { await rejoinCall(); } catch (e) { setConnState("error"); toast(errorText(e)); }
  };

  const handleLeave = async () => {
    callAliveRef.current = false;
    stopBoundNoteRecorder();
    await leaveCall();
  };

  const handleEndAll = async () => {
    if (!await ask(t("结束全员通话？所有参与者将被移出房间。"), { confirm: t("结束通话"), danger: true })) return;
    callAliveRef.current = false;
    stopBoundNoteRecorder();
    await endCall();
  };

  const participantCount = Math.max(slots.length, call.meeting.participants.filter((p) => p.state === "joined").length);
  const canEndAll = call.meeting.kind === "group_meeting" && call.meeting.startedBy === myActorId;

  // 对方还没接：放回铃音。对方那边已经在响了，不等媒体连上
  const calling = call.meeting.status === "ringing" && connState !== "error" && !slots.some((s) => !s.isLocal);
  useEffect(() => (calling ? startRingback() : undefined), [calling]);

  return (
    <>
      {remoteAudios.map((track) => <AudioTrackView key={track.sid ?? track.mediaStreamID} track={track} />)}
      {call.minimized ? (
        <div className="huddle-mini" role="region" aria-label={t("进行中的通话")}>
          <span className="huddle-live-dot" />
          <div className="huddle-mini-info" onClick={() => setMinimized(false)}>
            <strong>{call.channelName}</strong>
            <span>{t("{n} 人 · {time}", { n: participantCount, time: formatElapsed(elapsedMs) })}</span>
          </div>
          <div className="huddle-mini-btns">
            <button type="button" className="icon-btn sm" onClick={() => void toggleMic()} title={micOn ? t("静音") : t("取消静音")} aria-label={micOn ? t("静音") : t("取消静音")}>
              {micOn ? <Mic size={16} /> : <MicOff size={16} />}
            </button>
            <button type="button" className="icon-btn sm" onClick={() => setMinimized(false)} title={t("展开通话")} aria-label={t("展开通话")}>
              <Maximize2 size={16} />
            </button>
            <button type="button" className="icon-btn sm danger" onClick={() => void handleLeave()} title={t("挂断")} aria-label={t("挂断")}>
              <PhoneOff size={16} />
            </button>
          </div>
        </div>
      ) : (
        <div className="huddle-overlay" role="dialog" aria-label={t("音视频通话")}>
          <div className="huddle-head">
            <div className="huddle-head-left">
              <span className="huddle-live-dot" />
              <strong>{call.channelName}</strong>
              <span>
                {connState === "connecting" ? t("正在连接…")
                  : connState === "reconnecting" ? t("正在重连…")
                  : connState === "error" ? t("连接中断")
                  : call.meeting.status === "ringing" ? t("正在呼叫对方…")
                  : t("{n} 人 · {time}", { n: participantCount, time: formatElapsed(elapsedMs) })}
              </span>
            </div>
            <div className="huddle-head-right">
              <button type="button" className="btn sm" onClick={() => setMinimized(true)}>
                <Minimize2 size={14} />{t("收起小窗")}
              </button>
            </div>
          </div>

          {connState === "error" && (
            <div className="huddle-error" role="alert">
              <span>{t("连不上通话服务，请检查网络后重试")}</span>
              <button type="button" className="btn sm" onClick={() => void handleRetry()}>{t("重试")}</button>
            </div>
          )}

          {(noteRecording || notesByOther) && (
            <div className="huddle-notes" role="status">
              <span className="huddle-notes-dot" />
              {noteRecording ? notesMine() : notesNotice(call)}
            </div>
          )}

          <div className="huddle-stage">
            {screenSlot && <ScreenShareStage screen={screenSlot} />}
            <div className={`huddle-grid ${screenSlot ? "strip" : slots.length === 1 ? "one" : ""}`}>
              {slots.map((slot) => (
                <div key={slot.id} className={`huddle-tile ${slot.speaking ? "speaking" : ""}`}>
                  {slot.videoTrack ? (
                    <VideoTrackView track={slot.videoTrack} muted={slot.isLocal} />
                  ) : (
                    <span className={`huddle-tile-avatar ${avatarTone(slot.identity.split("#")[0])}`}>{avatarLetter(slot.name)}</span>
                  )}
                  <span className="huddle-tile-label">
                    {slot.micMuted && <MicOff size={12} />}
                    <span>{slot.isLocal ? `${slot.name} (${t("我")})` : slot.name}</span>
                  </span>
                </div>
              ))}
              {!slots.length && (
                <div className="huddle-tile">
                  <span className="huddle-tile-avatar">{avatarLetter(call.channelName)}</span>
                  <span className="huddle-tile-label">{t("正在连接…")}</span>
                </div>
              )}
            </div>
          </div>

          <div className="huddle-controls">
            <button type="button" className={`huddle-ctrl-btn ${micOn ? "on" : ""}`} onClick={() => void toggleMic()}>
              {micOn ? <Mic size={16} /> : <MicOff size={16} />}
              <span>{micOn ? t("静音") : t("取消静音")}</span>
            </button>
            <button type="button" className={`huddle-ctrl-btn ${camOn ? "on" : ""}`} onClick={() => void toggleCam()}>
              {camOn ? <Video size={16} /> : <VideoOff size={16} />}
              <span>{camOn ? t("关闭摄像头") : t("开启摄像头")}</span>
            </button>
            {isAndroidShell && (
              <button
                type="button"
                className={`huddle-ctrl-btn ${audioRoute === "speaker" || audioRoute === "bluetooth" ? "on" : ""}`}
                onClick={() => void cycleAudioRoute()}
                title={t("切换音频输出")}
              >
                {audioRoute === "bluetooth" ? <Bluetooth size={16} /> : audioRoute === "speaker" ? <Volume2 size={16} /> : <Smartphone size={16} />}
                <span>{audioRoute === "bluetooth" ? t("蓝牙") : audioRoute === "speaker" ? t("扬声器") : t("听筒")}</span>
              </button>
            )}
            {canShare && (
              <button type="button" className={`huddle-ctrl-btn ${screenOn ? "on" : ""}`} onClick={() => void toggleScreenShare()}>
                <MonitorUp size={16} />
                <span>{screenOn ? t("停止共享") : t("共享桌面/窗口")}</span>
              </button>
            )}
            <button
              type="button"
              className={`huddle-ctrl-btn ${noteRecording ? "rec" : ""}`}
              disabled={noteBusy || notesByOther || (!noteRecording && (connState !== "connected" || call.meeting.status !== "active"))}
              title={notesByOther ? notesNotice(call) : t("记录双方的声音，静音时不记自己的。停止或挂断后自动整理，只分享给参会人")}
              onClick={() => void toggleMeetingNotes()}
            >
              <FileText size={16} />
              <span>{noteRecording ? t("停止并整理纪要") : notesByOther ? t("正在记录纪要") : t("记录纪要")}</span>
            </button>
            {canEndAll && (
              <button type="button" className="huddle-ctrl-btn" onClick={() => void handleEndAll()}>
                <PhoneOff size={16} />
                <span>{t("结束全员通话")}</span>
              </button>
            )}
            <button type="button" className="huddle-ctrl-btn danger" onClick={() => void handleLeave()}>
              <PhoneOff size={16} />
              <span>{t("挂断")}</span>
            </button>
          </div>
        </div>
      )}
      {confirmNode}
    </>
  );
}

/** Apple 原生 LiveKit 媒体桥会话（Mac Catalyst + iOS）：
 *  - Web 继续负责服务端鉴权、30s 心跳续租、屏幕共享单人锁校验、退房/结束会议与 WS 状态同步（SSOT）；
 *  - Swift NativeHuddleManager 负责 LiveKit 媒体连接、音视频渲染与 Mac Catalyst ScreenCaptureKit 纯画面共享。 */
function NativeHuddleBridgeSession({ call }: { call: ActiveHuddle }) {
  const leaveCall = useHuddleStore((s) => s.leaveCall);
  const endCall = useHuddleStore((s) => s.endCall);
  const rejoinCall = useHuddleStore((s) => s.rejoinCall);
  const screenShareRevoked = useHuddleStore((s) => s.screenShareRevoked);

  const myActorId = call.rtc.identity.split("#")[0];
  const canEndAll = call.meeting.kind === "group_meeting" && call.meeting.startedBy === myActorId;
  const joinedCount = Math.max(1, call.meeting.participants.filter((p) => p.state === "joined").length);
  const canShare = canStartScreenShare() && call.rtc.canScreenShare;
  const startedAt = call.meeting.startedAt || call.meeting.createdAt;
  const latestCallRef = useRef(call);
  latestCallRef.current = call;
  // 断线后原生那边没有名字可显示，由这里给；自己以前那次共享还没撤下时，不用问要不要接管自己
  const names = Object.fromEntries(call.meeting.participants.map((p) => [p.actorId, p.name]));
  const namesKey = JSON.stringify(names);
  // 别人在记录纪要：原生界面显示提示，自己不能再开一份
  const notesByOther = !!call.meeting.notesBy && call.meeting.notesBy !== myActorId;
  const notesText = !call.meeting.notesBy ? "" : notesByOther ? notesNotice(call) : notesMine();
  const sharerName = call.meeting.screenSharerId === myActorId ? "" : call.meeting.screenSharerName ?? "";

  // 建立原生 LiveKit 会话并监听原生事件回传
  useEffect(() => {
    let alive = true;
    let hb: number | null = null;
    const stopHeartbeat = () => {
      if (hb !== null) {
        clearInterval(hb);
        hb = null;
      }
    };

    const onNativeEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<Record<string, unknown> | undefined>).detail;
      if (!detail || detail.meetingId !== call.meeting.id) return;
      const type = String(detail.type ?? "");

      if (type === "connected") {
        stopHeartbeat();
        if (!alive || isCallCancelled(call.meeting.id)) {
          postNativeHuddle({ action: "disconnect", meetingId: call.meeting.id });
          if (isCallCancelled(call.meeting.id)) {
            void leaveCall();
          }
          return;
        }
        hb = window.setInterval(() => {
          void HuddleAPI.heartbeat(call.orgId, call.channelId, call.meeting.id, call.rtc.identity).catch(() => undefined);
        }, 30_000);
        return;
      }

      if (type === "error") {
        // 原因和「重试」由原生界面显示；停止续租，服务器过一会儿把这边标成离开
        stopHeartbeat();
        return;
      }

      if (type === "retry") {
        void rejoinCall().catch((e) => {
          if (useHuddleStore.getState().activeCall?.meeting.id !== call.meeting.id) toast(errorText(e));
          else postNativeHuddle({ action: "retryFailed", meetingId: call.meeting.id, error: errorText(e) });
        });
        return;
      }

      // 录音在原生那边，开始、停止由服务器记着。停止后整理和分享也在服务器上
      if (type === "notesStart") {
        void HuddleAPI.startNotes(call.orgId, call.channelId, call.meeting.id, call.rtc.identity).then(({ note, meeting }) => {
          useHuddleStore.getState().setChannelMeeting(call.channelId, meeting);
          postNativeHuddle({ action: "notesStart", meetingId: call.meeting.id, noteMeetingId: note.id, message: notesStarted() });
        }).catch((e) => postNativeHuddle({ action: "notesResult", meetingId: call.meeting.id, error: errorText(e) }));
        return;
      }

      if (type === "notesStop") {
        void HuddleAPI.stopNotes(call.orgId, call.channelId, call.meeting.id)
          .then(() => postNativeHuddle({ action: "notesResult", meetingId: call.meeting.id, message: detail.silent ? "" : notesStopped() }))
          .catch((e) => postNativeHuddle({ action: "notesResult", meetingId: call.meeting.id, error: errorText(e) }));
        return;
      }

      if (type === "disconnected") {
        stopHeartbeat();
        void leaveCall();
        return;
      }

      if (type === "endAll") {
        stopHeartbeat();
        void endCall();
        return;
      }

      if (type === "minimized") {
        const minimized = Boolean(detail.minimized);
        useHuddleStore.setState((s) => (
          s.activeCall && s.activeCall.meeting.id === call.meeting.id
            ? { activeCall: { ...s.activeCall, minimized } }
            : s
        ));
        return;
      }

      if (type === "claimScreenShare") {
        const requestId = String(detail.requestId ?? "");
        const force = Boolean(detail.force);
        if (!requestId) return;
        void (async () => {
          try {
            await HuddleAPI.claimScreenShare(call.orgId, call.channelId, call.meeting.id, force, call.rtc.identity);
            postNativeHuddle({
              action: "screenShareClaimResult",
              meetingId: call.meeting.id,
              requestId,
              ok: true,
              conflict: false,
            });
          } catch (e) {
            if (e instanceof APIError && e.status === 409) {
              const sharer = latestCallRef.current.meeting.screenSharerName || t("其他成员");
              postNativeHuddle({
                action: "screenShareClaimResult",
                meetingId: call.meeting.id,
                requestId,
                ok: false,
                conflict: true,
                currentSharerName: sharer,
              });
            } else {
              postNativeHuddle({
                action: "screenShareClaimResult",
                meetingId: call.meeting.id,
                requestId,
                ok: false,
                conflict: false,
                error: errorText(e),
              });
            }
          }
        })();
        return;
      }

      if (type === "releaseScreenShare") {
        void HuddleAPI.releaseScreenShare(call.orgId, call.channelId, call.meeting.id, call.rtc.identity).catch(() => undefined);
      }
    };

    window.addEventListener("ardelva-native-huddle", onNativeEvent);

    postNativeHuddle({
      action: "connect",
      meetingId: call.meeting.id,
      orgId: call.orgId,
      channelId: call.channelId,
      channelName: call.channelName,
      kind: call.meeting.kind,
      status: call.meeting.status,
      initialVideo: call.initialVideo,
      canScreenShare: canShare,
      canEndAll,
      rtcUrl: call.rtc.url,
      rtcToken: call.rtc.token,
      rtcIdentity: call.rtc.identity,
      startedAt,
      participantCount: joinedCount,
      screenSharerName: sharerName,
      names,
    });

    return () => {
      alive = false;
      stopHeartbeat();
      window.removeEventListener("ardelva-native-huddle", onNativeEvent);
      // 还是同一个通话（重试换了凭证）：接着的 connect 会换过去，这里断开会把通话界面和系统通话一起关掉
      if (useHuddleStore.getState().activeCall?.meeting.id !== call.meeting.id) {
        postNativeHuddle({ action: "disconnect", meetingId: call.meeting.id });
      }
    };
  }, [call.orgId, call.channelId, call.channelName, call.meeting.id, call.rtc.url, call.rtc.token, call.rtc.identity, call.initialVideo, canShare, leaveCall, endCall, rejoinCall]);

  // 同步服务端会议状态与人数更新到原生界面
  useEffect(() => {
    const mePart = call.meeting.participants.find((p) => p.actorId === myActorId);
    if (
      call.meeting.status === "ended"
      || call.meeting.status === "missed"
      || call.meeting.status === "declined"
      || mePart?.state === "kicked"
    ) {
      postNativeHuddle({ action: "disconnect", meetingId: call.meeting.id });
      return;
    }
    postNativeHuddle({
      action: "updateMeta",
      meetingId: call.meeting.id,
      status: call.meeting.status,
      participantCount: joinedCount,
      screenSharerName: sharerName,
      canEndAll,
      names,
      notesByOther,
      notesNotice: notesText,
    });
  }, [call.meeting.id, call.meeting.status, call.meeting.participants, notesByOther, notesText, sharerName, namesKey, joinedCount, canEndAll, myActorId]);

  // 被他人抢占屏幕共享时通知原生立即停止采集并取消推流
  useEffect(() => {
    if (!screenShareRevoked || screenShareRevoked.meetingId !== call.meeting.id) return;
    postNativeHuddle({
      action: "screenShareRevoked",
      meetingId: call.meeting.id,
      by: screenShareRevoked.by,
    });
  }, [screenShareRevoked, call.meeting.id]);

  return null;
}

export function HuddleOverlay() {
  const incomingCall = useHuddleStore((s) => s.incomingCall);
  const activeCall = useHuddleStore((s) => s.activeCall);
  const acceptIncoming = useHuddleStore((s) => s.acceptIncoming);
  const declineIncoming = useHuddleStore((s) => s.declineIncoming);
  const [busy, setBusy] = useState(false);
  const native = getNativeHuddleBridge();
  const useNativeHuddle = !!native;
  // iPhone 上来电一律用系统的来电界面；Mac App 的通话界面盖住整个网页，通话中的来电也由原生画
  const nativeWaiting = !!native?.incomingUI || (!!activeCall && !!native?.callWaiting);

  useEffect(() => {
    if (!nativeWaiting || !incomingCall) return;
    const { meetingId } = incomingCall;
    const onNativeEvent = (event: Event) => {
      const detail = (event as CustomEvent<Record<string, unknown>>).detail;
      if (detail?.meetingId !== meetingId) return;
      if (detail.type === "declineIncoming") void declineIncoming();
      if (detail.type === "acceptIncoming") {
        void acceptIncoming().catch((e) => postNativeHuddle({ action: "incomingFailed", meetingId, message: errorText(e) }));
      }
    };
    window.addEventListener("ardelva-native-huddle", onNativeEvent);
    postNativeHuddle({
      action: "incoming", meetingId, orgId: incomingCall.orgId, channelId: incomingCall.channelId,
      callerName: incomingCall.callerName, kind: incomingCall.kind,
    });
    return () => {
      window.removeEventListener("ardelva-native-huddle", onNativeEvent);
      postNativeHuddle({ action: "incomingEnded", meetingId });
    };
  }, [nativeWaiting, incomingCall, acceptIncoming, declineIncoming]);

  return (
    <>
      {incomingCall && !nativeWaiting && (
        <div className={"huddle-ring" + (activeCall ? " waiting" : "")} role="alertdialog" aria-label={t("收到通话邀请")}>
          <div className="huddle-ring-head">
            <span className="huddle-ring-avatar">{avatarLetter(incomingCall.callerName)}</span>
            <div className="huddle-ring-meta">
              <strong>{incomingCall.callerName}</strong>
              <span>{incomingCall.kind === "direct_video" ? t("邀请你进行视频通话") : t("邀请你进行语音通话")}</span>
            </div>
          </div>
          <div className="huddle-ring-actions">
            <button
              type="button"
              className="btn danger"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try { await declineIncoming(); } finally { setBusy(false); }
              }}
            >
              <PhoneOff size={14} />{t("拒绝")}
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try { await acceptIncoming(); } catch (e) { toast(errorText(e)); } finally { setBusy(false); }
              }}
            >
              {incomingCall.kind === "direct_video" ? <Video size={14} /> : <Phone size={14} />}
              {!canCall() ? t("在浏览器里接听") : activeCall ? t("挂断并接听") : t("接听")}
            </button>
          </div>
        </div>
      )}
      {activeCall && (useNativeHuddle
        ? <NativeHuddleBridgeSession call={activeCall} />
        : <ActiveHuddleSession call={activeCall} />
      )}
    </>
  );
}
