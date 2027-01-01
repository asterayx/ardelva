// GFM 自动链接会把紧跟在裸网址后面的中文/全角标点（如 ，。；：））」等）一起吞进 URL。
// 在 remark-gfm 之后把这类裸自动链接按首个中文/全角标点拆开，保留真实网址并把后续文字还原为普通文本节点。

type Position = { start?: { offset?: number }; end?: { offset?: number } };
type Node = {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  children?: Node[];
  position?: Position;
};

const CJK_PUNCT_RE = /[\u3000-\u303F\uFF00-\uFFEF\u2018-\u201F\u2026\u2014]/;
const BARE_SCHEME_RE = /^(?:https?:\/\/|mailto:)$/i;

function tryDecode(s: string): string {
  try {
    return decodeURI(s);
  } catch {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  }
}

function matchesAutolinkPrefix(trimmedUrl: string, prefix: string): boolean {
  if (trimmedUrl === prefix || trimmedUrl === `http://${prefix}` || trimmedUrl === `mailto:${prefix}`) return true;
  const decUrl = tryDecode(trimmedUrl);
  const decPrefix = tryDecode(prefix);
  return decUrl === decPrefix || decUrl === `http://${decPrefix}` || decUrl === `mailto:${decPrefix}`;
}

function splitAutolink(node: Node): [Node, Node] | null {
  if (node.type !== "link" || node.title != null || typeof node.url !== "string") return null;
  if (!node.children || node.children.length !== 1) return null;
  const child = node.children[0];
  if (child.type !== "text" || typeof child.value !== "string") return null;
  // 显式写的 [text](url) 或 <url> 链接，子节点起点偏移与 link 节点不同；裸自动链接两者起点相同
  if (
    typeof node.position?.start?.offset === "number" &&
    typeof child.position?.start?.offset === "number" &&
    node.position.start.offset !== child.position.start.offset
  ) {
    return null;
  }

  const rawText = child.value;
  const m = CJK_PUNCT_RE.exec(rawText);
  if (!m || m.index <= 0) return null;

  const prefix = rawText.slice(0, m.index);
  const tail = rawText.slice(m.index);
  if (!prefix || BARE_SCHEME_RE.test(prefix)) return null;

  let trimmedUrl: string | null = null;
  if (node.url.endsWith(tail)) {
    trimmedUrl = node.url.slice(0, node.url.length - tail.length);
  } else {
    const encodedTail = encodeURI(tail);
    if (node.url.toLowerCase().endsWith(encodedTail.toLowerCase())) {
      trimmedUrl = node.url.slice(0, node.url.length - encodedTail.length);
    }
  }
  if (!trimmedUrl || BARE_SCHEME_RE.test(trimmedUrl)) return null;
  if (!matchesAutolinkPrefix(trimmedUrl, prefix)) return null;

  node.url = trimmedUrl;
  child.value = prefix;
  return [node, { type: "text", value: tail }];
}

function walk(node: Node) {
  if (!node.children) return;
  const next: Node[] = [];
  for (const c of node.children) {
    if (c.type === "link") {
      const split = splitAutolink(c);
      if (split) {
        next.push(split[0], split[1]);
        continue;
      }
    }
    walk(c);
    next.push(c);
  }
  node.children = next;
}

/// remark 插件：拆分紧跟在 GFM 裸自动链接后的中文/全角标点
export function remarkCjkAutolink() {
  return (tree: Node) => walk(tree);
}
