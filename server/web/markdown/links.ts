// 回复里普通 Markdown 链接 [字](地址) 的去向（Markdown.tsx 用）。
// 助理有时把表格名写成链接，地址却是空的、「#」，或者是渲染时被去掉的自定义协议（table:…）：
// 这种链接点了只会把当前页面再打开一遍，所以不当链接显示。指向站内表格的（/tables/<id>）在应用里打开，不开新标签页。

export type LinkKind =
  /// 没有地址（空、#）：显示成普通文字
  | { kind: "none" }
  /// 站内表格：href 是 /tables/<id>（带原来的 ?view=…）
  | { kind: "table"; href: string }
  /// 站内笔记链接（相对路径或 /notes/…）
  | { kind: "note"; target: string }
  /// 其余：照常在新标签页打开
  | { kind: "external" };

export function linkKind(href: string | undefined, origin?: string): LinkKind {
  const raw = (href ?? "").trim();
  if (!raw || raw === "#") return { kind: "none" };
  let path = raw;
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw);
  if (hasScheme) {
    if (!origin || !raw.startsWith(origin + "/")) return { kind: "external" };
    path = raw.slice(origin.length);
  }
  const m = /^\/?tables\/([A-Za-z0-9_-]+)(\?[^#]*)?$/.exec(path);
  if (m) return { kind: "table", href: `/tables/${m[1]}${m[2] ?? ""}` };
  // 站内 /notes/<id或路径> 或相对笔记路径（不带协议、不是以 / 或 # 开头的路径）不当作外部链接打开，避免在 /c/<id> 下拼出 /c/<笔记名> 报对话不存在
  const notePath = /^\/notes\/([^?#]+)/.exec(path);
  if (notePath) {
    try { return { kind: "note", target: decodeURIComponent(notePath[1]).replace(/\.md$/i, "") }; }
    catch { return { kind: "note", target: notePath[1].replace(/\.md$/i, "") }; }
  }
  if (!hasScheme && !raw.startsWith("/") && !raw.startsWith("#")) {
    const clean = raw.split(/[?#]/, 1)[0].replace(/^\.\//, "");
    if (!clean) return { kind: "none" };
    try { return { kind: "note", target: decodeURIComponent(clean).replace(/\.md$/i, "") }; }
    catch { return { kind: "note", target: clean.replace(/\.md$/i, "") }; }
  }
  return { kind: "external" };
}
