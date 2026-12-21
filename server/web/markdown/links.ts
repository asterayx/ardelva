// 回复里普通 Markdown 链接 [字](地址) 的去向（Markdown.tsx 用）。
// 助理有时把表格名写成链接，地址却是空的、「#」，或者是渲染时被去掉的自定义协议（table:…）：
// 这种链接点了只会把当前页面再打开一遍，所以不当链接显示。指向站内表格的（/tables/<id>）在应用里打开，不开新标签页。

export type LinkKind =
  /// 没有地址（空、#）：显示成普通文字
  | { kind: "none" }
  /// 站内表格：href 是 /tables/<id>（带原来的 ?view=…）
  | { kind: "table"; href: string }
  /// 其余：照常在新标签页打开
  | { kind: "external" };

export function linkKind(href: string | undefined, origin?: string): LinkKind {
  const raw = (href ?? "").trim();
  if (!raw || raw === "#") return { kind: "none" };
  let path = raw;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    if (!origin || !raw.startsWith(origin + "/")) return { kind: "external" };
    path = raw.slice(origin.length);
  }
  const m = /^\/?tables\/([A-Za-z0-9_-]+)(\?[^#]*)?$/.exec(path);
  return m ? { kind: "table", href: `/tables/${m[1]}${m[2] ?? ""}` } : { kind: "external" };
}
