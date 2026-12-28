// 多通道移动端推送（零外部依赖，基于 Web Crypto API，Cloudflare Workers 与私有化 workerd 通用）：
// 1. iOS APNs Alert（apns）：常规消息、待办、紧急邮件、无 VoIP 令牌时的来电降级提醒
// 2. iOS PushKit VoIP（apns_voip）：仅用于来电响铃（call_invite）与多端停铃（call_handled），严禁发送普通文本通知
// 3. Google Play Android FCM HTTP v1（fcm）：使用服务账号 RS256 JWT 换取 OAuth2 令牌，区分高优数据来电与普通通知
// 4. 非 GMS / 国产 Android 自建保活（selfhost）：走 OrgHub 持久 WebSocket + 前台保活服务，不经第三方推送网关

import { base64ToBytes, bytesToBase64 } from "./secure";

const enc = new TextEncoder();
const b64url = (u: Uint8Array) =>
  bytesToBase64(u).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export type PushChannel = "apns" | "apns_voip" | "fcm" | "selfhost";
export type PushPlatform = "ios" | "android" | "windows" | "web";
export type PushKind = "done" | "client_call" | "note" | "im" | "call_invite" | "call_handled";

export interface PushDevice {
  token: string;
  environment: string;
  sessionId?: string | null;
  channel?: PushChannel;
  platform?: PushPlatform;
}

export interface MultiPushConfig {
  apns?: {
    key?: string;
    keyId?: string;
    teamId?: string;
    topic?: string;
    voipTopic?: string;
  };
  fcm?: {
    projectId?: string;
    clientEmail?: string;
    privateKey?: string;
  };
}

export interface PushMessage {
  kind: PushKind;
  title: string;
  body: string;
  extra: Record<string, unknown>;
  /** 用于 call_invite / call_handled 的消息存活秒数（默认来电 45 秒，停铃 15 秒） */
  ttlSec?: number;
}

export function apnsConfigured(cfg?: MultiPushConfig["apns"]): cfg is {
  key: string;
  keyId: string;
  teamId: string;
  topic: string;
  voipTopic?: string;
} {
  return !!(cfg?.key && cfg?.keyId && cfg?.teamId && cfg?.topic);
}

export function fcmConfigured(cfg?: MultiPushConfig["fcm"]): cfg is {
  projectId: string;
  clientEmail: string;
  privateKey: string;
} {
  return !!(cfg?.projectId && cfg?.clientEmail && cfg?.privateKey);
}

export function anyPushConfigured(cfg: MultiPushConfig): boolean {
  return apnsConfigured(cfg.apns) || fcmConfigured(cfg.fcm);
}

export function normalizePushChannel(raw: unknown): PushChannel | null {
  if (raw === undefined || raw === null || raw === "") return "apns";
  if (raw === "apns" || raw === "apns_voip" || raw === "fcm" || raw === "selfhost") return raw;
  return null;
}

export function normalizePushPlatform(raw: unknown, channel: PushChannel): PushPlatform {
  if (raw === "ios" || raw === "android" || raw === "windows" || raw === "web") return raw;
  return channel === "fcm" || channel === "selfhost" ? "android" : "ios";
}

export function validateDeviceToken(token: unknown, channel: PushChannel): string | null {
  if (typeof token !== "string") return null;
  const trimmed = token.trim();
  if (!trimmed) return null;
  if (channel === "apns" || channel === "apns_voip") {
    return /^[0-9a-fA-F]{32,200}$/.test(trimmed) ? trimmed.toLowerCase() : null;
  }
  if (channel === "fcm") {
    return /^[A-Za-z0-9:._-]{32,4096}$/.test(trimmed) ? trimmed : null;
  }
  // selfhost 设备安装标识
  return /^[A-Za-z0-9:._-]{16,256}$/.test(trimmed) ? trimmed : null;
}

// MARK: PEM 归一化与令牌缓存

function stripPem(pem: string): Uint8Array {
  const normalized = pem.replace(/\\n/g, "\n");
  const body = normalized.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  return base64ToBytes(body);
}

async function keyFingerprint(material: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(material)));
  let hex = "";
  for (let i = 0; i < 12; i++) hex += digest[i].toString(16).padStart(2, "0");
  return hex;
}

