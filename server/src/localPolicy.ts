import { roleOf, type Plan, type Role } from "./serverDefaults";
import { defaultConfig } from "./defaults";
import { localChat, serverEndpoint, type LocalAI } from "./localModels";
import type { UserConfig } from "./protocol";
import type { ConfigOp } from "./configsync";

// One stable deployment entry per role, regardless of how many weights are on disk.
// Keep external selections, IDs and credentials when upgrading a pre-policy account.
export function reconcileLocal(c: UserConfig, ai: LocalAI, model?: string): UserConfig {
  const local = (item: {baseURL: string}) => serverEndpoint(ai, item.baseURL);
  const defaults = defaultConfig(false, {baseURL: ai.baseURL, model: model ?? ai.chat[0].id});
  const fixed = defaults.providers[0];
  fixed.name = localChat(ai, fixed)?.name ?? fixed.model;
  const old = c.providers.filter(local);
  fixed.id = (old.find(p => p.model === fixed.model) ?? old[0])?.id ?? fixed.id;
  const remap = (id?: string | null) => old.some(p => p.id === id) ? fixed.id : id;
  const services = defaults.services.filter(local);
  const activeServiceIDs = {...c.activeServiceIDs};
  for (const service of services) {
    const matches = c.services.filter(item => local(item) && item.kind === service.kind);
    service.id = (matches.find(item => item.model === service.model) ?? matches[0])?.id ?? service.id;
    for (const [cat, id] of Object.entries(activeServiceIDs))
      if (matches.some(item => item.id === id)) activeServiceIDs[cat] = service.id;
  }
  const settings = {...c.settings};
  if (settings.memoryProviderID) settings.memoryProviderID = remap(settings.memoryProviderID);
  return {...c, providers:[fixed, ...c.providers.filter(p => !local(p))],
    services:[...services, ...c.services.filter(s => !local(s))],
    selectedProviderID:remap(c.selectedProviderID) ?? fixed.id, activeServiceIDs, settings};
}

const locked = "服务器默认服务由部署管理员配置。";
const upper = (s: string) => s.toUpperCase();
const fields = (item: object) => JSON.stringify(Object.entries(item)
  .filter(([,v]) => v != null).sort(([a],[b]) => a.localeCompare(b)));

// Validate before applying changes or clearing obsolete secrets. Check both the
// final document (including legacy PUT) and individual operations in a batch.
export function localEditError(ai: LocalAI | undefined, current: UserConfig, next: UserConfig,
  secrets?: Record<string, string>, ops: ConfigOp[] = [], plan?: Plan, hidden = new Set<string>()): string | undefined {
  if (!ai && !plan) return;
  const protectedItem = (p: {serverDefault?:boolean; baseURL:string}) =>
    p.serverDefault || serverEndpoint(ai,p.baseURL);
  for (const coll of ["providers", "services"] as const) {
    const prefix = coll === "providers" ? "provider." : "service.";
    const reserved = new Map(current[coll].filter(protectedItem).map(p => [upper(p.id),p]));
    const seen = new Set<string>();
    if (!Array.isArray(next[coll])) return locked;
    for (const p of next[coll]) {
      if (!p || typeof p.id !== "string" || (p.baseURL != null && typeof p.baseURL !== "string") || seen.has(upper(p.id))) return locked;
      seen.add(upper(p.id));
      const fixed = reserved.get(upper(p.id));
      if (hidden.has(prefix+upper(p.id))) return locked;
      if (fixed ? fields(p) !== fields(fixed) : protectedItem(p)) return locked;
      if (!fixed && !p.managedBy && plan?.locked.includes(coll==="providers" ? "chat" : roleOf(p) as Role)) return locked;
    }
    for (const id of reserved.keys()) if (!seen.has(id)) return locked;
    if (coll === "providers" && next.selectedProviderID && !seen.has(next.selectedProviderID)) return locked;
    for (const key of Object.keys(secrets ?? {}))
      if (key.startsWith(prefix) && (reserved.has(upper(key.slice(prefix.length))) ||
          hidden.has(prefix+upper(key.slice(prefix.length))))) return locked;
    for (const op of ops) {
      if (op.op === "delete" && op.coll === coll && (reserved.has(upper(String(op.id))) || hidden.has(prefix+upper(String(op.id))))) return locked;
      if (op.op === "put" && op.coll === coll &&
          (reserved.has(upper(op.item.id)) || hidden.has(prefix+upper(op.item.id)) || op.item.serverDefault || serverEndpoint(ai,op.item.baseURL))) return locked;
    }
  }
}
