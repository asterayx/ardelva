import type {Presentation} from "../tables/presentation";
import type { Column, TableView } from "../tables/types";
// 空间的 HTTP 数据契约。角色按权限递增，单组织模式的管理权限与内容编辑权限分开。
export const roles = ["reader", "commenter", "editor", "admin", "owner"] as const;
export type SpaceRole = (typeof roles)[number];
export const kinds = ["note", "file", "table", "chat", "memory", "task", "meeting"] as const;
export type ItemKind = (typeof kinds)[number];
// kind describes behavior, not another document format. Tables retain their
// structured rows and permissions. Only Markdown bodies have a .md file name.
export const formats = ["markdown","table","attachment"] as const;
export type SpaceFormat = (typeof formats)[number];
export function formatOf(kind:ItemKind):SpaceFormat {
  return kind==="file" ? "attachment" : kind==="table" ? "table" : "markdown";
}
export function documentName(title:string,kind:ItemKind) {
  return formatOf(kind)==="markdown" && !/\.md$/i.test(title) ? title+".md" : title;
}
export interface Space {
  category?: "common" | "department";
  manager?: boolean;
  demoReader?: boolean;
  readOnlyKnowledge?: boolean;
  parent?: string;
  inherit?: number;
  id: string;
  name: string;
  owner: string;
  archived: number;
  role: SpaceRole;
  version: number;
}
export interface Member {
  sample?: boolean;
  id: string;
  name: string;
}
export interface Grant {
  subject: string;
  role: SpaceRole;
}
export interface Item {
  analyticalRevision?:string;
  icon?: string | null;
  pinned?: boolean;
  builtinSkill?: { id: string; lang: "zh" | "en" };
  tags?: string[];
  documentRole?:SpaceRole|"reviewer";
  format?: SpaceFormat;
  filename?: string;
  /** GET space?sizes=1. UTF-8 body or original attachment bytes. */
  size?: number | null;
  attachmentIds?: string[];
  /** Files uploaded by this document. A link alone never grants ownership. */
  ownedAttachmentIds?: string[];
  home?: boolean;
  directory?: import("./directoryTypes").DirectoryKind;
  id: string;
  title: string;
  kind: ItemKind;
  rev: number;
  author: string;
  modified: number;
  deleted: number;
  taskMarkdown?: boolean;
  assignee?: string;
  done?: boolean;
  due?: string;
  factType?: "fact" | "decision" | "rule" | "experience";
  effectiveFrom?: number;
  effectiveUntil?: number;
  supersedes?: {id: string; rev: number};
  supersessionRev?: number;
  unavailablePredecessor?: boolean;
  approved?: boolean;
  approvedRev?: number;
  approvedBy?: string;
  reviewRequired?: boolean;
}
export interface Comment {
  quoted?: string;
  version?: number;
  id: string;
  author: string;
  text: string;
  created: number;
  reply: string;
  mention: string;
  resolved: number;
  ai: number;
}
export interface Field extends Column {
  approval?: boolean;
  reverse?: boolean;
  id: string;
  name: string;
  access: "edit" | "read" | "hidden";
}
export interface RecordData {
  id: string;
  owner: string;
  cells: Record<string, string>;
  display?: Record<string, string>;
  versions: Record<string, number>;
  deleted: number;
  created?: number;
  mtime?: number;
}
export interface EditLog {
  seq: number;
  author: string;
  created: number;
  rowId: string;
  field: string;
  old: string;
  value: string;
}
export interface PendingCell {
  id: string;
  rowId: string;
  field: string;
  value: string;
  author: string;
  created: number;
  version: number;
}
export interface SheetCursor {
  tableVersion?: string;
  stamp: string;
  seq: number;
}
export interface Sheet {
  analytics?:{revision:string;source:string;after?:unknown};
  presentation?:Presentation;
  cursor: SheetCursor;
  total: number;
  offset: number;
  limit: number;
  remind?: string;
  pending: PendingCell[];
  views: TableView[];
  fields: Field[];
  rows: RecordData[];
  ownOnly: boolean;
  view: string;
  sharedView: string;
  changes: EditLog[];
}
export interface Entry extends Item {
  canDictate?: boolean;
  tableVersion?: string;
  text: string;
  comments: Comment[];
  commentsBefore?: number | null;
  commentCount?: number;
  sheet?: Sheet;
  history: { rev: number; author: string; modified: number }[];
}
export interface SpaceHome {
  actor: string;
  spaces: Space[];
  requests: string[];
}
export interface SpaceData extends Space {
  actor: string;
  members: Member[];
  groups: Member[];
  grants: Grant[];
  people: (Member & { canEdit: boolean })[];
  items: Item[];
  pending: Member[];
  notices: { seq: number; author: string; item: string; created: number; seen: number; action: string }[];
}
export interface SpaceTopic {
  name: string;
  zh?: string;
  example?: string;
  sources?: number;
  count: number;
  updated: number;
  readmeId?: string;
}
export interface SpaceSearchStats {
  eligible: number;
  ready: number;
  pending: number;
  failed: number;
  lexical: number;
  passages: number;
  vectorModel: boolean;
  rerank: boolean;
  indexed: boolean;
  running?: boolean;
}
export interface SpaceOverview {
  notes: number;
  tables: number;
  files: number;
  recent30d: number;
  updated: number | null;
  topics: SpaceTopic[];
  home?: { id: string; title: string; summary: string };
  recentItems: Item[];
}
export interface Activity {
  target: string;
  column?: string;
  rowName?: string;
  id: string;
  author: string;
  created: number;
  action: string;
  body: string;
  rev: number;
  field: string;
  reply: string;
  mention: string;
  resolved: number;
  stale?: boolean;
}

export const documentRoles=["reader","commenter","reviewer","editor"] as const;
export type DocumentRole=typeof documentRoles[number];
export type AccessRule={subject:string;role:DocumentRole};
export type Policy={version:number;inherit:boolean;rules:AccessRule[]};

export interface FolderIndex {
  pages: import("../notes/pages").PageEntry[];
  tasks: (import("../notes/todo").NoteTask & { noteId: string; path: string; rev: number })[];
}

/** Pin the shared directories ahead of other tables. */
export function directoryOrder(a:Item,b:Item) {
  const priority=(i:Item)=>i.directory==="departments"?0:i.directory==="people"?1:2;
  return priority(a)-priority(b);
}
