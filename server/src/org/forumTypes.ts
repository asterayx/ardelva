// Public forum records never contain the account ID, membership epoch or contact data.
export interface ForumBoard { id: string; name: string; moderate: boolean; mutedUntil: number }
export interface ForumSettings {
  enabled: boolean;
  admin: boolean;
  readOnly: boolean;
  boards: ForumBoard[];
  withdrawals?:boolean;
  knowledge?: { space: string; publish: boolean };
}
interface ForumPost {
  id: string;
  body: string;
  author: string; // Organization-local pseudonym. Empty after the membership ends.
  mine: boolean;
  licensed?: boolean;
  canRevoke?: boolean;
  reference?: ForumReference;
  feature?: ForumReference;
  created: number;
  version: number;
}
export interface ForumTopic extends ForumPost {
  board: string;
  title: string;
  updated: number;
  replies: number;
  accepted: string | null;
  locked: boolean;
  pinned: boolean;
  following: boolean;
}
export interface ForumReply extends ForumPost {
  quote: string | null;
  quotePreview?: string;
}
export interface ForumPage {
  topics: ForumTopic[];
  next: string | null;
}
export interface ForumDetail {
  topic: ForumTopic;
  replies: ForumReply[];
  next: string | null;
}

export type ForumAction = "lock" | "unlock" | "pin" | "unpin" | "hide" | "restore" | "dismiss";
export interface ForumCase {
  id: string;
  topic: string;
  reply: string | null;
  title: string;
  author: string;
  body: string;
  reason: string;
  reportCount: number;
  reasons: string[];
  created: number;
  hidden: boolean;
  canReview: boolean;
  version: number;
}
export interface ForumQueue {
  moderators: string[];
  mutes: {author: string; until: number}[];
  cases: ForumCase[];
  next: string | null;
}
export interface ForumNotice {
  id: string;
  topic: string | null;
  title: string | null;
  reply: string | null;
  kind: "reply" | "quote" | "following" | "review" | "hidden";
  read: boolean;
  created: number;
}
export interface ForumNotifications {
  items: ForumNotice[];
  unread: number;
  next: string | null;
}

/** Unavailable links retain no title, body or document identifier. */
export type ForumReference = { space: string; id: string; title: string } | null;
export interface ForumFeature {
  id: string;
  topic: string;
  reply: string | null;
  version: number;
  title: string;
  body: string;
  source: string;
  stale: boolean;
  licensed: boolean;
  status: "pending" | "published";
  entry?: ForumReference;
  indexed: boolean;
  created: number;
}
export interface ForumFeatures {
  items: ForumFeature[];
  next: string | null;
}
