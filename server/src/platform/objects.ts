// The Node build selects its local implementation of this port at bundle time.
export const runtime = "workerd";
export { DurableObject } from "cloudflare:workers";
export function socketPair() { return new WebSocketPair(); }
export function upgrade(client: WebSocket) {
  return new Response(null, { status: 101, webSocket: client });
}
export function forward(url: string, init: RequestInit) { return new Request(url, init); }
