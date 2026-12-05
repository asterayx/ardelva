// Google 日历：OAuth（服务器自己的「内部」应用，GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET）+ Calendar API v3。
// 取事件用 singleEvents=true，重复事件由 Google 展开，每一次都有自己的 id，改这一次就改它，改整个系列改 recurringEventId。

import type { Fetcher } from "./caldav";

export const GOOGLE_SCOPE = "https://www.googleapis.com/auth/calendar openid email";
const API = "https://www.googleapis.com/calendar/v3";

export class GoogleError extends Error {
  constructor(message: string, public status = 0) { super(message); }
}

export interface GoogleApp { clientId: string; clientSecret: string }

export function authorizeURL(app: GoogleApp, redirectURI: string, state: string): string {
  const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  u.search = new URLSearchParams({
    client_id: app.clientId, redirect_uri: redirectURI, response_type: "code", scope: GOOGLE_SCOPE,
    access_type: "offline", prompt: "consent", include_granted_scopes: "true", state,
  }).toString();
  return u.toString();
}

async function tokenRequest(params: Record<string, string>, fetcher: Fetcher): Promise<any> {
  const res = await fetcher("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params).toString(),
  });
  const j = await res.json().catch(() => ({})) as any;
  if (!res.ok) throw new GoogleError(`Google 授权失败：${j.error_description ?? j.error ?? res.status}`, res.status);
  return j;
}

/// 授权码 → refresh token + 邮箱
export async function exchangeCode(app: GoogleApp, code: string, redirectURI: string, fetcher: Fetcher = (u, i) => fetch(u, i)): Promise<{ refreshToken: string; email: string }> {
  const j = await tokenRequest({ code, client_id: app.clientId, client_secret: app.clientSecret, redirect_uri: redirectURI, grant_type: "authorization_code" }, fetcher);
  if (!j.refresh_token) throw new GoogleError("Google 没有给出长期授权，请到 Google 账户的「第三方访问」里移除本应用后重试");
  let email = "";
  try { email = JSON.parse(atob(String(j.id_token).split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).email ?? ""; } catch { /* 没有 id_token */ }
  return { refreshToken: j.refresh_token, email };
}

export interface GEvent {
  id: string;
  status?: string;
  etag?: string;
  summary?: string;
  description?: string;
  location?: string;
  htmlLink?: string;
  start?: { date?: string; dateTime?: string; timeZone?: string };
  end?: { date?: string; dateTime?: string; timeZone?: string };
  recurringEventId?: string;
  originalStartTime?: { date?: string; dateTime?: string };
  transparency?: string;
  organizer?: { email?: string; self?: boolean };
  attendees?: { email?: string; displayName?: string; responseStatus?: string; self?: boolean; organizer?: boolean }[];
  extendedProperties?: { private?: Record<string, string> };
}

export class GoogleClient {
  private access: { token: string; until: number } | null = null;
  constructor(private app: GoogleApp, private refreshToken: string, private fetcher: Fetcher = (u, i) => fetch(u, i)) {}

  private async token(): Promise<string> {
    if (this.access && this.access.until > Date.now() + 60_000) return this.access.token;
    const j = await tokenRequest({ client_id: this.app.clientId, client_secret: this.app.clientSecret, refresh_token: this.refreshToken, grant_type: "refresh_token" }, this.fetcher);
    this.access = { token: j.access_token, until: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
    return this.access.token;
  }

  private async call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<any> {
    const res = await this.fetcher(API + path, {
      method,
      headers: { authorization: `Bearer ${await this.token()}`, ...(body ? { "content-type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 204) return null;
    const j = await res.json().catch(() => ({})) as any;
    if (res.status === 412) throw new GoogleError("这个事件刚在别处改过，请刷新后再改", 412);
    if (!res.ok) throw new GoogleError(`Google 日历：${j.error?.message ?? res.status}`, res.status);
    return j;
  }

  async calendars(): Promise<{ id: string; name: string; color: string | null; writable: boolean; primary: boolean }[]> {
    const out = [];
    let page: string | undefined;
    do {
      const j = await this.call("GET", `/users/me/calendarList?maxResults=250${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`);
      for (const c of j.items ?? []) {
        if (c.deleted) continue;
        out.push({ id: c.id, name: c.summaryOverride ?? c.summary ?? c.id, color: c.backgroundColor ?? null, writable: c.accessRole === "owner" || c.accessRole === "writer", primary: !!c.primary });
      }
      page = j.nextPageToken;
    } while (page);
    return out;
  }

  async events(calId: string, from: number, to: number): Promise<GEvent[]> {
    const out: GEvent[] = [];
    let page: string | undefined;
    do {
      const q = new URLSearchParams({ singleEvents: "true", timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString(), maxResults: "2500", showDeleted: "false" });
      if (page) q.set("pageToken", page);
      const j = await this.call("GET", `/calendars/${encodeURIComponent(calId)}/events?${q}`);
      out.push(...(j.items ?? []));
      page = j.nextPageToken;
    } while (page);
    return out;
  }

  async insert(calId: string, ev: Partial<GEvent>): Promise<GEvent> {
    return this.call("POST", `/calendars/${encodeURIComponent(calId)}/events`, ev);
  }

  async patch(calId: string, eventId: string, patch: Partial<GEvent>, etag: string | null, notify: boolean): Promise<GEvent> {
    return this.call("PATCH", `/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(eventId)}?sendUpdates=${notify ? "all" : "none"}`, patch, etag ? { "if-match": etag } : {});
  }

  async get(calId: string, eventId: string): Promise<GEvent> {
    return this.call("GET", `/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(eventId)}`);
  }

  async delete(calId: string, eventId: string, etag: string | null, notify: boolean): Promise<void> {
    try {
      await this.call("DELETE", `/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(eventId)}?sendUpdates=${notify ? "all" : "none"}`, undefined, etag ? { "if-match": etag } : {});
    } catch (e) {
      if (e instanceof GoogleError && (e.status === 404 || e.status === 410)) return;
      throw e;
    }
  }
}
