import { api } from "./api";
import type { CampaignSetup, Delivery, TrackingPage } from "../../src/mail/campaignTypes";

const path = "/mail/campaigns";
export const CampaignAPI = {
  setup: (table = "") => api<CampaignSetup>("GET", path + "?table=" + encodeURIComponent(table)),
  details: (id: string) => api<Delivery[]>("GET", path + "?id=" + encodeURIComponent(id)),
  tracking: (table = "", opts?: { filter?: string; limit?: number; offset?: number }) => {
    const q = new URLSearchParams({ view: "tracking", table });
    if (opts?.filter && opts.filter !== "all") q.set("filter", opts.filter);
    if (opts?.limit) q.set("limit", String(opts.limit));
    if (opts?.offset) q.set("offset", String(opts.offset));
    return api<TrackingPage>("GET", path + "?" + q.toString());
  },
  post: <T = unknown>(action: string, fields: object = {}) => api<T>("POST", path, { ...fields, action }),
  testSender: (id: string) => api<{ ok: boolean; detail: string; status?: string }>("POST", path, { action: "test_sender", id }),
  testApollo: () => api<{ ok: boolean }>("POST", path, { action: "test_apollo" }),
  resetBreaker: (id: string, reason?: string) => api<{ ok: boolean }>("POST", path, { action: "reset_breaker", id, reason }),
  authorize: (hint: string) => api<{ url: string }>("POST", "/mail/google", { send: true, hint }),
};
