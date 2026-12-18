import { api } from "./api";
import type { CampaignSetup, Delivery } from "../../src/mail/campaignTypes";

const path = "/mail/campaigns";
export const CampaignAPI = {
  setup: (table = "") => api<CampaignSetup>("GET", path + "?table=" + encodeURIComponent(table)),
  details: (id: string) => api<Delivery[]>("GET", path + "?id=" + encodeURIComponent(id)),
  post: <T = unknown>(action: string, fields: object) => api<T>("POST", path, { ...fields, action }),
  authorize: (hint: string) => api<{ url: string }>("POST", "/mail/google", { send: true, hint }),
};
