// 组织配置叠加到个人配置上（纯函数，便于测试）。
// - 组织的模型服务商、服务、工具、MCP 作为只读条目（带 managedBy）放在个人条目前面，成员能选用，看不到 Key；
// - 任一组织关闭了「成员用自己的服务商」时（restricted），个人的这些条目不出现，也不参与运行（仍保存着，策略打开后恢复）；
// - 保存配置时去掉组织的条目（strip），个人配置里只存个人自己的东西。客户端改了、删了组织的条目，下次读取时恢复原样。
import type { UserConfig } from "../protocol";
import { collections, secretPrefix, type Collection } from "../configsync";
import type { ConfigOrgInfo, OrgOverlay, OrgOverlayEntry } from "./model";

type Item = { id: string; managedBy?: { id: string; name: string } | null };

export const restricted = (o: OrgOverlay | null | undefined): boolean => !!o?.orgs.some((x) => !x.ownProviders);

// 在刷新边界解决同类 ID 冲突。保留已分配的 UUID，组织排序变化时也不改变选择和密钥归属。
export function resolveEntries(entries: OrgOverlayEntry[], personal: UserConfig, prior?: OrgOverlay | null): OrgOverlay | null {
  if (!entries.length) return null;
  const orgs = structuredClone(entries);
  for (const coll of collections) {
    const prefix = secretPrefix[coll] + ".";
    const used = new Set((personal[coll] as Item[]).map(x => x.id.toUpperCase()));
    const priorIds = new Map<string, string>();
    for (const org of prior?.orgs ?? []) {
      for (const item of org.config[coll] as Item[]) {
        const key = prefix + item.id.toUpperCase();
        priorIds.set(org.id + "/" + (org.sourceKeys?.[key] ?? key), item.id.toUpperCase());
      }
    }
    // 先为仍存在的旧项保留 ID，再处理新增项。
    const assigned = new Map<Item, string>();
    for (const org of orgs) for (const item of org.config[coll] as Item[]) {
      const key = prefix + item.id.toUpperCase();
      const prev = priorIds.get(org.id + "/" + (org.sourceKeys?.[key] ?? key));
      if (prev && !used.has(prev)) { assigned.set(item, prev); used.add(prev); }
    }
    for (const org of orgs) {
      const ids = new Map<string, string>();
      for (const item of org.config[coll] as Item[]) {
        const old = item.id.toUpperCase();
        const original = org.sourceKeys?.[prefix + old] ?? prefix + old;
        const id = assigned.get(item) ?? (used.has(old) ? crypto.randomUUID().toUpperCase() : old);
        used.add(id);
        item.id = id;
        if (id === old) continue;
        ids.set(old, id);
        (org.sourceKeys ??= {})[prefix + id] = original;
      }
      if (!ids.size) continue;
      const remap = (id: string) => ids.get(id.toUpperCase()) ?? id;
      org.secretKeys = org.secretKeys.map(k => k.startsWith(prefix) ? prefix + remap(k.slice(prefix.length)) : k);
      const c = org.config;
      if (coll === "providers" && c.selectedProviderID) c.selectedProviderID = remap(c.selectedProviderID);
      if (coll === "services") for (const [cat, id] of Object.entries(c.activeServiceIDs)) c.activeServiceIDs[cat] = remap(id);
    }
  }
  return { orgs };
}

/// 组织条目的类别和 ID → 组织 ID
export function managedIndex(o: OrgOverlay | null | undefined): Map<string, string> {
  const m = new Map<string, string>();
  for (const org of o?.orgs ?? []) {
    for (const coll of collections) for (const it of org.config[coll] as Item[]) m.set(coll + "/" + it.id.toUpperCase(), org.id);
  }
  return m;
}

/// 密钥名（provider.<ID> 等）属于哪个组织；个人的返回 null
export function secretOrg(o: OrgOverlay | null | undefined, key: string): string | null {
  const m = /^(provider|service|tool|mcp)\.(.+)$/.exec(key);
  if (!m || !o?.orgs.length) return null;
  const coll = collections.find((c) => secretPrefix[c] === m[1])!;
  const id = m[2].toUpperCase();
  for (const org of o.orgs) if ((org.config[coll] as Item[]).some((x) => x.id.toUpperCase() === id)) return org.id;
  return null;
}

