// 密钥加密（AES-GCM）与 APNs 推送

const enc = new TextEncoder();
const dec = new TextDecoder();

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64url = (u: Uint8Array) => b64(u).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function bytesToBase64(u: Uint8Array): string {
  // 大数组分段转换，避免参数过多
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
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
    if (!this.key) return "p:" + plain;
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
      } catch { return ""; }
    }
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

/// 发一条推送。返回 false 表示设备令牌已失效，应删除
export async function sendPush(cfg: PushConfig, device: { token: string; environment: string },
                               title: string, body: string, extra: Record<string, unknown>): Promise<boolean> {
  if (!cfg.key || !cfg.keyId || !cfg.teamId || !cfg.topic) return true;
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
