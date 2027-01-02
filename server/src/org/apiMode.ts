import type { OrgPolicies } from "./model";

export const apiModes = ["managed", "separate", "free"] as const;
export type ApiMode = typeof apiModes[number];

// One persisted decision. Old clients and overlays still consume the derived flags.
export function modelPolicy(apiMode: ApiMode) {
  return {
    apiMode,
    membersOwnProviders: apiMode === "managed" ? "off" : "on",
    teamPersonalApi: apiMode === "free" ? "on" : "off",
    teamApiPriority: apiMode === "free" ? "personal" : "organization",
  } as const;
}

type Legacy = Partial<OrgPolicies>;
export function readApiMode(p: Legacy, managed: boolean, isDefault: boolean, knowledge: boolean): ApiMode {
  if (p.apiMode !== undefined) {
    if (!apiModes.includes(p.apiMode) || (p.apiMode === "managed" && !managed)) return "separate";
    return p.apiMode;
  }
  // Only the untouched, three-field seed was installed automatically. Preserve
  // restrictions saved by an administrator, including on ordinary organizations.
  if (knowledge && p.invite === "admins" && p.teamPersonalApi === "off" &&
      p.teamApiPriority === "organization" && Object.keys(p).length === 3) return "free";
  if (managed && (p.membersOwnProviders ?? (isDefault ? "off" : "on")) === "off") return "managed";
  // Never silently switch an organization-first installation to a personal endpoint.
  if (p.teamPersonalApi === "off" || p.teamApiPriority === "organization") return "separate";
  return "free";
}

export function changeApiMode(cur: ApiMode, patch: Legacy, managed: boolean): ApiMode | undefined {
  const {apiMode, membersOwnProviders: own, teamPersonalApi: personal, teamApiPriority: priority} = patch;
  if (apiMode !== undefined) {
    if (!apiModes.includes(apiMode) || (apiMode === "managed" && !managed)) return;
    const expected = modelPolicy(apiMode);
    for (const k of ["membersOwnProviders","teamPersonalApi","teamApiPriority"] as const)
      if (patch[k] !== undefined && patch[k] !== expected[k]) return;
    return apiMode;
  }
  if ([own,personal].some(v=>v!==undefined && v!=="on" && v!=="off") ||
      (priority!==undefined && priority!=="personal" && priority!=="organization")) return;
  if (managed && (own ?? modelPolicy(cur).membersOwnProviders) === "off") return "managed";
  if (personal === "off" || priority === "organization") return "separate";
  if (personal === "on") return "free";
  return cur === "managed" ? "separate" : cur;
}
