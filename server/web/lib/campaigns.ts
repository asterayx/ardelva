import { api } from "./api";
import type { CampaignSetup, Delivery } from "../../src/mail/campaignTypes";

const path = "/mail/campaigns";
export const CampaignAPI = {
  setup: (table = "") => api<CampaignSetup>("GET", path + "?table=" + encodeURIComponent(table)),
  details: (id: string) => api<Delivery[]>("GET", path + "?id=" + encodeURIComponent(id)),
  tracking: (table = "") => api<Delivery[]>("GET", path + "?view=tracking&table=" + encodeURIComponent(table)),
  post: <T = unknown>(action: string, fields: object = {}) => api<T>("POST", path, { ...fields, action }),
  testSender: (id: string) => api<{ ok: boolean; detail: string; status?: string }>("POST", path, { action: "test_sender", id }),
  testApollo: () => api<{ ok: boolean }>("POST", path, { action: "test_apollo" }),
  resetBreaker: (id: string) => api<{ ok: boolean }>("POST", path, { action: "reset_breaker", id }),
  authorize: (hint: string) => api<{ url: string }>("POST", "/mail/google", { send: true, hint }),
};
