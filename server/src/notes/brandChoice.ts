import { brandOf, type BrandConfig, type LogoRef } from "./brand";

export interface PublishedBrand {
  rev: number;
  brand: BrandConfig;
  allowPersonal: boolean;
  required: boolean;
}
export interface BrandSource {
  brand: BrandConfig | null;
  readLogo?: (ref: LogoRef) => Promise<Uint8Array | null>;
}
export type BrandSettings = { brand?: unknown; defaultBrand?: string };
/// 「自动」时个人文档能用的组织品牌：发布过、允许个人文档使用、已开启
export const autoUsable = (published?: PublishedBrand | null) => !!published?.rev && published.allowPersonal && published.brand.enabled;

/// autoOrg：个人文档选「自动」时的候选组织（published 是它的品牌）。只在恰好一个组织可用时传，
/// 有多个时无法判断用哪个 Logo，不传。
export function selectBrand(settings: BrandSettings, org: string, published?: PublishedBrand, override?: string, skill = false, autoOrg?: string) {
  const preferred = override ?? settings.defaultBrand ?? "auto";
  // Only the owning organization can supply a brand for its documents.
  const choice = org && preferred !== org && preferred !== "none" ? "auto" : preferred;
  const personal = brandOf(settings);
  const company = published?.rev ? published.brand : null;
  const own = org && published?.required && company;
  const use = (id: string, brand: BrandConfig | null) => ({id, brand: brand && {...brand, enabled:true}});
  if (own) return use(org, own);
  if (choice === "none") return use("none", null);
  if (choice === "personal" && personal) return use("personal", personal);
  if (choice.startsWith("o-") && company && (org ? choice === org : published?.allowPersonal)) return use(choice, company);
  // A missing or revoked explicit selection must not silently stamp a different logo.
  if (choice !== "auto") return use("none", null);
  if (org) return company?.enabled ? use(org, company) : use("none", null);
  // 个人文档：开启了个人品牌就用它（品牌技能填了个人品牌就用），否则用所在组织发布的品牌
  if (personal && (personal.enabled || skill)) return use("personal", personal);
  return autoOrg && company && autoUsable(published) ? use(autoOrg, company) : use("none", null);
}
