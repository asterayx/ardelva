// LiveKit 服务端适配（纯 Web Crypto HS256 JWT + Twirp HTTP API + Webhook 验签），零原生依赖，云端与私有化 workerd 通用
import { safeFetch, NetGuardError } from "../netguard";
import {
  canPublishSourcesFor,
  type ResolvedRtcConfig,
  type RtcAdapter,
  type RtcTokenParams,
  type RtcTokenResult,
  type RtcWebhookEvent,
} from "./adapter";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function b64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str: string): Uint8Array {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64Encode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function signHs256Jwt(payload: Record<string, unknown>, secret: string): Promise<string> {
  const header = b64urlEncode(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body = b64urlEncode(encoder.encode(JSON.stringify(payload)));
  const data = `${header}.${body}`;
  const key = await importHmacKey(secret);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(data)));
  return `${data}.${b64urlEncode(sig)}`;
}

export async function verifyHs256Jwt(token: string, secret: string): Promise<Record<string, unknown> | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  let header: { alg?: string };
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(decoder.decode(b64urlDecode(parts[0])));
    payload = JSON.parse(decoder.decode(b64urlDecode(parts[1])));
  } catch {
    return null;
  }
  if (header.alg !== "HS256") return null;
  const key = await importHmacKey(secret);
  const expected = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(`${parts[0]}.${parts[1]}`)));
  const actual = b64urlDecode(parts[2]);
  if (!constantTimeEqual(expected, actual)) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp === "number" && payload.exp < nowSec - 10) return null;
  if (typeof payload.nbf === "number" && payload.nbf > nowSec + 30) return null;
  return payload;
}

export class LiveKitTwirpError extends Error {
  readonly method: string;
  readonly status: number;
  readonly twirpCode: string | null;
  readonly twirpMsg: string | null;

  constructor(method: string, status: number, twirpCode: string | null, twirpMsg: string | null, rawBody: string) {
    const detail = twirpMsg ? twirpMsg.slice(0, 200) : rawBody ? rawBody.slice(0, 200) : "";
    super(`LiveKit ${method} HTTP ${status}${twirpCode ? ` (${twirpCode})` : ""}${detail ? `: ${detail}` : ""}`);
    this.name = "LiveKitTwirpError";
    this.method = method;
    this.status = status;
    this.twirpCode = twirpCode;
    this.twirpMsg = twirpMsg;
  }
}

/** R4-P0-04：仅认可 LiveKit Twirp 结构化 404 + code="not_found"，严禁把路由错误（bad_route）或网关 HTML 404 误判为参与者/房间不存在 */
export function isTwirpNotFound(err: unknown): boolean {
  return err instanceof LiveKitTwirpError && err.status === 404 && err.twirpCode === "not_found";
}

export class LiveKitAdapter implements RtcAdapter {
  readonly providerKind = "livekit" as const;
  readonly clientUrl: string;
  private readonly httpUrl: string;
  private readonly apiKey: string;
  private readonly apiSecret: string;

  constructor(config: ResolvedRtcConfig) {
    this.clientUrl = config.url;
    this.httpUrl = config.httpUrl;
    this.apiKey = config.apiKey;
    this.apiSecret = config.apiSecret;
  }

  async issueToken(params: RtcTokenParams): Promise<RtcTokenResult> {
    const nowSec = Math.floor(Date.now() / 1000);
    // P1-10：保持短 TTL（默认 600 秒 / 10 分钟，上限 900 秒），缩小撤权后残留窗口
    const ttl = Math.max(60, Math.min(900, params.ttlSec ?? 600));
    const sources = canPublishSourcesFor(params.platform, !!params.grantScreenShare);
    const payload: Record<string, unknown> = {
      iss: this.apiKey,
      sub: params.identity,
      name: params.name,
      nbf: nowSec - 5,
      exp: nowSec + ttl,
      jti: `${params.identity}-${nowSec}-${crypto.randomUUID().slice(0, 8)}`,
      video: {
        roomJoin: true,
        room: params.roomName,
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
        canPublishSources: sources,
      },
    };
    if (params.metadata) payload.metadata = params.metadata;
    const token = await signHs256Jwt(payload, this.apiSecret);
    return {
      provider: "livekit",
      url: this.clientUrl,
      token,
      roomName: params.roomName,
      identity: params.identity,
      canScreenShare: params.platform === "desktop",
    };
  }

