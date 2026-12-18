// The read-only check and the actual import must use the same Campaign API and authentication.
export function smartleadCampaign(
  id: string,
  apiKey: string,
  request: { path: "" | "/webhooks" } | { path: "/leads"; body: unknown },
  send: typeof fetch = fetch,
) {
  if (!/^[1-9]\d*$/.test(id)) throw new Error("Invalid Smartlead campaign ID");
  const headers = new Headers({ "X-API-Key": apiKey });
  const init: RequestInit = { method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(30000) };
  if (request.path === "/leads") {
    headers.set("Content-Type", "application/json");
    init.method = "POST";
    init.body = JSON.stringify(request.body);
  }
  return send("https://server.smartlead.ai/api/v1/campaigns/" + id + request.path, init);
}