/// 个人配置 + 组织配置 → 实际使用的配置
export function mergeOverlay(personal: UserConfig, o: OrgOverlay | null | undefined): UserConfig {
  if (!o?.orgs.length) return personal;
  const only = restricted(o);
  const out: UserConfig = { ...personal, activeServiceIDs: { ...personal.activeServiceIDs } };
  for (const coll of collections) {
    const seen = new Set<string>();
    const managed: Item[] = [];
    for (const org of o.orgs) {
      for (const it of org.config[coll] as Item[]) {
        const id = it.id.toUpperCase();
        if (seen.has(id)) continue;
        seen.add(id);
        managed.push({ ...it, id, managedBy: { id: org.id, name: org.name } });
      }
    }
    const own = only ? [] : (personal[coll] as Item[]).filter((x) => !x.managedBy && !seen.has(x.id.toUpperCase()));
    (out as unknown as Record<Collection, Item[]>)[coll] = [...managed, ...own];
  }
  const has = (coll: Collection, id: string | null | undefined) => !!id && (out[coll] as Item[]).some((x) => x.id === id.toUpperCase());

  // 当前模型：个人选的还在就用它，否则用组织的默认模型
  if (!has("providers", personal.selectedProviderID)) {
    const def = o.orgs.map((x) => x.config.selectedProviderID).find((id) => has("providers", id));
    out.selectedProviderID = def?.toUpperCase() ?? out.providers[0]?.id ?? null;
  }
  // 每类服务：个人选的还在（只能用组织配置时，只剩组织的条目）就用它，否则用组织的默认
  const cats = new Set<string>([...Object.keys(personal.activeServiceIDs ?? {}), ...o.orgs.flatMap((x) => Object.keys(x.config.activeServiceIDs ?? {}))]);
  for (const cat of cats) {
    const mine = personal.activeServiceIDs?.[cat];
    const orgDef = o.orgs.map((x) => x.config.activeServiceIDs?.[cat]).find((id) => has("services", id));
    if (has("services", mine)) out.activeServiceIDs[cat] = mine!.toUpperCase();
    else if (orgDef) out.activeServiceIDs[cat] = orgDef.toUpperCase();
    else delete out.activeServiceIDs[cat];
  }
  return out;
}

/// 要保存的配置（基于 mergeOverlay 的结果改过）→ 个人配置：去掉组织的条目；只能用组织配置时，个人条目保持原样（不能增删改）
export function stripOverlay(edited: UserConfig, personal: UserConfig, o: OrgOverlay | null | undefined): UserConfig {
  if (!o?.orgs.length) return edited;
  const only = restricted(o);
  const managed = managedIndex(o);
  const out: UserConfig = { ...edited };
  for (const coll of collections) {
    (out as unknown as Record<Collection, Item[]>)[coll] = only
      ? personal[coll] as Item[]
      : [
          ...(edited[coll] as Item[]).filter(x => !x.managedBy && !managed.has(coll + "/" + x.id.toUpperCase())),
          ...(personal[coll] as Item[]).filter(x => managed.has(coll + "/" + x.id.toUpperCase())),
        ];
  }
  // 模型和服务的选择：和叠加后看到的一样（没动过）就保留个人原来的（叠加时可能换成了组织的默认，策略变了以后要能恢复）；
  // 改过的照常保存（只能用组织配置时，只能选组织的条目）
  const view = mergeOverlay(personal, o);
  const sel = (edited.selectedProviderID ?? null)?.toUpperCase() ?? null;
  if (sel === (view.selectedProviderID ?? null) || (only && !managed.has("providers/" + sel))) out.selectedProviderID = personal.selectedProviderID;
  out.activeServiceIDs = { ...personal.activeServiceIDs };
  for (const cat of new Set([...Object.keys(edited.activeServiceIDs ?? {}), ...Object.keys(view.activeServiceIDs)])) {
    const id = edited.activeServiceIDs?.[cat]?.toUpperCase();
    if (id === view.activeServiceIDs[cat]) continue;
    if (!id) { if (!only) delete out.activeServiceIDs[cat]; continue; }
    if (only && !managed.has("services/" + id)) continue;
    out.activeServiceIDs[cat] = id;
  }
  return out;
}

export function configOrgInfo(o: OrgOverlay | null | undefined): ConfigOrgInfo | null {
  if (!o?.orgs.length) return null;
  return { restricted: restricted(o), orgs: o.orgs.map((x) => ({ id: x.id, name: x.name })) };
}

/// 组织已保存的密钥名（GET /api/config 的 secretKeys 要带上，客户端才不会显示「无 API Key」）
export const overlaySecretKeys = (o: OrgOverlay | null | undefined): string[] => (o?.orgs ?? []).flatMap((x) => x.secretKeys);

/// 个人配置的修改：不能改、删组织管理的条目；只能用组织配置时不能增删改个人的条目。返回出错说明，没问题返回 null
export function checkOps(ops: { op?: string; coll?: string; id?: string; item?: { id?: unknown } }[], o: OrgOverlay | null | undefined): string | null {
  if (!o?.orgs.length) return null;
  const managed = managedIndex(o);
  const only = restricted(o);
  for (const op of ops) {
    if (op?.op !== "put" && op?.op !== "delete") continue;
    const id = String((op.op === "put" ? op.item?.id : op.id) ?? "").toUpperCase();
    if (op.coll ? managed.has(op.coll + "/" + id) : collections.some(c => managed.has(c + "/" + id))) return "这一项由组织管理，不能修改";
    if (only) return "组织要求只使用组织配置的模型和服务，不能添加自己的";
  }
  return null;
}
