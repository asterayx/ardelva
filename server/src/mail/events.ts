// Standard Webhooks signs the raw bytes, including whitespace. Never verify
// against JSON.stringify(parsed), which can change the representation.
export async function verifySmartlead(headers: Headers, raw: string, secret: string, now: number) {
  const ts = headers.get("webhook-timestamp"),
    id = headers.get("webhook-id");
  if (!id || !ts || !/^\d+$/.test(ts) || Math.abs(now / 1000 - Number(ts)) > 300 || !secret.startsWith("whsec_"))
    return false;
  try {
    const decode = (s: string) => Uint8Array.from(atob(s), (x) => x.charCodeAt(0));
    const key = await crypto.subtle.importKey(
      "raw",
      decode(secret.slice(6)),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const data = new TextEncoder().encode([id, ts, raw].join("."));
    for (const sig of (headers.get("webhook-signature") ?? "").split(" ").slice(0, 3))
      if (sig.startsWith("v1,") && (await crypto.subtle.verify("HMAC", key, decode(sig.slice(3)), data))) return true;
  } catch {
    return false;
  }
  return false;
}

export function validSigningSecret(secret: string) {
  if (!/^whsec_[a-zA-Z0-9+/]{32,86}={0,2}$/.test(secret)) return false;
  try {
    const n = atob(secret.slice(6)).length;
    return n >= 24 && n <= 64;
  } catch {
    return false;
  }
}

export async function verifySes(candidate: string | null, secret: string) {
  if (!candidate || !secret) return false;
  const hash = (value: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const [a, b] = await Promise.all([hash(candidate), hash(secret)]);
  if ("timingSafeEqual" in crypto.subtle && typeof crypto.subtle.timingSafeEqual === "function")
    return crypto.subtle.timingSafeEqual(a, b);
  // Node Web Crypto lacks the Workers extension. Always compare all 32 bytes.
  const x = new Uint8Array(a),
    y = new Uint8Array(b);
  let difference = 0;
  for (let i = 0; i < x.length; i++) difference |= x[i] ^ y[i];
  return difference === 0;
}
