import { AsyncLocalStorage } from "node:async_hooks";

export interface GatewayTiming {
  kind: "embedding" | "rerank" | "llm";
  ttfbMs: number;
  originMs: number | null;
  colo: string | null;
  ok: boolean;
}

// Only the authenticated Demo probe opens a scope. These samples never
// enter an ApiCall, profile, database or console. Snapshot by value.
const probes = new AsyncLocalStorage<GatewayTiming[]>();

export function withProbeGateway<T>(fn: (snapshot: () => GatewayTiming[]) => T): T {
  const samples: GatewayTiming[] = [];
  return probes.run(samples, () => fn(() => samples.map(s => ({ ...s }))));
}

function endpoint(url: string): GatewayTiming["kind"] | undefined {
  switch (url) {
    case "https://tg.ardelva.ai/v1/embeddings": return "embedding";
    case "https://tg.ardelva.ai/v1/rerank": return "rerank";
    case "https://tg.ardelva.ai/v1/chat/completions": return "llm";
  }
}

// Observe the original fetch at header arrival, before the normal API log
// wraps or consumes the response. Never inspect request headers or bodies.
export function probeGatewayFetch(original: typeof fetch, label?: string): typeof fetch {
  const samples = probes.getStore();
  if (!samples) return original;
  return async (input, init) => {
    if (probes.getStore() !== samples) return original(input, init);
    const req = input instanceof Request ? input : null;
    const url = req?.url ?? (input instanceof URL ? input.href : input);
    const kind = typeof url === "string" ? endpoint(url) : undefined;
    if (!kind || (label !== undefined && label !== kind) ||
        (init?.method ?? req?.method ?? "GET").toUpperCase() !== "POST") return original(input, init);

    const start = Date.now();
    let response: Response | undefined;
    try {
      response = await original(input, init);
      return response;
    } finally {
      const ttfbMs = Date.now() - start;
      const direct = response && !response.redirected && (!response.url || response.url === url) ? response : null;
      const origin = direct?.headers.get("x-gw-origin-ttfb-ms");
      const region = direct?.headers.get("x-gw-cf-colo");
      const originMs = direct && direct.headers.get("x-gw-origin-status") === String(direct.status) &&
        origin && /^(0|[1-9]\d{0,4})$/.test(origin) && Number(origin) <= 60000 ? Number(origin) : null;
      const colo = region && /^[A-Z]{3}$/.test(region) ? region : null;
      samples.push({ kind, ttfbMs, originMs, colo, ok: direct?.ok ?? false });
    }
  };
}
