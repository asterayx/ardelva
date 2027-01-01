// 组织：我的组织和邀请（/api/orgs），组织管理（/api/o/<组织ID>/…，由服务端检查权限）
import { api, auth, type ConfigState } from "./api";
import type {
  CommunityModes, AuditEntry, OrgGroup, OrgInfo, OrgInvite, OrgInviteLink, OrgMember, OrgPolicies, OrgRole, OrgSummary, PendingInvite, UsageReport,
} from "../../src/org/model";
import type { AssistantInboxItem, MemberAssistantInfo, OrgBotInfo } from "../../src/im/types";

export type {
  AssistantInboxItem, AuditEntry, MemberAssistantInfo, OrgBotInfo, OrgGroup, OrgInfo,
  OrgInvite, OrgInviteLink, OrgMember, OrgPolicies, OrgRole, OrgSummary, PendingInvite, UsageReport,
};

export interface MyOrgs { communityAvailable?: boolean; single?: boolean; orgs: OrgSummary[]; invites: PendingInvite[]; canCreate: boolean; canInitializeKnowledge?: boolean; canCreateKnowledge?: boolean; spacesEnabled?: boolean }

export interface OrgAssistantsState {
  bots: OrgBotInfo[];
  memberAssistants: MemberAssistantInfo[];
  myAssistant: MemberAssistantInfo;
  spaces: { id: string; name: string }[];
  models: { id: string; name: string; model: string }[];
}

const o = (id: string, path = "") => `/o/${encodeURIComponent(id)}${path}`;

