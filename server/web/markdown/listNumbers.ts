// rehype 插件：嵌套在有序列表里的有序列表项标上层级编号（data-n="1.2.1"），样式里用 ::marker 显示出来
// （.md 和打印页 .print-doc 都有这条样式）。用属性而不是 CSS 计数器，是因为打印页分页时列表会被拆开，
// 计数器会从头算；属性跟着元素走。编号规则和编辑器实时预览一样：这组的起始编号（start）+ 第几项，中间隔着的无序列表不算一层。
import type { Element, ElementContent, Root, RootContent } from "hast";

function walk(nodes: (RootContent | ElementContent)[], path: number[]) {
  for (const n of nodes) {
    if (n.type !== "element") continue;
    if (n.tagName === "ol") {
      const start = Number(n.properties?.start ?? 1);
      let i = 0;
      for (const li of n.children) {
        if (li.type !== "element" || li.tagName !== "li") continue;
        const p = [...path, (Number.isFinite(start) ? start : 1) + i++];
        if (p.length > 1) (li as Element).properties = { ...li.properties, dataN: p.join(".") };
        walk(li.children, p);
      }
      continue;
    }
    walk(n.children, path);
  }
}

export function rehypeListNumbers() {
  return (tree: Root) => walk(tree.children, []);
}
