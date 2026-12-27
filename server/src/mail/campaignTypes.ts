// Safe to import from the web client. Credentials are write-only.
export type Purpose = "outreach" | "newsletter";
export type Channel = "smtp" | "gmail" | "ses" | "smartlead";
export type OutboundMode = "off" | "sandbox" | "live";
export type SenderStatus = "unverified" | "proof_only" | "live_ready";
export type SmtpSecurity = "tls" | "starttls";
export type SmtpAuthMode = "auto" | "login" | "plain";

export interface Sender {
  id: string;
  revision: string;
  channel: Channel;
  name?: string;
  standalone?: boolean;
  from: string;
  display: string;
  signature: string;
  limit: number;
  outreach: boolean;
  newsletter: boolean;
  tracking: boolean;
  host: string;
  port?: number;
  security?: SmtpSecurity;
  authMode?: SmtpAuthMode;
  plainTextOnly?: boolean;
  intervalSec?: number;
  username: string;
  region: string;
  configurationSet: string;
  campaign: string;
  status?: SenderStatus;
  verifiedAt?: number | null;
  proofAt?: number | null;
  webhookAt?: number | null;
  pausedReason?: string | null;
  breakerResetAt?: number | null;
  breakerResetSeq?: number | null;
  breakerResetSentSeq?: number | null;
  breakerResetReason?: string | null;
}

export interface Letter {
  email: string;
  subject: string;
  body: string;
  row?: string;
  emailStatus?: string;
  firstName?: string;
  lastName?: string;
  company?: string;
  linkedin?: string;
  inReplyTo?: string;
  references?: string[];
  threadId?: string;
}

export interface CampaignInput {
  proof?: boolean;
  proofEmail?: string;
  sender: string;
  purpose: Purpose;
  title: string;
  table: string;
  topic: string;
  start: number;
  step?: number;
  parentCampaign?: string;
  plainTextOnly?: boolean;
  tableSeq?: number;
  rowIds?: string[];
  emailCol?: string;
  subjectCol?: string;
  bodyCol?: string;
  statusCol?: string;
  nameCol?: string;
  companyCol?: string;
  linkedinCol?: string;
  noteId?: string;
  noteRev?: number;
  subject?: string;
  body?: string;
  letters?: Letter[];
}

export interface PreviewGates {
  mode: OutboundMode;
  channelReady: boolean;
  channelStatus: SenderStatus;
  proofRequired: boolean;
  breakerTripped: boolean;
  blockedReasons: string[];
}

export interface Preview {
  proof?: boolean;
  id: string;
  sender: Sender;
  letters: Letter[];
  excluded: { email: string; reason: string }[];
  warnings?: string[];
  gates?: PreviewGates;
  step?: number;
  noteId?: string;
  noteRev?: number;
  expires: number;
}

export interface Delivery {
  email: string;
  row_id?: string;
  step?: number;
  purpose?: Purpose;
  state: "queued" | "sending" | "unknown" | "failed" | "accepted" | "imported" | "skipped" | "cancelled";
  sent: number | null;
  opened: number | null;
  open_count?: number;
  replied: number | null;
  auto_replied?: number | null;
  reply_snippet?: string | null;
  reply_intent?: string | null;
  clicked: number | null;
  click_count?: number;
  delivered: number | null;
  blocked: string | null;
  bounced?: number | null;
  complained?: number | null;
  unsubscribed?: number | null;
  reason: string | null;
  subject?: string;
  campaign_id?: string;
  campaign_title?: string;
  channel?: Channel;
}

export interface TrackingPage {
  rows: Delivery[];
  total: number;
  hasMore: boolean;
  counts: {
    all: number;
    openedNoReply: number;
    replied: number;
    autoReplied: number;
    blocked: number;
  };
}

export interface Activity {
  id: string;
  title: string;
  purpose: Purpose;
  proof?: number;
  sender?: string;
  start: number;
  state: "active" | "paused" | "cancelled" | "done";
  channel: Channel;
  step?: number;
  pause_reason?: string | null;
  total: number;
  pending: number;
  problems: number;
  sent?: number;
  delivered?: number;
  opened?: number;
  clicked?: number;
  replied?: number;
  bounced?: number;
  unsubscribed?: number;
  complaints?: number;
}

export interface CampaignSetup {
  senders: Sender[];
  gmail: string[];
  apollo: boolean;
  callback: string;
  campaigns: Activity[];
  mode?: OutboundMode;
  allowlist?: string[];
}
