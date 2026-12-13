import { sha256 } from "./oidc";

// 固定令牌只用完整摘要做索引，不按明文前缀或令牌位置逐个比较。
// 并发请求共用首次构建，配置变化时直接替换整个索引，不缓存请求提供的令牌。
export class LegacyTokens {
  static async verified(raw: string | undefined, token: string): Promise<string | null> {
    if (!raw || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return null; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const id = (parsed as Record<string, unknown>)[await sha256(token)];
    return typeof id === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(id) ? id : null;
  }

  private current?: { raw: string; index: Promise<Map<string, string>> };

  constructor(private digest: (value: string) => Promise<string> = sha256) {}

  private async build(raw: string): Promise<Map<string, string>> {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return new Map(); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map();
    const index = new Map<string, string>();
    await Promise.all(Object.entries(parsed).map(async ([token, id]) => {
      if (token && typeof id === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(id)) index.set(await this.digest(token), id);
    }));
    return index;
  }

  async resolve(raw: string | undefined, token: string): Promise<string | null> {
    if (!raw || !token) return null;
    if (this.current?.raw !== raw) {
      const index = this.build(raw);
      this.current = { raw, index };
      index.catch(() => { if (this.current?.index === index) this.current = undefined; });
    }
    const [index, key] = await Promise.all([this.current.index, this.digest(token)]);
    return index.get(key) ?? null;
  }
}
