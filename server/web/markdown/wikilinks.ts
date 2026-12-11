// 回复里的 [[笔记]] / [[笔记|显示的字]] / [[笔记#标题]] / ![[附件]]：变成能点的链接（href 是 #note=目标），
// 点了打开那篇笔记（网页在 Markdown.tsx 里处理，App 内置的阅读页交给 App）。代码里的不动（只处理文本节点）。
export const NOTE_HREF = "#note=";

const WIKI = /(!?)\[\[([^[\]\n]+?)\]\]/g;

/// 显示的字：有别名用别名，否则用目标的最后一段（#标题、#^段落显示成「 › 」）
export function wikiLabel(inner: string): string {
  const [raw, alias] = inner.split("|", 2);
  if (alias?.trim()) return alias.trim();
  const [path, ...subs] = raw.trim().split("#");
  const name = path.trim().split("/").pop()!.replace(/\.md$/i, "");
  const sub = subs.join("#").replace(/^\^/, "").trim();
  return name && sub ? `${name} › ${sub}` : name || sub;
}

/// 链接目标（去掉别名）
export const wikiTarget = (inner: string) => inner.split("|", 2)[0].trim();

type Node = { type: string; value?: string; url?: string; children?: Node[] };

/// 把一段文字按 [[…]] 切开
export function splitWikiLinks(text: string): Node[] | null {
  const out: Node[] = [];
  let last = 0;
  for (const m of text.matchAll(WIKI)) {
    const target = wikiTarget(m[2]);
    if (!target) continue;
    const at = m.index!;
    if (at > last) out.push({ type: "text", value: text.slice(last, at) });
    out.push({ type: "link", url: NOTE_HREF + encodeURIComponent(target), children: [{ type: "text", value: wikiLabel(m[2]) }] });
    last = at + m[0].length;
  }
  if (!out.length) return null;
  if (last < text.length) out.push({ type: "text", value: text.slice(last) });
  return out;
}

function walk(node: Node) {
  if (!node.children || node.type === "link" || node.type === "linkReference") return;
  const next: Node[] = [];
  for (const c of node.children) {
    if (c.type === "text" && c.value?.includes("[[")) {
      const parts = splitWikiLinks(c.value);
      if (parts) { next.push(...parts); continue; }
    }
    walk(c);
    next.push(c);
  }
  node.children = next;
}

/// remark 插件
export function remarkWikiLinks() {
  return (tree: Node) => walk(tree);
}
