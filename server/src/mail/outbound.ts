import { clientAddress, publicRate, RateLimiter } from "../limits";
import { limitedBody } from "../requestLimit";
import type { Env } from "../types";

// Image proxies and event providers share IPs across accounts. Neither attacker-controlled
// link churn nor IP churn here should evict login/redemption counters.
const bySource = new RateLimiter(6000, 6000);
let byLink: { rate: number; bucket: RateLimiter } | undefined;

function limited() {
  return new Response(null, { status: 429, headers: { "Retry-After": "1" } });
}

export async function forwardOutbound(
  req: Request,
  env: Env,
  owner: string,
  action: string,
  key: string,
  now = Date.now(),
) {
  const events = action === "events";
  const optOut = action === "unsubscribe" && req.method === "POST";
  if (events ? req.method !== "POST" : req.method !== "GET" && !optOut) return new Response(null, { status: 405 });
  if (events) {
    const header = key === "ses" ? "x-ardelva-event-key" : key === "smartlead" ? "webhook-signature" : null;
    if (!header || !req.headers.get(header)) return new Response(null, { status: 404 });
  } else if (key.length !== 36) return new Response(null, { status: 404 });

  // Check before allocating a link bucket, reading any payload or waking a UserAgent.
  // A valid one-click opt-out must still work when the source or link is throttled.
  const from = clientAddress(req);
  const rate = publicRate(env);
  if (!optOut && from && rate) {
    if (!bySource.take(from, now)) return limited();
    if (!events) {
      if (byLink?.rate !== rate) byLink = { rate, bucket: new RateLimiter(rate, rate) };
      if (!byLink.bucket.take([from, owner, action, key].join(" "), now)) return limited();
    }
  }
  let stub;
  try {
    stub = env.USER.get(env.USER.idFromString(owner));
  } catch {
    return new Response(null, { status: 404 });
  }
  const headers = new Headers();
  for (const name of ["webhook-id", "webhook-timestamp", "webhook-signature", "x-ardelva-event-key"]) {
    const value = req.headers.get(name);
    if (value) headers.set(name, value);
  }
  const body = req.method === "POST" ? await limitedBody(req, 256000) : undefined;
  if (body === null) return new Response(null, { status: 413 });
  return stub.fetch("https://do/internal/outbound/" + action + "/" + key, { method: req.method, headers, body });
}