let apnsJwtCache: { cacheKey: string; jwt: string; at: number } | undefined;
let fcmAccessCache: { cacheKey: string; token: string; expAt: number } | undefined;

export function resetPushTokenCachesForTest() {
  apnsJwtCache = undefined;
  fcmAccessCache = undefined;
}

export async function createApnsJwt(keyP8: string, keyId: string, teamId: string, forceRefresh = false): Promise<string> {
  const fp = await keyFingerprint(keyP8);
  const cacheKey = `${teamId}:${keyId}:${fp}`;
  if (!forceRefresh && apnsJwtCache && apnsJwtCache.cacheKey === cacheKey && Date.now() - apnsJwtCache.at < 50 * 60_000) {
    return apnsJwtCache.jwt;
  }
  const key = await crypto.subtle.importKey(
    "pkcs8",
    stripPem(keyP8),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const header = b64url(enc.encode(JSON.stringify({ alg: "ES256", kid: keyId })));
  const claims = b64url(enc.encode(JSON.stringify({ iss: teamId, iat: Math.floor(Date.now() / 1000) })));
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(`${header}.${claims}`)),
  );
  const jwt = `${header}.${claims}.${b64url(sig)}`;
  apnsJwtCache = { cacheKey, jwt, at: Date.now() };
  return jwt;
}

export async function createFcmServiceAccountJwt(clientEmail: string, privateKeyPem: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    stripPem(privateKeyPem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claims = b64url(
    enc.encode(
      JSON.stringify({
        iss: clientEmail,
        sub: clientEmail,
        scope: "https://www.googleapis.com/auth/firebase.messaging",
        aud: "https://oauth2.googleapis.com/token",
        iat: now,
        exp: now + 3600,
      }),
    ),
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, key, enc.encode(`${header}.${claims}`)),
  );
  return `${header}.${claims}.${b64url(sig)}`;
}

async function getFcmAccessToken(
  cfg: { projectId: string; clientEmail: string; privateKey: string },
  fetchFn: typeof fetch,
  forceRefresh = false,
): Promise<string> {
  const fp = await keyFingerprint(cfg.privateKey);
  const cacheKey = `${cfg.projectId}:${cfg.clientEmail}:${fp}`;
  if (!forceRefresh && fcmAccessCache && fcmAccessCache.cacheKey === cacheKey && Date.now() < fcmAccessCache.expAt) {
    return fcmAccessCache.token;
  }
  const assertion = await createFcmServiceAccountJwt(cfg.clientEmail, cfg.privateKey);
  const resp = await fetchFn("https://oauth2.googleapis.com/token", {
    signal: AbortSignal.timeout(15_000),
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }).toString(),
  });
  if (!resp.ok) {
    throw new Error(`FCM OAuth2 failed: HTTP ${resp.status}`);
  }
  const data = (await resp.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) throw new Error("FCM OAuth2 missing access_token");
  const ttlMs = Math.max(60_000, ((data.expires_in ?? 3600) - 300) * 1000);
  fcmAccessCache = { cacheKey, token: data.access_token, expAt: Date.now() + ttlMs };
  return data.access_token;
}

export type PushSendOutcome = "delivered" | "invalid_token" | "retryable_error";

// MARK: APNs Alert & VoIP

