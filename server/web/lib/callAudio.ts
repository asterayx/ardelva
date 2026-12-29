// 通话纪要的录音来源：自己的麦克风和其他人的声音各合成一路，直接取通话里的声音，不另开麦克风。
// 所以静音时自己这一路没有声音；中途有人加入、离开、换麦克风，也跟着接上、撤下。
import { RoomEvent, Track, type Room } from "livekit-client";

export interface CallAudio { mic: MediaStream; others: MediaStream; stop: () => void }

export function callAudio(room: Room): CallAudio {
  const ctx = new AudioContext();
  void ctx.resume();
  const mic = ctx.createMediaStreamDestination(), others = ctx.createMediaStreamDestination();
  const nodes = new Map<MediaStreamTrack, MediaStreamAudioSourceNode>();
  const sync = () => {
    const now = new Map<MediaStreamTrack, AudioNode>();
    for (const p of [room.localParticipant, ...room.remoteParticipants.values()]) {
      const track = p.getTrackPublication(Track.Source.Microphone)?.track?.mediaStreamTrack;
      if (track?.readyState === "live") now.set(track, p === room.localParticipant ? mic : others);
    }
    for (const [track, node] of nodes) if (!now.has(track)) { node.disconnect(); nodes.delete(track); }
    for (const [track, to] of now) {
      if (nodes.has(track)) continue;
      const node = ctx.createMediaStreamSource(new MediaStream([track]));
      node.connect(to);
      nodes.set(track, node);
    }
  };
  const events = [RoomEvent.TrackSubscribed, RoomEvent.TrackUnsubscribed, RoomEvent.LocalTrackPublished, RoomEvent.LocalTrackUnpublished,
    RoomEvent.TrackMuted, RoomEvent.TrackUnmuted, RoomEvent.ActiveDeviceChanged] as const;
  for (const e of events) room.on(e, sync);
  // 换麦克风、断线重连时换了声音轨道，不一定有事件
  const timer = window.setInterval(sync, 1000);
  sync();
  return {
    mic: mic.stream,
    others: others.stream,
    stop: () => {
      window.clearInterval(timer);
      for (const e of events) room.off(e, sync);
      void ctx.close().catch(() => undefined);
    },
  };
}
