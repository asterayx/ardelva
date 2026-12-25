// 密钥加密（AES-GCM）与 APNs 推送

const enc = new TextEncoder();
const dec = new TextDecoder();

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64url = (u: Uint8Array) => b64(u).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function bytesToBase64(u: Uint8Array): string {
  if (typeof Buffer !== "undefined") return Buffer.from(u.buffer, u.byteOffset, u.byteLength).toString("base64");
  // 浏览器/无 Buffer 环境分段转换，避免参数过多
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}

export function base64ToBytes(s: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(s, "base64");
    return new Uint8Array(buf);
  }
  const raw = atob(s);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

const warned = new Set<string>();
function warnOnce(kind: string, message: string) {
  if (warned.has(kind)) return;
  warned.add(kind);
  console.warn("[secrets] " + message);
}

const HKDF_SALT = enc.encode("ardelva-secretbox-v2");

async function deriveHkdfKey(secret: string, domain: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: HKDF_SALT, info: enc.encode(domain) },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function deriveLegacyKey(secret: string): Promise<CryptoKey> {
  const h = await crypto.subtle.digest("SHA-256", enc.encode(secret));
  return crypto.subtle.importKey("raw", h, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export interface SecretBoxOptions {
  /// HKDF 子域隔离标识（例如 "default"、"browser-session"）
  domain?: string;
  /// 严格模式：缺少主密钥时拒绝静默降级为明文 "p:"
  strict?: boolean;
}

/// 用 MASTER_KEY 加密保存 API Key；支持逗号分隔的多版本密钥轮换（首项加密，所有项参与解密）与 HKDF-SHA256 分域派生
export class SecretBox {
  private v2Keys: Promise<CryptoKey>[] = [];
  private legacyKeys: Promise<CryptoKey>[] = [];
  private strict: boolean;

  constructor(master?: string, opts?: SecretBoxOptions) {
    this.strict = !!opts?.strict;
    const domain = opts?.domain || "default";
    const secrets = (master ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    for (const s of secrets) {
      this.v2Keys.push(deriveHkdfKey(s, domain));
      this.legacyKeys.push(deriveLegacyKey(s));
    }
  }

  get configured(): boolean {
    return this.v2Keys.length > 0;
  }

  async seal(plain: string): Promise<string> {
    if (!this.v2Keys.length) {
      if (this.strict) throw new Error("缺少 MASTER_KEY，拒绝明文保存密钥");
      warnOnce("plain", "没有配置 MASTER_KEY：API Key 等密钥以明文保存。请在部署配置里设置 MASTER_KEY");
      return "p:" + plain;
    }
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await this.v2Keys[0], enc.encode(plain)));
    return `g:v2:${b64(iv)}:${bytesToBase64(ct)}`;
  }

  async open(stored: string | null): Promise<string> {
    if (!stored) return "";
    if (stored.startsWith("p:")) return stored.slice(2);
    if (stored.startsWith("g:v2:") && this.v2Keys.length) {
      const parts = stored.split(":");
      if (parts.length !== 4) return "";
      const iv = unb64(parts[2]);
      const ct = base64ToBytes(parts[3]);
      for (const kp of this.v2Keys) {
        try {
          const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await kp, ct);
          return dec.decode(pt);
        } catch {
          // 尝试轮换链里的下一个旧密钥
        }
      }
      warnOnce("decrypt", "保存的密钥解不开：MASTER_KEY 和保存时用的不一样（更换过或配置丢失）。恢复原来的 MASTER_KEY，或在设置里重新填写各个 API Key");
      return "";
    }
    if (stored.startsWith("g:") && this.legacyKeys.length) {
      const parts = stored.split(":");
      if (parts.length !== 3) return "";
      const iv = unb64(parts[1]);
      const ct = base64ToBytes(parts[2]);
      for (const kp of this.legacyKeys) {
        try {
          const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await kp, ct);
          return dec.decode(pt);
        } catch {
          // 尝试轮换链里的下一个旧密钥
        }
      }
      warnOnce("decrypt", "保存的密钥解不开：MASTER_KEY 和保存时用的不一样（更换过或配置丢失）。恢复原来的 MASTER_KEY，或在设置里重新填写各个 API Key");
      return "";
    }
    if (stored.startsWith("g:")) warnOnce("nokey", "有加密保存的密钥，但现在没有配置 MASTER_KEY，无法读取");
    return "";
  }
}

// MARK: APNs

let apnsToken: { jwt: string; at: number } | undefined;

async function apnsJWT(keyP8: string, keyId: string, teamId: string): Promise<string> {
  // 令牌有效期 1 小时，提前刷新
  if (apnsToken && Date.now() - apnsToken.at < 50 * 60_000) return apnsToken.jwt;
  const pem = keyP8.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const key = await crypto.subtle.importKey("pkcs8", unb64(pem), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const header = b64url(enc.encode(JSON.stringify({ alg: "ES256", kid: keyId })));
  const claims = b64url(enc.encode(JSON.stringify({ iss: teamId, iat: Math.floor(Date.now() / 1000) })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(`${header}.${claims}`)));
  const jwt = `${header}.${claims}.${b64url(sig)}`;
  apnsToken = { jwt, at: Date.now() };
  return jwt;
}

export interface PushConfig { key?: string; keyId?: string; teamId?: string; topic?: string }

export function pushConfigured(cfg: PushConfig): cfg is Required<PushConfig> {
  return !!(cfg.key && cfg.keyId && cfg.teamId && cfg.topic);
}

/// 发一条推送。返回 false 表示设备令牌已失效，应删除
export async function sendPush(cfg: PushConfig, device: { token: string; environment: string },
                               title: string, body: string, extra: Record<string, unknown>): Promise<boolean> {
  if (!pushConfigured(cfg)) return true;
  const host = device.environment === "production" ? "api.push.apple.com" : "api.sandbox.push.apple.com";
  const jwt = await apnsJWT(cfg.key, cfg.keyId, cfg.teamId);
  const resp = await fetch(`https://${host}/3/device/${device.token}`, {
    signal: AbortSignal.timeout(15_000),
    method: "POST",
    headers: {
      authorization: `bearer ${jwt}`,
      "apns-topic": cfg.topic,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "content-type": "application/json",
    },
    body: JSON.stringify({ aps: { alert: { title, body }, sound: "default", "thread-id": String(extra.convId ?? "") }, ...extra }),
  });
  if (resp.status === 410 || resp.status === 400) {
    const reason = (await resp.json().catch(() => ({})) as any).reason;
    if (resp.status === 410 || reason === "BadDeviceToken") return false;
  }
  return true;
}