async function sendApnsAlert(
  cfg: NonNullable<MultiPushConfig["apns"]>,
  device: PushDevice,
  msg: PushMessage,
  fetchFn: typeof fetch,
): Promise<PushSendOutcome> {
  if (!apnsConfigured(cfg)) return "retryable_error";
  const host = device.environment === "production" ? "api.push.apple.com" : "api.sandbox.push.apple.com";
  const body = JSON.stringify({
    aps: {
      alert: { title: msg.title, body: msg.body },
      sound: "default",
      "thread-id": String(msg.extra.convId ?? ""),
    },
    ...msg.extra,
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const jwt = await createApnsJwt(cfg.key, cfg.keyId, cfg.teamId, attempt > 0);
    const headers: Record<string, string> = {
      authorization: `bearer ${jwt}`,
      "apns-topic": cfg.topic,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "content-type": "application/json",
    };
    if (msg.ttlSec && msg.ttlSec > 0) {
      headers["apns-expiration"] = String(Math.floor(Date.now() / 1000) + msg.ttlSec);
    }
    const resp = await fetchFn(`https://${host}/3/device/${device.token}`, {
      signal: AbortSignal.timeout(15_000),
      method: "POST",
      headers,
      body,
    });
    if (resp.ok) return "delivered";
    if ((resp.status === 401 || resp.status === 403) && attempt === 0) {
      apnsJwtCache = undefined;
      continue;
    }
    if (resp.status === 410 || resp.status === 400) {
      const reason = ((await resp.json().catch(() => ({}))) as { reason?: string }).reason;
      if (resp.status === 410 || reason === "BadDeviceToken" || reason === "Unregistered") return "invalid_token";
    }
    return "retryable_error";
  }
  return "retryable_error";
}

async function sendApnsVoip(
  cfg: NonNullable<MultiPushConfig["apns"]>,
  device: PushDevice,
  msg: PushMessage,
  fetchFn: typeof fetch,
): Promise<PushSendOutcome> {
  if (!apnsConfigured(cfg)) return "retryable_error";
  // Apple PushKit 政策：VoIP 推送通道严禁发送非通话消息
  if (msg.kind !== "call_invite" && msg.kind !== "call_handled") return "retryable_error";
  const host = device.environment === "production" ? "api.push.apple.com" : "api.sandbox.push.apple.com";
  const voipTopic = cfg.voipTopic?.trim() || `${cfg.topic}.voip`;
  const ttl = msg.ttlSec ?? (msg.kind === "call_invite" ? 45 : 15);
  const body = JSON.stringify({
    kind: msg.kind,
    title: msg.title,
    body: msg.body,
    ...msg.extra,
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const jwt = await createApnsJwt(cfg.key, cfg.keyId, cfg.teamId, attempt > 0);
    const resp = await fetchFn(`https://${host}/3/device/${device.token}`, {
      signal: AbortSignal.timeout(15_000),
      method: "POST",
      headers: {
        authorization: `bearer ${jwt}`,
        "apns-topic": voipTopic,
        "apns-push-type": "voip",
        "apns-priority": "10",
        "apns-expiration": String(Math.floor(Date.now() / 1000) + ttl),
        "content-type": "application/json",
      },
      body,
    });
    if (resp.ok) return "delivered";
    if ((resp.status === 401 || resp.status === 403) && attempt === 0) {
      apnsJwtCache = undefined;
      continue;
    }
    if (resp.status === 410 || resp.status === 400) {
      const reason = ((await resp.json().catch(() => ({}))) as { reason?: string }).reason;
      if (resp.status === 410 || reason === "BadDeviceToken" || reason === "Unregistered") return "invalid_token";
    }
    return "retryable_error";
  }
  return "retryable_error";
}

// MARK: FCM HTTP v1

function stringifyData(obj: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    out[k] = typeof v === "string" ? v : String(v);
  }
  return out;
}

async function sendFcmPush(
  cfg: NonNullable<MultiPushConfig["fcm"]>,
  device: PushDevice,
  msg: PushMessage,
  fetchFn: typeof fetch,
): Promise<PushSendOutcome> {
  if (!fcmConfigured(cfg)) return "retryable_error";
  const isCallSignal = msg.kind === "call_invite" || msg.kind === "call_handled";
  const data = stringifyData({
    kind: msg.kind,
    title: msg.title,
    body: msg.body,
    ...msg.extra,
  });

  const android: Record<string, unknown> = {
    priority: "HIGH",
  };
  if (isCallSignal) {
    const ttl = msg.ttlSec ?? (msg.kind === "call_invite" ? 45 : 15);
    android.ttl = `${ttl}s`;
  } else {
    android.notification = {
      channel_id: msg.kind === "im" ? "im" : "runs",
    };
  }

  const fcmMessage: Record<string, unknown> = {
    token: device.token,
    data,
    android,
  };
  // 来电与停铃使用 data-only 高优消息唤醒客户端，普通消息附带系统通知栏字段
  if (!isCallSignal) {
    fcmMessage.notification = { title: msg.title, body: msg.body };
  }
  const payload = JSON.stringify({ message: fcmMessage });

  for (let attempt = 0; attempt < 2; attempt++) {
    const accessToken = await getFcmAccessToken(cfg, fetchFn, attempt > 0);
    const resp = await fetchFn(
      `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/messages:send`,
      {
        signal: AbortSignal.timeout(15_000),
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: payload,
      },
    );
    if (resp.ok) return "delivered";
    if ((resp.status === 401 || resp.status === 403) && attempt === 0) {
      fcmAccessCache = undefined;
      continue;
    }
    if (resp.status === 404 || resp.status === 400) {
      const errBody = (await resp.json().catch(() => ({}))) as {
        error?: { status?: string; details?: Array<{ errorCode?: string }> };
      };
      const fcmCode = errBody.error?.details?.find((d) => d.errorCode)?.errorCode;
      // P1-13：仅当 FCM 明确返回 UNREGISTERED（设备令牌已注销）时删令牌，避免项目配置错误导致的普通 404 误删全体设备
      if (fcmCode === "UNREGISTERED") return "invalid_token";
    }
    return "retryable_error";
  }
  return "retryable_error";
}

// MARK: 统一多通道路由

const PUSH_CONCURRENCY = 6;

async function runBounded<T>(items: T[], limit: number, worker: (item: T) => Promise<void>) {
  let idx = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const cur = items[idx++];
      await worker(cur);
    }
  });
  await Promise.all(runners);
}

