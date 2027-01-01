// 自托管代理层请求头清理与客户端真实地址解析（供 server.mjs 使用，独立导出以便单测）

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * 构造转发给内部 workerd 的请求头：
 * - 默认剥离客户端可伪造的 cf-connecting-ip / x-real-ip，避免绕过公网限流；
 * - 当连接来自本机反向代理（127.0.0.1 / ::1，如 Caddy/Nginx）且未设置 TRUST_PROXY=0 时，
 *   保留反向代理写入的 x-forwarded-for（避免全员折叠成 127.0.0.1 共享限流桶）；
 * - 当 TRUST_PROXY=cloudflare 时允许透传 cf-connecting-ip；TRUST_PROXY=1 时信任上游 x-forwarded-for / x-real-ip。
 */
export function buildForwardHeaders(req, internalHost, env = process.env) {
  const headers = { ...req.headers, host: internalHost };
  const remote = req.socket?.remoteAddress ?? "";
  const mode = (env.TRUST_PROXY ?? "").trim().toLowerCase();
  const denyProxy = mode === "0" || mode === "false" || mode === "off";
  const trustAll = mode === "1" || mode === "true" || mode === "on";
  const trustCloudflare = mode === "cloudflare";
  const fromLocalProxy = !denyProxy && LOOPBACK.has(remote);

  if (!trustCloudflare) delete headers["cf-connecting-ip"];
  if (!trustAll) delete headers["x-real-ip"];

  const incomingXff = typeof req.headers["x-forwarded-for"] === "string" ? req.headers["x-forwarded-for"].trim() : "";
  if (trustAll && incomingXff) {
    headers["x-forwarded-for"] = incomingXff;
  } else if (fromLocalProxy && incomingXff) {
    // 本机反向代理追加的最右侧条目才是真实对端，防止客户端伪造左侧 X-Forwarded-For 绕过限流
    const rightmost = incomingXff.split(",").map((s) => s.trim()).filter(Boolean).at(-1);
    if (rightmost) headers["x-forwarded-for"] = rightmost;
    else if (remote) headers["x-forwarded-for"] = remote;
    else delete headers["x-forwarded-for"];
  } else if (remote) {
    headers["x-forwarded-for"] = remote;
  } else {
    delete headers["x-forwarded-for"];
  }
  return headers;
}
