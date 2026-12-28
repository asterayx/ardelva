// 外部 WebRTC 媒体服务适配抽象（D12）：首发适配 LiveKit，云端与私有化共用两层配置（部署级默认 + 组织级加密覆盖）

export type RtcProviderKind = "livekit";
export type RtcClientPlatform = "desktop" | "mobile";

export interface ResolvedRtcConfig {
  provider: RtcProviderKind;
  /** 客户端 SDK 连接地址（wss:// 或 ws://） */
  url: string;
  /** 服务端 API 地址（https:// 或 http://） */
  httpUrl: string;
  apiKey: string;
  apiSecret: string;
  source: "org" | "default";
  serviceId?: string;
}

export interface RtcTokenParams {
  roomName: string;
  identity: string;
  name: string;
  platform: RtcClientPlatform;
  /** P0-06：服务端默认仅授予摄像头与麦克风；只有持有房间屏幕共享锁的桌面端才允许授予 screen_share */
  grantScreenShare?: boolean;
  metadata?: string;
  ttlSec?: number;
}

export interface RtcTokenResult {
  provider: RtcProviderKind;
  url: string;
  token: string;
  roomName: string;
  identity: string;
  canScreenShare: boolean;
}

export interface RtcWebhookEvent {
  eventId?: string;
  event: string;
  roomName: string;
  roomSid?: string;
  roomMetadata?: string;
  participantIdentity?: string;
  participantSid?: string;
  createdAt?: number;
}

export interface RtcAdapter {
  readonly providerKind: RtcProviderKind;
  readonly clientUrl: string;
  issueToken(params: RtcTokenParams): Promise<RtcTokenResult>;
  updateParticipantPermissions(
    roomName: string,
    identity: string,
    canPublishSources: string[],
    opts?: { allowNotFound?: boolean },
  ): Promise<void>;
  getParticipant(roomName: string, identity: string): Promise<{ sid: string; identity: string; state?: string } | null>;
  removeParticipant(roomName: string, identity: string): Promise<void>;
  deleteRoom(roomName: string): Promise<void>;
  testConnection(): Promise<{ ok: boolean; rooms?: number; error?: string }>;
  verifyWebhook(rawBody: string, authHeader: string | null): Promise<RtcWebhookEvent | null>;
}

/** 规范化 LiveKit 地址，分别得到客户端 WS 地址与服务端 Twirp HTTP 地址 */
export function normalizeLiveKitUrls(raw: string): { wsUrl: string; httpUrl: string } | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  if (!u.hostname || u.username || u.password) return null;
  const proto = u.protocol.toLowerCase();
  if (proto !== "wss:" && proto !== "ws:" && proto !== "https:" && proto !== "http:") return null;
  const secure = proto === "wss:" || proto === "https:";
  const path = u.pathname === "/" ? "" : u.pathname.replace(/\/+$/, "");
  return {
    wsUrl: `${secure ? "wss:" : "ws:"}//${u.host}${path}`,
    httpUrl: `${secure ? "https:" : "http:"}//${u.host}${path}`,
  };
}

/** 按端区分 LiveKit 推流能力（D4/D13/P0-06）：初始仅开放 camera/microphone，桌面端仅在取得服务端屏幕共享锁后追加 screen_share，永不授予 screen_share_audio */
export function canPublishSourcesFor(platform: RtcClientPlatform, grantScreenShare = false): string[] {
  return platform === "desktop" && grantScreenShare
    ? ["camera", "microphone", "screen_share"]
    : ["camera", "microphone"];
}

/** 从部署级环境变量解析默认 RTC 配置 */
export function resolveDeploymentRtcConfig(env: {
  DEFAULT_RTC_PROVIDER?: string;
  DEFAULT_RTC_URL?: string;
  DEFAULT_RTC_API_KEY?: string;
  DEFAULT_RTC_API_SECRET?: string;
}): ResolvedRtcConfig | null {
  const providerRaw = (env.DEFAULT_RTC_PROVIDER ?? "livekit").trim().toLowerCase();
  if (providerRaw && providerRaw !== "livekit") return null;
  const urls = normalizeLiveKitUrls(env.DEFAULT_RTC_URL ?? "");
  const apiKey = (env.DEFAULT_RTC_API_KEY ?? "").trim();
  const apiSecret = (env.DEFAULT_RTC_API_SECRET ?? "").trim();
  if (!urls || !apiKey || !apiSecret) return null;
  return {
    provider: "livekit",
    url: urls.wsUrl,
    httpUrl: urls.httpUrl,
    apiKey,
    apiSecret,
    source: "default",
  };
}