/// 向目标设备集合路由推送，返回已失效需要删除的设备 token 列表。
export async function dispatchPushBatch(
  cfg: MultiPushConfig,
  devices: PushDevice[],
  msg: PushMessage,
  fetchFn: typeof fetch = fetch,
): Promise<string[]> {
  if (!devices.length || !anyPushConfigured(cfg)) return [];
  const invalidTokens: string[] = [];

  // NEW-P1-03 / P2-04：FCM 与 APNs 独立并发投递（FCM 不等待 VoIP 批次）；
  // APNs 侧严格区分 delivered / invalid_token / retryable_error，仅确认 VoIP delivered 后才抑制同 Session 普通 APNs Alert
  const voipDevices: PushDevice[] = [];
  const apnsAlertDevices: PushDevice[] = [];
  const fcmDevices: PushDevice[] = [];
  for (const d of devices) {
    const channel: PushChannel = d.channel ?? "apns";
    if (channel === "selfhost") continue;
    if (channel === "apns_voip") voipDevices.push(d);
    else if (channel === "fcm") fcmDevices.push(d);
    else apnsAlertDevices.push(d);
  }

  const runApnsPipeline = async () => {
    const deliveredVoipSessions = new Set<string>();
    let unboundVoipDelivered = false;

    if (voipDevices.length && (msg.kind === "call_invite" || msg.kind === "call_handled")) {
      await runBounded(voipDevices, PUSH_CONCURRENCY, async (d) => {
        try {
          const outcome = await sendApnsVoip(cfg.apns ?? {}, d, msg, fetchFn);
          if (outcome === "invalid_token") {
            invalidTokens.push(d.token);
          } else if (outcome === "delivered") {
            if (d.sessionId) deliveredVoipSessions.add(d.sessionId);
            else unboundVoipDelivered = true;
          }
        } catch (e) {
          console.error(`push failed (apns_voip/${msg.kind})`, e);
        }
      });
    }

    if (apnsAlertDevices.length && msg.kind !== "call_handled") {
      await runBounded(apnsAlertDevices, PUSH_CONCURRENCY, async (d) => {
        if (msg.kind === "call_invite") {
          const coveredByVoip = d.sessionId
            ? deliveredVoipSessions.has(d.sessionId)
            : unboundVoipDelivered;
          if (coveredByVoip) return;
        }
        try {
          const outcome = await sendApnsAlert(cfg.apns ?? {}, d, msg, fetchFn);
          if (outcome === "invalid_token") invalidTokens.push(d.token);
        } catch (e) {
          console.error(`push failed (apns/${msg.kind})`, e);
        }
      });
    }
  };

  const runFcmPipeline = async () => {
    if (!fcmDevices.length) return;
    await runBounded(fcmDevices, PUSH_CONCURRENCY, async (d) => {
      try {
        const outcome = await sendFcmPush(cfg.fcm ?? {}, d, msg, fetchFn);
        if (outcome === "invalid_token") invalidTokens.push(d.token);
      } catch (e) {
        console.error(`push failed (fcm/${msg.kind})`, e);
      }
    });
  };

  await Promise.all([runApnsPipeline(), runFcmPipeline()]);
  return invalidTokens;
}
