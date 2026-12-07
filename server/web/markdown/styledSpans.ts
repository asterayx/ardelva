// remark 插件：把段落里的 <span style="…">…</span>（开、关标签是两个 html 节点）换成带净化样式的 span，
// 其余原始 HTML 照旧不渲染。导出 PDF 用；编辑器里的同名效果在 ui/notes/livePreview.ts。
import { safeStyle } from "../lib/inlineStyle";

interface MdNode { type: string; value?: string; children?: MdNode[]; data?: Record<string, unknown> }

const OPEN = /^<span\s+style\s*=\s*(["'])([^"'<>]*)\1\s*>$/i;
const CLOSE = /^<\/span\s*>$/i;

function wrap(parent: MdNode) {
  const kids = parent.children;
  if (!kids) return;
  for (let i = 0; i < kids.length; i++) {
    const n = kids[i];
    const m = n.type === "html" && n.value ? OPEN.exec(n.value.trim()) : null;
    if (!m) { wrap(n); continue; }
    const end = kids.findIndex((k, j) => j > i && k.type === "html" && CLOSE.test(k.value?.trim() ?? ""));
    if (end < 0) continue;
    const style = safeStyle(m[2]);
    const inner = kids.slice(i + 1, end);
    inner.forEach(wrap);
    const node: MdNode = style
      ? { type: "styledSpan", children: inner, data: { hName: "span", hProperties: { style } } }
      : { type: "styledSpan", children: inner, data: { hName: "span" } };
    kids.splice(i, end - i + 1, node);
  }
}

export function remarkStyledSpans() {
  return (tree: MdNode) => wrap(tree);
}