  private async adminToken(videoGrant: Record<string, unknown>): Promise<string> {
    const nowSec = Math.floor(Date.now() / 1000);
    return signHs256Jwt(
      {
        iss: this.apiKey,
        nbf: nowSec - 5,
        exp: nowSec + 120,
        video: videoGrant,
      },
      this.apiSecret,
    );
  }

  private async twirp<T = unknown>(method: string, body: Record<string, unknown>, videoGrant: Record<string, unknown>): Promise<T> {
    const jwt = await this.adminToken(videoGrant);
    const res = await safeFetch(`${this.httpUrl}/twirp/livekit.RoomService/${method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      let twirpCode: string | null = null;
      let twirpMsg: string | null = null;
      if (txt) {
        try {
          const parsed = JSON.parse(txt) as { code?: unknown; msg?: unknown };
          if (typeof parsed?.code === "string" && parsed.code.trim()) {
            twirpCode = parsed.code.trim().toLowerCase();
          }
          if (typeof parsed?.msg === "string" && parsed.msg.trim()) {
            twirpMsg = parsed.msg.trim();
          }
        } catch {}
      }
      throw new LiveKitTwirpError(method, res.status, twirpCode, twirpMsg, txt);
    }
    const text = await res.text();
    return (text ? JSON.parse(text) : {}) as T;
  }

  /**
   * NEW-P0-01 / P0-06：由服务端通过 LiveKit Twirp UpdateParticipant 授予或收回屏幕共享权限。
   * 必须传递 protobuf 枚举名（CAMERA / MICROPHONE / SCREEN_SHARE），禁止传小写（protojson DiscardUnknown 会将其丢弃为空数组，导致 LiveKit 放开全部来源含 SCREEN_SHARE_AUDIO）。
   */
  async updateParticipantPermissions(
    roomName: string,
    identity: string,
    canPublishSources: string[],
    opts?: { allowNotFound?: boolean },
  ): Promise<void> {
    const map: Record<string, "CAMERA" | "MICROPHONE" | "SCREEN_SHARE"> = {
      camera: "CAMERA",
      CAMERA: "CAMERA",
      microphone: "MICROPHONE",
      MICROPHONE: "MICROPHONE",
      screen_share: "SCREEN_SHARE",
      SCREEN_SHARE: "SCREEN_SHARE",
    };
    const protoSources: ("CAMERA" | "MICROPHONE" | "SCREEN_SHARE")[] = [];
    for (const s of canPublishSources) {
      const mapped = map[s];
      if (mapped && !protoSources.includes(mapped)) protoSources.push(mapped);
    }
    if (protoSources.length === 0) {
      throw new Error("LiveKit UpdateParticipant: canPublishSources cannot be empty");
    }
    const allowNotFound = opts?.allowNotFound ?? !protoSources.includes("SCREEN_SHARE");
    try {
      await this.twirp(
        "UpdateParticipant",
        {
          room: roomName,
          identity,
          permission: {
            canPublish: true,
            canSubscribe: true,
            canPublishData: true,
            canPublishSources: protoSources,
          },
        },
        { roomAdmin: true, room: roomName },
      );
    } catch (e) {
      if (allowNotFound && isTwirpNotFound(e)) return;
      throw e;
    }
  }

  async getParticipant(roomName: string, identity: string): Promise<{ sid: string; identity: string; state?: string } | null> {
    try {
      const res = await this.twirp<{ sid?: string; identity?: string; state?: string }>(
        "GetParticipant",
        { room: roomName, identity },
        { roomAdmin: true, room: roomName },
      );
      if (!res?.sid) return null;
      return { sid: String(res.sid), identity: String(res.identity ?? identity), state: res.state ? String(res.state) : undefined };
    } catch (e) {
      if (isTwirpNotFound(e)) return null;
      throw e;
    }
  }

  async removeParticipant(roomName: string, identity: string): Promise<void> {
    try {
      await this.twirp("RemoveParticipant", { room: roomName, identity }, { roomAdmin: true, room: roomName });
    } catch (e) {
      // 房间或参与者已离开时（结构化 Twirp not_found）视作成功
      if (isTwirpNotFound(e)) return;
      throw e;
    }
  }

  async deleteRoom(roomName: string): Promise<void> {
    try {
      await this.twirp("DeleteRoom", { room: roomName }, { roomCreate: true, roomAdmin: true, room: roomName });
    } catch (e) {
      if (isTwirpNotFound(e)) return;
      throw e;
    }
  }

  async testConnection(): Promise<{ ok: boolean; rooms?: number; error?: string }> {
    try {
      const res = await this.twirp<{ rooms?: unknown[] }>("ListRooms", {}, { roomList: true });
      return { ok: true, rooms: Array.isArray(res.rooms) ? res.rooms.length : 0 };
    } catch (e) {
      if (e instanceof LiveKitTwirpError) return { ok: false, error: e.status === 401 || e.status === 403
        ? "API Key 或 API Secret 不对" : `这个地址不是可用的 LiveKit 服务（HTTP ${e.status}）` };
      if (e instanceof NetGuardError) return { ok: false, error: e.message };
      console.error("[livekit] test connection failed", e);
      return { ok: false, error: "连不上这个 LiveKit 地址，请检查地址是否正确、服务器能不能访问它" };
    }
  }

  async verifyWebhook(rawBody: string, authHeader: string | null): Promise<RtcWebhookEvent | null> {
    if (!authHeader) return null;
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!token) return null;
    const claims = await verifyHs256Jwt(token, this.apiSecret);
    if (!claims || claims.iss !== this.apiKey) return null;
    // P1-11：按 LiveKit Webhook JWT 规范要求有效时间窗（exp 必填，nbf/iat 不可偏离当前时间）
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) return null;
    if (claims.exp < nowSec - 30 || claims.exp > nowSec + 3600) return null;
    if (typeof claims.nbf === "number") {
      if (!Number.isFinite(claims.nbf) || claims.nbf > nowSec + 60 || claims.nbf < nowSec - 3600) return null;
    }
    if (typeof claims.iat === "number") {
      if (!Number.isFinite(claims.iat) || claims.iat > nowSec + 60 || claims.iat < nowSec - 600) return null;
    }
    const claimedSha = typeof claims.sha256 === "string" ? claims.sha256.trim() : "";
    if (!claimedSha) return null;
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(rawBody)));
    const expectedB64 = b64Encode(digest);
    const expectedB64Url = b64urlEncode(digest);
    const claimedBytes = encoder.encode(claimedSha);
    const matchB64 = constantTimeEqual(claimedBytes, encoder.encode(expectedB64));
    const matchB64Url = constantTimeEqual(claimedBytes, encoder.encode(expectedB64Url));
    if (!matchB64 && !matchB64Url) return null;
    let parsed: {
      id?: string;
      event?: string;
      room?: { name?: string; sid?: string; metadata?: string };
      participant?: { identity?: string; sid?: string };
      createdAt?: number | string;
    };
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return null;
    }
    const event = String(parsed.event ?? "");
    const roomName = String(parsed.room?.name ?? "");
    if (!event || !roomName) return null;
    const createdAtRaw = parsed.createdAt !== undefined && parsed.createdAt !== null && String(parsed.createdAt).trim() !== ""
      ? Number(parsed.createdAt)
      : undefined;
    const createdAt = createdAtRaw !== undefined && Number.isFinite(createdAtRaw)
      ? (createdAtRaw > 1e12 ? createdAtRaw : createdAtRaw * 1000)
      : undefined;
    if (createdAt !== undefined && Math.abs(Date.now() - createdAt) > 10 * 60_000) return null;
    const participantSid = typeof parsed.participant?.sid === "string" && parsed.participant.sid.trim()
      ? parsed.participant.sid.trim()
      : undefined;
    const roomSid = typeof parsed.room?.sid === "string" && parsed.room.sid.trim()
      ? parsed.room.sid.trim()
      : undefined;
    return {
      eventId: typeof parsed.id === "string" && parsed.id.trim()
        ? parsed.id.trim()
        : `${event}:${roomName}:${parsed.participant?.identity ?? ""}:${participantSid ?? ""}:${createdAt ?? ""}:${claimedSha.slice(0, 16)}`,
      event,
      roomName,
      ...(roomSid ? { roomSid } : {}),
      roomMetadata: typeof parsed.room?.metadata === "string" ? parsed.room.metadata : undefined,
      participantIdentity: typeof parsed.participant?.identity === "string" ? parsed.participant.identity : undefined,
      ...(participantSid ? { participantSid } : {}),
      createdAt,
    };
  }
}

export function createRtcAdapter(config: ResolvedRtcConfig): RtcAdapter {
  return new LiveKitAdapter(config);
}
