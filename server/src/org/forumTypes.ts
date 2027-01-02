// Public forum records never contain the account ID, membership epoch or contact data.
export interface ForumBoard { id: string; name: string }
export interface ForumSettings {
  enabled: boolean;
  admin: boolean;
  readOnly: boolean;
  boards: ForumBoard[];
}
interface ForumPost {
  id: string;
  body: string;
  author: string; // Organization-local pseudonym. Empty after the membership ends.
  mine: boolean;
  created: number;
  version: number;
}
export interface ForumTopic extends ForumPost {
  board: string;
  title: string;
  updated: number;
  replies: number;
  accepted: string | null;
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
