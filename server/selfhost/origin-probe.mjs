// 对外地址（PUBLIC_URL）验证，启动脚本（server.mjs）和预检（check.mjs --health）共用。
// 用同一个随机数分别向本机地址和对外地址要 /api/health 的 proof（src/originCheck.ts），一样就说明对外地址打到的是这台服务器。
// 不读、不打印任何密钥；只打印两个地址和结果。
import { randomBytes } from "node:crypto";

async function health(base, nonce) {
  const res = await fetch(`${base}/api/health?probe=${nonce}`, { redirect: "manual", signal: AbortSignal.timeout(5000), headers: { accept: "application/json" } });
  if (res.status >= 300 && res.status < 400) return { redirect: res.headers.get("location") || String(res.status) };
  if (!res.ok) return { error: "HTTP " + res.status };
  return { body: await res.json().catch(() => null) };
}

/// 返回 { result, message }。result 和网页、接口一致：ok / other / foreign / redirect / unreachable / unknown
export async function probeOrigin(localBase, publicUrl) {
  let origin;
  try { origin = new URL(publicUrl).origin; } catch { return { result: "unreachable", message: `PUBLIC_URL 不是有效地址：${publicUrl}` }; }
  const nonce = randomBytes(18).toString("hex");
  const local = await health(localBase, nonce).catch((e) => ({ error: e.message }));
  const mine = local.body?.proof;
  let remote;
  try { remote = await health(origin, nonce); }
  catch (e) {
    return { result: "unreachable", message: `从这台机器访问不到对外地址 ${origin}（${e.name === "TimeoutError" ? "5 秒内没有响应" : e.message}）。` +
      "内网、隧道环境里常见，不一定是配错：用浏览器打开对外地址，页面顶部没有地址提示即可。" };
  }
  if (remote.redirect) return { result: "redirect", message: `对外地址 ${origin} 跳转到了 ${remote.redirect}。PUBLIC_URL 要写跳转之后、浏览器地址栏里最终显示的地址。` };
  if (remote.error) return { result: "unreachable", message: `对外地址 ${origin} 返回 ${remote.error}：检查反向代理或隧道是否把这个地址转到了本服务的端口。` };
  if (remote.body?.service !== "ardelva-agent") return { result: "foreign", message: `对外地址 ${origin} 上不是 Ardelva：检查域名解析、反向代理或隧道指向的端口。` };
  if (!mine) return { result: "unknown", message: `对外地址 ${origin} 上是 Ardelva，但服务器没有密钥，无法确认是不是这一台。` };
  if (remote.body.proof !== mine) return { result: "other", message: `对外地址 ${origin} 打到的是另一台 Ardelva${remote.body.origin ? `（它的对外地址是 ${remote.body.origin}）` : ""}：检查域名解析、反向代理或隧道指向的机器。` };
  return { result: "ok", message: `对外地址 ${origin} 验证通过：打到的就是这台服务器。` };
}
