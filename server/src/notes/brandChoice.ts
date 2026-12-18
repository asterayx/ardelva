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

export type BrandCandidate = {id:string; publication:PublishedBrand};

// null means enumerate current memberships; [] means no organization lookup is needed.
export function personalBrandLookup(settings: BrandSettings, skill = false): {orgs:string[] | null} {
  const choice = settings.defaultBrand ?? "auto";
  if (/^o-[a-z0-9]{20}$/.test(choice)) return {orgs:[choice]};
  return {orgs:choice === "auto" && !selectBrand(settings,"",undefined,undefined,skill).brand ? null : []};
}

// Native PDF export passes publications fetched under the current account. Keep
// precedence and the unique-candidate rule in the shared JavaScript code.
export function selectPersonalBrand(settings: BrandSettings, candidates: BrandCandidate[], skill = false) {
  const choice = settings.defaultBrand ?? "auto";
  if (choice !== "auto") return selectBrand(settings,"",candidates.find(c=>c.id===choice)?.publication,undefined,skill);
  const usable = candidates.filter(c=>autoUsable(c.publication));
  const only = usable.length === 1 ? usable[0] : undefined;
  return selectBrand(settings,"",only?.publication,undefined,skill,only?.id);
}
