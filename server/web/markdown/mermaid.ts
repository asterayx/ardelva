// Mermaid 图表渲染（聊天 Markdown 与笔记编辑预览共用），按需懒加载 mermaid 库。

const mermaidCache = new Map<string, string>();
let mermaidSeq = 0;
let mermaidLoad: Promise<typeof import("mermaid").default> | null = null;

export async function renderMermaid(code: string): Promise<string> {
  const dark = document.documentElement.dataset.theme === "dark" || (!document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches);
  const key = `${dark ? "d" : "l"}:${code}`;
  const hit = mermaidCache.get(key);
  if (hit) return hit;
  mermaidLoad ??= import("mermaid").then((m) => m.default);
  const mermaid = await mermaidLoad;
  mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: dark ? "dark" : "default", fontFamily: "inherit" });
  const { svg } = await mermaid.render(`mmd-${++mermaidSeq}`, code);
  mermaidCache.set(key, svg);
  return svg;
}
