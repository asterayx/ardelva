import type { Env } from "../types";

// Existing installations with a mandatory company retain the administrator's
// restrictions. Self-service accounts never inherit another tenant's services.
export function managedServices(env: Env) {
  const mode = env.ORG_SERVICE_MODE?.trim().toLowerCase();
  return mode === "managed" || (!!env.DEFAULT_ORG?.trim() && mode !== "separate");
}

export function canCreateOrg(env: Env, userId: string) {
  const mode = env.ORG_CREATE?.trim().toLowerCase();
  if (!mode) return !env.DEFAULT_ORG?.trim();
  if (mode === "anyone") return true;
  return mode === "allowlist" && !!userId &&
    (env.ORG_CREATORS ?? "").split(",").some(id => id.trim() === userId);
}

export function spacesEnabled(env: Env) {
  return env.TEAM_SPACES?.trim().toLowerCase() !== "off";
}
