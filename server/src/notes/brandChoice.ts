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
export function selectBrand(settings: BrandSettings, org: string, published?: PublishedBrand, override?: string, skill = false) {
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
  return personal && (personal.enabled || skill) ? use("personal", personal) : use("none", null);
}
