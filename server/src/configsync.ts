// 按用户同步配置：配置以服务端为准，各设备提交「改动」而不是整份配置。
// 改动按条目合并：两台设备改了不同的服务商 / 工具互不影响；同一条目以后到的为准；设置按字段合并
// （品牌 settings.brand 是一个字段：整个对象一起替换，服务器整理后保存，见 notes/brand.ts 的 normalizeBrand）。
import type { AppSettings, UserConfig } from "./types";
import { normalizeBrand } from "./notes/brand";

export type Collection = "providers" | "services" | "customTools" | "mcpServers";
export const collections: Collection[] = ["providers", "services", "customTools", "mcpServers"];
/// 条目对应的密钥前缀（与 iOS 钥匙串一致）
export const secretPrefix: Record<Collection, string> = { providers: "provider", services: "service", customTools: "tool", mcpServers: "mcp" };

export type ConfigOp =
  | { op: "put"; coll: Collection; item: { id: string } & Record<string, unknown> }
  | { op: "delete"; coll: Collection; id: string }
  | { op: "move"; coll: Collection; ids: string[] }
  | { op: "settings"; patch: Partial<AppSettings> }
  | { op: "select"; providerID: string | null }
  | { op: "active"; category: string; serviceID: string | null };

/// 由服务端维护、客户端不能改的设置字段
const SERVER_SETTINGS = new Set<string>(["timeZone"]);
const ID = /^[A-Za-z0-9-]{1,64}$/;

export interface ApplyResult { config: UserConfig; deletedSecrets: string[]; errors: string[] }

function destination(coll: Collection, item: object) {
  const value = item as Record<string, unknown>;
  const url = String(value[coll === "customTools" ? "urlTemplate" : coll === "mcpServers" ? "url" : "baseURL"] ?? "").trim();
  return JSON.stringify([coll === "services" ? value.kind : null, url.replace(/\/+$/, "")]);
}

export function obsoleteSecrets(current: UserConfig, next: UserConfig) {
  return collections.flatMap(coll => {
    const updated = new Map(next[coll].map(item => [item.id.toUpperCase(), destination(coll, item)]));
    return current[coll].filter(item => !item.managedBy && updated.get(item.id.toUpperCase()) !== destination(coll, item))
      .map(item => secretPrefix[coll] + "." + item.id.toUpperCase());
  });
}

export function applyOps(current: UserConfig, ops: ConfigOp[]): ApplyResult {
  const c: UserConfig = structuredClone(current);
  const deletedSecrets: string[] = [];
  const errors: string[] = [];
  for (const [i, op] of ops.entries()) {
    const bad = (why: string) => errors.push(`第 ${i + 1} 项：${why}`);
    switch (op?.op) {
      case "put": {
        if (!collections.includes(op.coll)) { bad("未知的配置类型"); break; }
        const item = op.item;
        if (!item || typeof item !== "object" || typeof item.id !== "string" || !ID.test(item.id)) { bad("条目缺少有效的 id"); break; }
        const list = c[op.coll] as unknown as { id: string }[];
        const id = item.id.toUpperCase();
        const { managedBy: _managedBy, ...values } = item;
        const next = { ...values, id };
        const at = list.findIndex((x) => x.id.toUpperCase() === id);
        if (at >= 0 && destination(op.coll, list[at]) !== destination(op.coll, item))
          deletedSecrets.push(secretPrefix[op.coll] + "." + id);
        if (at >= 0) list[at] = next; else list.push(next);
        break;
      }
      case "delete": {
        if (!collections.includes(op.coll)) { bad("未知的配置类型"); break; }
        const id = String(op.id ?? "").toUpperCase();
        const list = c[op.coll] as unknown as { id: string }[];
        const at = list.findIndex((x) => x.id.toUpperCase() === id);
        if (at >= 0) list.splice(at, 1);
        deletedSecrets.push(`${secretPrefix[op.coll]}.${id}`);
        if (op.coll === "providers" && c.selectedProviderID?.toUpperCase() === id) c.selectedProviderID = c.providers[0]?.id ?? null;
        if (op.coll === "services") {
          for (const [k, v] of Object.entries(c.activeServiceIDs)) if (v?.toUpperCase() === id) delete c.activeServiceIDs[k];
        }
        break;
      }
      case "move": {
        if (!collections.includes(op.coll) || !Array.isArray(op.ids)) { bad("排序参数无效"); break; }
        const list = c[op.coll] as unknown as { id: string }[];
        const rank = new Map(op.ids.map((id, k) => [String(id).toUpperCase(), k]));
        // 没列出的条目（比如别的设备刚加的）保持在后面
        list.sort((a, b) => (rank.get(a.id.toUpperCase()) ?? 1e9) - (rank.get(b.id.toUpperCase()) ?? 1e9));
        break;
      }
      case "settings": {
        if (!op.patch || typeof op.patch !== "object") { bad("设置格式错误"); break; }
        for (const [k, v] of Object.entries(op.patch)) {
          if (SERVER_SETTINGS.has(k)) continue;
          if (v != null && ((k === "speechCustomWords" && typeof v !== "string") ||
              (k === "speechMemoryHints" && typeof v !== "boolean"))) { bad("语音词库设置格式错误"); continue; }
          if (k === "defaultBrand" && (typeof v !== "string" || !/^(auto|none|personal|o-[a-z0-9]{20})$/.test(v))) {
            bad("默认品牌无效"); continue;
          }
          if (k === "brand") {
            if (v === null) { delete c.settings.brand; continue; }
            if (!v || typeof v !== "object" || Array.isArray(v)) { bad("品牌设置格式错误"); continue; }
            c.settings.brand = normalizeBrand(v);
            continue;
          }
          if (k === "maxSteps") {
            if (typeof v !== "number" || !Number.isFinite(v) || v < 1) {
              bad("每次回复最多工具轮数至少为 1"); continue;
            }
            c.settings.maxSteps = Math.trunc(v);
            continue;
          }
          (c.settings as unknown as Record<string, unknown>)[k] = v;
        }
        break;
      }
      case "select":
        c.selectedProviderID = op.providerID ? String(op.providerID).toUpperCase() : null;
        break;
      case "active":
        if (typeof op.category !== "string") { bad("类别无效"); break; }
        if (op.serviceID) c.activeServiceIDs[op.category] = String(op.serviceID).toUpperCase();
        else delete c.activeServiceIDs[op.category];
        break;
      default:
        bad("未知的操作");
    }
  }
  return { config: c, deletedSecrets, errors };
}

/// 返回给客户端的配置：不含设备工具（那是设备的属性，不是用户配置）
export function publicConfig(c: UserConfig): UserConfig {
  const { clientTools: _t, ...rest } = c;
  const result = { ...rest } as UserConfig;
  for (const coll of collections) {
    const field = coll === "services" || coll === "providers" ? "extraHeaders" : "headers";
    Object.assign(result, { [coll]: c[coll].map(item => item.managedBy ? { ...item, [field]: "" } : item) });
  }
  return result;
}
