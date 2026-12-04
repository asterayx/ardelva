// Shiki 代码高亮：第一次用到时才加载，语言按需加载；浅色 / 深色两套颜色写成 CSS 变量，随主题切换
import type { HighlighterGeneric } from "shiki";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let highlighter: Promise<HighlighterGeneric<any, any>> | undefined;
const loaded = new Set<string>();

const aliases: Record<string, string> = {
  sh: "bash", zsh: "bash", shell: "bash", console: "bash", py: "python", js: "javascript", ts: "typescript",
  yml: "yaml", rs: "rust", "c++": "cpp", cs: "csharp", md: "markdown", kt: "kotlin", rb: "ruby", objc: "objective-c",
};

const cache = new Map<string, string>();
const keyOf = (code: string, lang?: string) => `${lang ?? ""}\u0000${code}`;
export const cachedHighlight = (code: string, lang?: string) => cache.get(keyOf(code, lang)) ?? null;

export async function highlight(code: string, lang?: string): Promise<string> {
  const html = await render(code, lang);
  if (cache.size > 300) cache.delete(cache.keys().next().value!);
  cache.set(keyOf(code, lang), html);
  return html;
}

async function render(code: string, lang?: string): Promise<string> {
  const shiki = await import("shiki");
  highlighter ??= shiki.createHighlighter({ themes: ["github-light-default", "github-dark-default"], langs: [] });
  const h = await highlighter;
  let l = (lang ?? "text").toLowerCase();
  l = aliases[l] ?? l;
  if (!(l in shiki.bundledLanguages)) l = "text";
  if (l !== "text" && !loaded.has(l)) {
    await h.loadLanguage(l as never);
    loaded.add(l);
  }
  return h.codeToHtml(code, {
    lang: l,
    themes: { light: "github-light-default", dark: "github-dark-default" },
    defaultColor: false,
  });
}