export const Orgs = {
  mine: (signal?: AbortSignal) => api<MyOrgs>("GET", "/orgs", undefined, { signal }),
  knowledge: () => api<{ org: OrgSummary }>("POST", "/orgs/knowledge", {}),
  joinCommunity: (proof?: unknown) => api<{org: OrgSummary}>("POST", "/orgs/community", {proof}),
  createKnowledge: () => api<{org: OrgSummary}>("POST", "/orgs", {knowledge:true}),
  create: async (name: string, example = false) => {
    const key = (example ? "org.example:" : "org.create:") + auth.userId;
    const pending = sessionStorage.getItem(key);
    const requestId = pending?.slice(36) === name ? pending.slice(0,36) : crypto.randomUUID();
    sessionStorage.setItem(key, requestId + name);
    const result = await api<{org: OrgSummary}>("POST", "/orgs", {name, requestId, example});
    sessionStorage.removeItem(key);
    return result;
  },
  accept: (orgId: string, inviteId: string, proof?: unknown) => api<{ org: OrgSummary }>("POST", "/orgs/accept", { orgId, inviteId, proof }),
  decline: (orgId: string, inviteId: string) => api("POST", "/orgs/decline", { orgId, inviteId }),
  linkInfo: (code: string, signal?: AbortSignal) => api<{ orgId: string; orgName: string; role: OrgRole; member: boolean }>("GET", `/orgs/link?code=${encodeURIComponent(code)}`, undefined, { signal }),
  join: (code: string, proof?: unknown) => api<{ org: OrgSummary }>("POST", "/orgs/join", { code, proof }),

  info: (id: string, signal?: AbortSignal) => api<OrgInfo>("GET", o(id), undefined, { signal }),
  rename: (id: string, name: string) => api<OrgInfo>("PATCH", o(id), { name }),
  members: (id: string, removed = false, signal?: AbortSignal) => api<OrgMember[]>("GET", o(id, `/members${removed ? "?removed=1" : ""}`), undefined, { signal }),
  setRole: (id: string, userId: string, role: OrgRole) => api("PATCH", o(id, `/members/${encodeURIComponent(userId)}`), { role }),
  remove: (id: string, userId: string) => api("DELETE", o(id, `/members/${encodeURIComponent(userId)}`)),
  restore: (id: string, userId: string) => api("POST", o(id, `/members/${encodeURIComponent(userId)}/restore`)),
  leave: (id: string) => api("DELETE", o(id, "/members/me")),
  groups: (id: string, signal?: AbortSignal) => api<OrgGroup[]>("GET", o(id, "/groups"), undefined, { signal }),
  createGroup: (id: string, name: string) => api<OrgGroup>("POST", o(id, "/groups"), { name }),
  renameGroup: (id: string, gid: string, name: string) => api("PATCH", o(id, `/groups/${gid}`), { name }),
  deleteGroup: (id: string, gid: string) => api("DELETE", o(id, `/groups/${gid}`)),
  setGroupMembers: (id: string, gid: string, userIds: string[]) => api("PUT", o(id, `/groups/${gid}/members`), { userIds }),
  invites: (id: string, signal?: AbortSignal) => api<OrgInvite[]>("GET", o(id, "/invites"), undefined, { signal }),
  invite: (id: string, emails: string[], role: OrgRole) => api<{ invited: string[]; skipped: string[] }>("POST", o(id, "/invites"), { emails, role }),
  revokeInvite: (id: string, inviteId: string) => api("DELETE", o(id, `/invites/${inviteId}`)),
  links: (id: string, signal?: AbortSignal) => api<OrgInviteLink[]>("GET", o(id, "/invite-links"), undefined, { signal }),
  createLink: (id: string, opts: { role: OrgRole; days: number; maxUses: number }) => api<{ id: string; code: string }>("POST", o(id, "/invite-links"), opts),
  revokeLink: (id: string, linkId: string) => api("DELETE", o(id, `/invite-links/${linkId}`)),
  config: (id: string, signal?: AbortSignal) => api<ConfigState>("GET", o(id, "/config"), undefined, { signal }),
  configOps: (id: string, baseRev: number, ops: unknown[], secrets?: Record<string, string>, modes?: Partial<CommunityModes>) => api<ConfigState>("POST", o(id, "/config/ops"), { baseRev, ops, secrets, modes }),
  testRtc: (id: string, serviceId?: string) => api<{ ok: boolean; rooms?: number; source?: string; url?: string; error?: string }>("POST", o(id, "/config/rtc-test"), { serviceId }),
  setPolicies: (id: string, p: Partial<OrgPolicies>) => api<OrgInfo>("PUT", o(id, "/policies"), p),
  audit: (id: string, before?: number, signal?: AbortSignal) => api<AuditEntry[]>("GET", o(id, `/audit?limit=50${before ? `&before=${before}` : ""}`), undefined, { signal }),
  usage: (id: string, days: number, signal?: AbortSignal) => api<UsageReport>("GET", o(id, `/usage?days=${days}`), undefined, { signal }),

  assistants: (id: string, signal?: AbortSignal) => api<OrgAssistantsState>("GET", o(id, "/assistants"), undefined, { signal }),
  updateMyAssistant: (id: string, body: {
    enabled?: boolean;
    displayName?: string;
    bio?: string;
    allowFreeBusy?: boolean;
    allowInboxCapture?: boolean;
  }) => api<{ myAssistant: MemberAssistantInfo }>("PUT", o(id, "/assistants/me"), body),
  createBot: (id: string, body: {
    name: string;
    description?: string;
    systemPrompt?: string;
    modelId?: string | null;
    spaceIds?: string[];
    enabled?: boolean;
  }) => api<{ bot: OrgBotInfo }>("POST", o(id, "/assistants/bots"), body),
  updateBot: (id: string, botId: string, body: Partial<{
    name: string;
    description: string;
    systemPrompt: string;
    modelId: string | null;
    spaceIds: string[];
    enabled: boolean;
  }>) => api<{ bot: OrgBotInfo }>("PATCH", o(id, `/assistants/bots/${encodeURIComponent(botId)}`), body),
  deleteBot: (id: string, botId: string) => api<{ ok: boolean }>("DELETE", o(id, `/assistants/bots/${encodeURIComponent(botId)}`)),
};

export const AssistantInboxAPI = {
  list: (orgId?: string, status?: string, signal?: AbortSignal, id?: string) => {
    const q = new URLSearchParams();
    if (orgId) q.set("orgId", orgId);
    if (status) q.set("status", status);
    if (id) q.set("id", id);
    const qs = q.toString();
    return api<{ items: AssistantInboxItem[]; pendingCount: number; focusItem?: AssistantInboxItem | null }>(
      "GET",
      `/assistant-inbox${qs ? `?${qs}` : ""}`,
      undefined,
      { signal },
    );
  },
  decide: (id: string, action: "approve" | "reject", notifyChannel = true) =>
    api<{ item: AssistantInboxItem }>("POST", `/assistant-inbox/${encodeURIComponent(id)}/decide`, { action, notifyChannel }),
};

/// 邀请链接的完整地址（打开后登录、确认加入）
export const joinURL = (code: string) => `${location.origin}/join/${encodeURIComponent(code)}`;
