import type { Provider } from "../types";
import { NetGuardError, safeFetch } from "../netguard";
import { readCapped } from "../tools/util";
import { providerHeaders, rootBase } from "./core";

// Only accept a server-resolved, persisted provider. A probe does not send chat data,
// follow redirects or echo provider errors (some gateways include the API key).
export async function modelCatalog(provider: Provider, key: string) {
  const failure = (error: string, status = 502) => Response.json({ error }, { status });
  const signal = AbortSignal.timeout(10_000);
  try {
    const address = new URL(rootBase(provider) + "/models");
    if (address.search || address.hash || address.username || address.password)
      return failure("请检查模型服务地址", 400);
    const response = await safeFetch(address, {
      headers: providerHeaders(provider, key),
      signal,
      redirect: "manual",
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      // A provider's 401 must not invalidate the user's Ardelva session.
      if ([401, 403].includes(response.status)) return failure("模型服务拒绝访问，请检查 API Key 和权限");
      if (response.status === 429) return failure("模型服务请求过多，请稍后重试");
      return failure("无法读取模型列表，请检查服务地址或手动填写模型 ID");
    }
    const bytes = await readCapped(response, 2_000_000);
    const { data } = JSON.parse(new TextDecoder().decode(bytes));
    if (!Array.isArray(data)) return failure("请手动填写模型 ID");
    const ids = new Set<string>();
    for (const entry of data) {
      const id = entry?.id;
      if (typeof id === "string" && /^[\w.\-:/+@]{1,200}$/.test(id) && !(key && id.includes(key))) ids.add(id);
      if (ids.size === 1000) break;
    }
    if (!ids.size) return failure("请手动填写模型 ID");
    return Response.json({ models: [...ids].sort() }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    if (signal.aborted) return failure("读取模型列表超时，请稍后重试", 504);
    if (e instanceof NetGuardError) return failure("模型服务地址不在允许范围内", 403);
    return failure("无法读取模型列表，请检查服务地址或手动填写模型 ID");
  }
}
