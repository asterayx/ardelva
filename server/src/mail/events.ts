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
