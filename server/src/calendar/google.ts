// Google 日历：Calendar API v3（授权见 src/google/auth.ts，和 Gmail 共用）。
// 取事件用 singleEvents=true，重复事件由 Google 展开，每一次都有自己的 id，改这一次就改它，改整个系列改 recurringEventId。

import { GoogleError, type Fetcher } from "../google/auth";

export { GoogleError };
const API = "https://www.googleapis.com/calendar/v3";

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
  constructor(private token: () => Promise<string>, private fetcher: Fetcher = (u, i) => fetch(u, { ...i, signal: i?.signal ?? AbortSignal.timeout(60_000) })) {}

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
