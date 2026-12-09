// 组织：我的组织和邀请（/api/orgs），组织管理（/api/o/<组织ID>/…，由服务端检查权限）
import { api, type ConfigState } from "./api";
import type {
  AuditEntry, OrgGroup, OrgInfo, OrgInvite, OrgInviteLink, OrgMember, OrgPolicies, OrgRole, OrgSummary, PendingInvite, UsageReport,
} from "../../src/org/model";

export type { AuditEntry, OrgGroup, OrgInfo, OrgInvite, OrgInviteLink, OrgMember, OrgPolicies, OrgRole, OrgSummary, PendingInvite, UsageReport };

export interface MyOrgs { orgs: OrgSummary[]; invites: PendingInvite[]; canCreate: boolean }

const o = (id: string, path = "") => `/o/${encodeURIComponent(id)}${path}`;

export const Orgs = {
  mine: () => api<MyOrgs>("GET", "/orgs"),
  create: (name: string) => api<{ org: OrgSummary }>("POST", "/orgs", { name }),
  accept: (orgId: string, inviteId: string) => api<{ org: OrgSummary }>("POST", "/orgs/accept", { orgId, inviteId }),
  decline: (orgId: string, inviteId: string) => api("POST", "/orgs/decline", { orgId, inviteId }),
  linkInfo: (code: string) => api<{ orgId: string; orgName: string; role: OrgRole; member: boolean }>("GET", `/orgs/link?code=${encodeURIComponent(code)}`),
  join: (code: string) => api<{ org: OrgSummary }>("POST", "/orgs/join", { code }),

  info: (id: string) => api<OrgInfo>("GET", o(id)),
  rename: (id: string, name: string) => api<OrgInfo>("PATCH", o(id), { name }),
  members: (id: string, removed = false) => api<OrgMember[]>("GET", o(id, `/members${removed ? "?removed=1" : ""}`)),
  setRole: (id: string, userId: string, role: OrgRole) => api("PATCH", o(id, `/members/${encodeURIComponent(userId)}`), { role }),
  remove: (id: string, userId: string) => api("DELETE", o(id, `/members/${encodeURIComponent(userId)}`)),
  restore: (id: string, userId: string) => api("POST", o(id, `/members/${encodeURIComponent(userId)}/restore`)),
  leave: (id: string) => api("DELETE", o(id, "/members/me")),
  groups: (id: string) => api<OrgGroup[]>("GET", o(id, "/groups")),
  createGroup: (id: string, name: string) => api<OrgGroup>("POST", o(id, "/groups"), { name }),
  renameGroup: (id: string, gid: string, name: string) => api("PATCH", o(id, `/groups/${gid}`), { name }),
  deleteGroup: (id: string, gid: string) => api("DELETE", o(id, `/groups/${gid}`)),
  setGroupMembers: (id: string, gid: string, userIds: string[]) => api("PUT", o(id, `/groups/${gid}/members`), { userIds }),
  invites: (id: string) => api<OrgInvite[]>("GET", o(id, "/invites")),
  invite: (id: string, emails: string[], role: OrgRole) => api<{ invited: string[]; skipped: string[] }>("POST", o(id, "/invites"), { emails, role }),
  revokeInvite: (id: string, inviteId: string) => api("DELETE", o(id, `/invites/${inviteId}`)),
  links: (id: string) => api<OrgInviteLink[]>("GET", o(id, "/invite-links")),
  createLink: (id: string, opts: { role: OrgRole; days: number; maxUses: number }) => api<{ id: string; code: string }>("POST", o(id, "/invite-links"), opts),
  revokeLink: (id: string, linkId: string) => api("DELETE", o(id, `/invite-links/${linkId}`)),
  config: (id: string) => api<ConfigState>("GET", o(id, "/config")),
  configOps: (id: string, ops: unknown[], secrets?: Record<string, string>) => api<ConfigState>("POST", o(id, "/config/ops"), { ops, secrets }),
  setPolicies: (id: string, p: Partial<OrgPolicies>) => api<OrgInfo>("PUT", o(id, "/policies"), p),
  audit: (id: string, before?: number) => api<AuditEntry[]>("GET", o(id, `/audit?limit=50${before ? `&before=${before}` : ""}`)),
  usage: (id: string, days: number) => api<UsageReport>("GET", o(id, `/usage?days=${days}`)),
};

/// 邀请链接的完整地址（打开后登录、确认加入）
export const joinURL = (code: string) => `${location.origin}/join/${encodeURIComponent(code)}`;
