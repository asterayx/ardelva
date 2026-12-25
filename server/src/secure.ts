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

/// 用 MASTER_KEY 加密保存 API Key；没有配置 MASTER_KEY 时原样保存（前缀区分）
export class SecretBox {
  private key?: Promise<CryptoKey>;
  constructor(master?: string) {
    if (master) {
      this.key = crypto.subtle.digest("SHA-256", enc.encode(master))
        .then((h) => crypto.subtle.importKey("raw", h, "AES-GCM", false, ["encrypt", "decrypt"]));
    }
  }
  async seal(plain: string): Promise<string> {
    if (!this.key) { warnOnce("plain", "没有配置 MASTER_KEY：API Key 等密钥以明文保存。请在部署配置里设置 MASTER_KEY"); return "p:" + plain; }
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await this.key, enc.encode(plain)));
    return `g:${b64(iv)}:${bytesToBase64(ct)}`;
  }
  async open(stored: string | null): Promise<string> {
    if (!stored) return "";
    if (stored.startsWith("p:")) return stored.slice(2);
    if (stored.startsWith("g:") && this.key) {
      const [, iv, ct] = stored.split(":");
      try {
        const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await this.key, unb64(ct));
        return dec.decode(pt);
      } catch {
        // 返回空串（调用方当作没配置这个密钥），但要在日志里说清楚原因，不然只会看到「没有 API Key」
        warnOnce("decrypt", "保存的密钥解不开：MASTER_KEY 和保存时用的不一样（更换过或配置丢失）。恢复原来的 MASTER_KEY，或在设置里重新填写各个 API Key");
        return "";
      }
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
