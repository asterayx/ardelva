// 实体识别：按名字、别名、邮箱认出知识库里的「人」页面，按名字、邮箱域名认出「组织」页面。
// 会议笔记的参会人、邮件详情笔记的发件人用它写成 [[链接]]，人页、组织页的「往来记录」（links: this）就能列出这些会议和邮件。
// 只在认得出唯一一篇时才给结果：同名的人有好几个、域名对上好几个组织时算认不出，不乱连。
import type { PageEntry } from "./pages";
import { propAlias } from "./pages";
import type { PropValue } from "./properties";
import { canonicalType } from "./pagetypes";
import { baseName, linkKey } from "./paths";

/// 个人邮箱的域名：不能用来认组织
const FREE_MAIL = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "yahoo.co.jp", "icloud.com", "me.com", "mac.com",
  "aol.com", "proton.me", "protonmail.com", "gmx.com", "gmx.de", "mail.com", "yandex.com", "zoho.com",
  "qq.com", "foxmail.com", "163.com", "126.com", "yeah.net", "sina.com", "sina.cn", "sohu.com", "139.com", "189.cn", "aliyun.com", "tom.com", "21cn.com",
]);

export interface EntityRef { id: string; path: string; title: string; type: "人" | "组织" }

const norm = (s: string) => s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
const texts = (v: PropValue | undefined): string[] =>
  v == null ? [] : Array.isArray(v) ? v.flatMap((x) => texts(x as PropValue)) : typeof v === "string" ? [v] : typeof v === "number" ? [String(v)] : [];
/// 属性值里的 [[名字]] / [[名字|别名]] 去掉方括号
const unlink = (s: string) => s.trim().replace(/^\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]$/, "$1").trim();
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

