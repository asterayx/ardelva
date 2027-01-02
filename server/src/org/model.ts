// 组织的数据结构（服务端和网页共用，不能依赖 Workers 运行时类型）。设计见 docs/architecture/organizations.md
import type { CustomToolDef, MCPServer, Provider, ServiceConfig } from "../protocol";

export const KNOWLEDGE_ID = "o-ardelvaknowledge0001";
// Keep the deployed ID so old invitations, memberships and space IDs stay valid.
export const COMMUNITY_NAME = "Ardelva Community";
export const communityRoles = ["chat","embedding","rerank","speech","search","extract"] as const;
export type CommunityRole = typeof communityRoles[number];
export type CommunityModes = Record<CommunityRole,"server"|"custom"|"off">;
export type CommunityState = { modes: CommunityModes; names: Partial<Record<CommunityRole,string>>; custom: Partial<Record<CommunityRole,string>>; blocked: CommunityRole[] };
export const KNOWLEDGE_NAME = "Ardelva Knowledge";
export const MAX_MEMBERS = 200;
export type OrgRole = "owner" | "admin" | "member";
export const ORG_ROLES: OrgRole[] = ["owner", "admin", "member"];
export const roleRank: Record<OrgRole, number> = { owner: 3, admin: 2, member: 1 };
export const isAdmin = (r: OrgRole | null | undefined) => r === "owner" || r === "admin";

export function canInviteAs(actor: OrgRole, target: OrgRole, policy: OrgPolicies["invite"], link = false) {
  if (target === "admin") return actor === "owner";
  return target === "member" && (isAdmin(actor) || (!link && policy === "members"));
}

/// 组织策略
export interface TeamPolicy {
  apiMode?: import("./apiMode").ApiMode;
  teamPersonalApi?: "on" | "off";
  teamApiPriority?: "personal" | "organization";
}

export type ContactKind = "directMessages" | "calls";
export type ContactMode = "allow" | "consent" | "off";
export type ContactPolicy = {
  directory: "all" | "lookup" | "private";
  directMessages: ContactMode;
  calls: ContactMode;
};
export type ContactPerson = {userId:string; name:string};
export type ContactState = {
  policy:ContactPolicy;
  admin?:boolean;
  readOnly?:boolean;
  code?:string;
  contacts:(ContactPerson & {id:string;kind:ContactKind;status:"sent"|"received"|"approved"|"blocked"})[];
};
export interface OrgPolicies extends TeamPolicy, Partial<ContactPolicy> {
  /// 成员的私人对话能否用自己配置的模型服务商和外部服务。off：只能用组织配置的（数据只发到组织指定的服务）
  membersOwnProviders: "on" | "off";
  publicLinks?: "on" | "off";
  /// 谁能邀请成员：members（所有成员，只能邀请普通成员）/ admins
  invite: "members" | "admins";
}

/// 组织配置：管理员配置、成员使用（看不到 Key）。结构和个人配置的对应部分一样
export interface OrgConfig {
  providers: Provider[];
  services: ServiceConfig[];
  customTools: CustomToolDef[];
  mcpServers: MCPServer[];
  /// 默认模型：成员没有选、或者只能用组织配置时用它
  selectedProviderID?: string | null;
  /// 每类服务默认用哪个
  activeServiceIDs: Record<string, string>;
}

export const emptyOrgConfig = (): OrgConfig => ({ providers: [], services: [], customTools: [], mcpServers: [], selectedProviderID: null, activeServiceIDs: {} });

export interface OrgSummary { id: string; name: string; role: OrgRole }

export interface OrgInfo {
  hasKnowledgeUsage?: boolean;
  hasKnowledgeIndex?: boolean;
  canManageKnowledge?: boolean;
  single?: boolean;
  about?: string;
  setupPending?: boolean;
  sampleCount?: number;
  overview?: { groups: number; pending: number; models: number; runs: number };
  managedServices?: boolean;
  spacesEnabled?: boolean;
  id: string;
  name: string;
  created: number;
  /// 当前用户的角色
  role: OrgRole;
  policies: OrgPolicies;
  memberCount: number;
  /// 是不是部署时设置的默认组织（DEFAULT_ORG）：所有能登录的人自动加入，不能删除，成员不能自己退出
  isDefault: boolean;
  canConfigureIdentity?: boolean;
}

export interface OrgMember {
  sample?: boolean;
  userId: string;
  email: string | null;
  name: string | null;
  role: OrgRole;
  joined: number;
  groups: string[];
}

export interface OrgGroup { parent?: string; id: string; name: string; members: string[] }

export interface OrgInvite {
  id: string;
  email: string;
  role: OrgRole;
  invitedBy: string;
  created: number;
  expires: number;
}

export interface OrgInviteLink {
  id: string;
  role: OrgRole;
  createdBy: string;
  created: number;
  expires: number;
  maxUses: number;
  uses: number;
}

/// 发给当前用户、还没处理的邀请
export interface PendingInvite { orgId: string; orgName: string; inviteId: string; role: OrgRole; expires: number }

export interface AuditEntry { seq: number; at: number; actor: string; actorName: string | null; action: string; target: string | null; targetName: string | null; detail: string | null }

export interface UsageRow { userId: string; name: string | null; email: string | null; runs: number; inputTokens: number; outputTokens: number }
export interface UsageReport { days: number; total: { runs: number; inputTokens: number; outputTokens: number }; byUser: UsageRow[]; byDay: { day: string; runs: number; inputTokens: number; outputTokens: number }[] }

/// 用户所在组织给个人配置叠加的部分（UserAgent 保存，见 overlay.ts）
export interface OrgOverlayEntry extends TeamPolicy {
  knowledge?: boolean;
  id: string;
  name: string;
  role: OrgRole;
  ownProviders: boolean;
  invitePolicy?: OrgPolicies["invite"];
  config: OrgConfig;
  configRev?: number;
  /// 组织已经保存了哪些密钥（provider.<ID> 等），值不在这里
  secretKeys: string[];
  /// 仅 UserAgent 保存。客户端显示的密钥名 → 组织原始密钥名
  sourceKeys?: Record<string, string>;
}
export interface OrgOverlay { orgs: OrgOverlayEntry[] }

/// GET /api/config 附带的组织信息：网页据此把组织管理的条目显示成只读、在只能用组织配置时隐藏「添加」
export interface ConfigOrgInfo { restricted: boolean; orgs: { id: string; name: string }[] }

/// 组织 ID：o- 加 20 位小写字母和数字
export const ORG_ID = /^o-[a-z0-9]{20}$/;

export interface KnowledgeIndexStatus {
  model:string|null; total:number; ready:number; pending:number; failed:number;
  lexical:number; updated:number|null; running:boolean;
}

export interface CenterReport {
  index:KnowledgeIndexStatus;
  rooms:{id:string;name:string;items:number;changed:number}[];
  kinds:{kind:string;n:number}[];
  month:string; active:number; shares:number; files:number; pending:number; comments:number;
  overdue:number; quota:number; used:number;
  health:{model:string;attempts:number;failed:number;completed:number;ms:number}[];
}

export type OrgProvider = "google" | "logto";
export interface OrgLogin {
  kind: OrgProvider;
  clientId: string;
  issuer: string;
  domain: string;
}
export interface OrgLoginSettings {
  providers: OrgLogin[];
  revision: string;
  issuers: string[];
}
