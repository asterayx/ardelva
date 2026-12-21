// Safe to import from the web client. Credentials are write-only.
export type Purpose = "outreach" | "newsletter";
export type Channel = "smtp" | "gmail" | "ses" | "smartlead";
export interface Sender {
  id: string;
  revision: string;
  channel: Channel;
  from: string;
  display: string;
  signature: string;
  limit: number;
  outreach: boolean;
  newsletter: boolean;
  tracking: boolean;
  host: string;
  username: string;
  region: string;
  configurationSet: string;
  campaign: string;
}
export interface Letter {
  email: string;
  subject: string;
  body: string;
  row?: string;
}
export interface CampaignInput {
  proof?: boolean;
  sender: string;
  purpose: Purpose;
  title: string;
  table: string;
  topic: string;
  start: number;
  letters: Letter[];
}
export interface Preview {
  proof?: boolean;
  id: string;
  sender: Sender;
  letters: Letter[];
  excluded: { email: string; reason: string }[];
  expires: number;
}
export interface Delivery {
  email: string;
  state: "queued" | "sending" | "unknown" | "failed" | "accepted" | "imported" | "skipped" | "cancelled";
  sent: number | null;
  opened: number | null;
  replied: number | null;
  clicked: number | null;
  delivered: number | null;
  blocked: string | null;
  reason: string | null;
}
export interface Activity {
  id: string;
  title: string;
  purpose: Purpose;
  start: number;
  state: "active" | "paused" | "cancelled" | "done";
  channel: Channel;
  total: number;
  pending: number;
  problems: number;
}
export interface CampaignSetup {
  senders: Sender[];
  gmail: string[];
  apollo: boolean;
  callback: string;
  campaigns: Activity[];
}
