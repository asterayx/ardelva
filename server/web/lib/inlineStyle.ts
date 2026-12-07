// 笔记里的 <span style="…">：只放行排版和颜色相关的属性，编辑器实时预览和导出 PDF 共用
const ALLOWED = new Set([
  "color", "background", "background-color", "border", "border-color", "border-width", "border-style", "border-radius",
  "display", "width", "height", "vertical-align", "font-weight", "font-style", "font-size", "font-family",
  "text-decoration", "text-decoration-color", "padding", "padding-left", "padding-right", "margin-left", "margin-right",
  "letter-spacing", "opacity",
]);

/// 净化后的 style；一条可用的都没有时返回 null
export function safeStyle(css: string): string | null {
  const out: string[] = [];
  for (const decl of css.split(";")) {
    const i = decl.indexOf(":");
    if (i < 0) continue;
    const prop = decl.slice(0, i).trim().toLowerCase();
    const value = decl.slice(i + 1).trim();
    if (!ALLOWED.has(prop) || !value || value.length > 200) continue;
    // 不允许引用外部资源或脚本
    if (/url\s*\(|expression\s*\(|javascript:|[<>\\]|@import/i.test(value)) continue;
    if (prop === "display" && !/^(inline|inline-block)$/i.test(value)) continue;
    out.push(`${prop}:${value}`);
  }
  return out.length ? out.join(";") : null;
}

/// 一行里的 <span style="…">文字</span>（不嵌套）
export const SPAN_RE = /<span\s+style\s*=\s*(["'])([^"'<>]*)\1\s*>([^<]*)<\/span>/gi;