/// 「张三 <zs@hx.com>」「zs@hx.com」→ 名字和邮箱
export function parseAddress(s: string): { name: string | null; email: string | null } {
  const email = (s.match(EMAIL)?.[0] ?? "").toLowerCase() || null;
  const name = s.replace(/<[^>]*>/g, "").replace(EMAIL, "").replace(/[()"']/g, "").trim();
  return { name: name || null, email };
}

/// 网址或邮箱 → 域名（去掉 www.）
export function domainOf(s: string): string | null {
  const t = s.trim().toLowerCase();
  const at = t.lastIndexOf("@");
  const host = at >= 0 ? t.slice(at + 1) : t.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").split(/[/?#:]/)[0];
  const d = host.replace(/^www\./, "").replace(/\.$/, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) ? d : null;
}

interface Entry extends EntityRef { names: string[]; emails: string[]; domains: string[]; orgNames: string[] }

export class EntityIndex {
  private people: Entry[] = [];
  private orgs: Entry[] = [];
  /// 文件名（linkKey）重复的页面：链接要写路径
  private dupNames = new Set<string>();

  constructor(pages: PageEntry[]) {
    const seen = new Set<string>();
    for (const p of pages) {
      const k = linkKey(p.path);
      if (seen.has(k)) this.dupNames.add(k);
      seen.add(k);
      const type = canonicalType(p.type);
      if (type !== "人" && type !== "组织") continue;
      const names = [p.title, baseName(p.path), ...texts(p.props.aliases), ...texts(p.props.alias)].map(norm).filter((n) => n.length >= 2);
      const emails = texts(propAlias(p.props, "邮箱")).flatMap((s) => s.match(EMAIL) ?? []).map((e) => e.toLowerCase());
      const e: Entry = { id: p.id, path: p.path, title: p.title, type, names: [...new Set(names)], emails, domains: [], orgNames: [] };
      if (type === "人") {
        e.orgNames = texts(propAlias(p.props, "组织")).flatMap((s) => s.split(/[,，、]/)).map(unlink).map(norm).filter(Boolean);
        this.people.push(e);
      } else {
        const sources = [...texts(propAlias(p.props, "网站")), ...texts(p.props["域名"]), ...texts(p.props.domain), ...texts(p.props.domains), ...emails];
        e.domains = [...new Set(sources.flatMap((s) => s.split(/[,，、\s]+/)).map(domainOf).filter((d): d is string => !!d && !FREE_MAIL.has(d)))];
        this.orgs.push(e);
      }
    }
  }

  private static one(xs: Entry[]): EntityRef | null {
    const ids = new Set(xs.map((x) => x.id));
    if (ids.size !== 1) return null;
    const { id, path, title, type } = xs[0];
    return { id, path, title, type };
  }

  /// 认人：邮箱优先（邮箱认不出时不再按名字猜，免得同名的人连错），没有邮箱时按名字、别名
  person(o: { name?: string | null; email?: string | null }): EntityRef | null {
    const email = o.email?.trim().toLowerCase();
    if (email) {
      const hit = EntityIndex.one(this.people.filter((p) => p.emails.includes(email)));
      if (hit) return hit;
      // 人页没写邮箱：名字唯一对上、并且这个人页里没写别的邮箱时也算
      const n = o.name ? norm(o.name) : "";
      return n ? EntityIndex.one(this.people.filter((p) => p.names.includes(n) && !p.emails.length)) : null;
    }
    const n = o.name ? norm(o.name) : "";
    return n ? EntityIndex.one(this.people.filter((p) => p.names.includes(n))) : null;
  }

  /// 认组织：名字、别名；或邮箱域名（子域名也算，取最长的那个）
  org(o: { name?: string | null; email?: string | null }): EntityRef | null {
    const n = o.name ? norm(unlink(o.name)) : "";
    if (n) {
      const hit = EntityIndex.one(this.orgs.filter((x) => x.names.includes(n)));
      if (hit) return hit;
    }
    const d = o.email ? domainOf(o.email) : null;
    if (!d || FREE_MAIL.has(d)) return null;
    let best: Entry[] = [];
    let len = 0;
    for (const x of this.orgs) {
      const m = x.domains.filter((dd) => d === dd || d.endsWith("." + dd)).reduce((a, b) => Math.max(a, b.length), 0);
      if (!m) continue;
      if (m > len) { best = [x]; len = m; } else if (m === len) best.push(x);
    }
    return EntityIndex.one(best);
  }

  /// 人页「组织」属性写的组织（认得出的）
  orgOf(person: EntityRef): EntityRef[] {
    const p = this.people.find((x) => x.id === person.id);
    if (!p) return [];
    const out = new Map<string, EntityRef>();
    for (const name of p.orgNames) {
      const o = this.org({ name });
      if (o) out.set(o.id, o);
    }
    return [...out.values()];
  }

  /// 一个参会人、发件人（名字和 / 或邮箱）→ 认出的人和组织
  resolve(o: { name?: string | null; email?: string | null }): { person: EntityRef | null; orgs: EntityRef[] } {
    const person = this.person(o);
    const orgs = person ? this.orgOf(person) : [];
    if (!orgs.length) {
      const byMail = this.org({ email: o.email });
      if (byMail) orgs.push(byMail);
    }
    return { person, orgs };
  }

  /// 指向这篇的 [[链接]]：文件名唯一时写文件名，否则写路径
  link(e: EntityRef): string {
    const name = baseName(e.path).replace(/\.md$/i, "");
    return `[[${this.dupNames.has(linkKey(e.path)) ? e.path.replace(/\.md$/i, "") : name}]]`;
  }

  get size(): number { return this.people.length + this.orgs.length; }
}

/// 一组参会人 → 写进会议笔记的 attendees（认出的写成 [[链接]]，其余原样）和涉及的组织链接
export function linkAttendees(index: EntityIndex, people: { name?: string | null; email?: string | null }[]): { attendees: string[]; orgs: string[] } {
  const attendees: string[] = [];
  const orgs = new Map<string, string>();
  for (const p of people) {
    const r = index.resolve(p);
    const text = r.person ? index.link(r.person) : (p.name?.trim() || p.email?.trim() || "");
    if (text && !attendees.includes(text)) attendees.push(text);
    for (const o of r.orgs) orgs.set(o.id, index.link(o));
  }
  return { attendees, orgs: [...orgs.values()] };
}
