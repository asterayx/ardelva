// The read-only check and the actual import must use the same Campaign API and authentication.
export function smartleadCampaign(
  id: string,
  apiKey: string,
  request: { path: "" | "/webhooks" } | { path: "/leads"; body: unknown },
  send: typeof fetch = fetch,
) {
  if (!/^[1-9]\d*$/.test(id)) throw new Error("Invalid Smartlead campaign ID");
  const headers = new Headers({ "X-API-Key": apiKey });
  const init: RequestInit = { method: "GET", headers, redirect: "manual", signal: AbortSignal.timeout(30000) };
  if (request.path === "/leads") {
    headers.set("Content-Type", "application/json");
    init.method = "POST";
    init.body = JSON.stringify(request.body);
  }
  return send("https://server.smartlead.ai/api/v1/campaigns/" + id + request.path, init);
}

export const REQUIRED_SMARTLEAD_EVENTS = [
  "EMAIL_SENT",
  "EMAIL_OPEN",
  "EMAIL_LINK_CLICK",
  "EMAIL_REPLY",
  "EMAIL_BOUNCE",
  "LEAD_UNSUBSCRIBED",
] as const;

export async function inspectSmartleadCampaign(
  id: string,
  apiKey: string,
  expectedWebhookUrl: string,
  send: typeof fetch = fetch,
): Promise<{ status: string; webhookMatched: boolean; missingEvents: string[] }> {
  const res = await smartleadCampaign(id, apiKey, { path: "" }, send);
  if (!res.ok) throw new Error("Smartlead 活动读取失败，HTTP " + res.status);
  const campaign = (await res.json()) as { id?: unknown; status?: unknown };
  if (!campaign || String(campaign.id) !== id) throw new Error("Smartlead 活动 ID 与返回值不匹配");
  const hooksRes = await smartleadCampaign(id, apiKey, { path: "/webhooks" }, send);
  if (!hooksRes.ok) throw new Error("Smartlead 回调读取失败，HTTP " + hooksRes.status);
  const hooks = (await hooksRes.json()) as Array<{
    webhook_url?: string;
    email_campaign_id?: unknown;
    is_active?: boolean;
    enabled?: boolean;
    event_types?: string[];
  }>;
  if (!Array.isArray(hooks)) throw new Error("Smartlead 回调列表格式不正确");
  const matched = hooks.find(
    (h) =>
      h?.webhook_url === expectedWebhookUrl &&
      String(h.email_campaign_id) === id &&
      h.is_active !== false &&
      h.enabled !== false,
  );
  const missingEvents = matched
    ? REQUIRED_SMARTLEAD_EVENTS.filter((ev) => !Array.isArray(matched.event_types) || !matched.event_types.includes(ev))
    : [...REQUIRED_SMARTLEAD_EVENTS];
  return {
    status: String(campaign.status ?? ""),
    webhookMatched: !!matched,
    missingEvents,
  };
}
