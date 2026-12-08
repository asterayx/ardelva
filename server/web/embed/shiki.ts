// App 内置网页用的精简版 Shiki：只带常用语言（完整版 200 多种语言、十几 MB，App 里不值得带）。
// 接口和 web/markdown/highlight.ts 用到的那部分一样：createHighlighter、bundledLanguages、loadLanguage(名字)、codeToHtml
import { createHighlighterCore, type HighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";

export const bundledLanguages: Record<string, () => Promise<unknown>> = {
  javascript: () => import("@shikijs/langs/javascript"), typescript: () => import("@shikijs/langs/typescript"),
  jsx: () => import("@shikijs/langs/jsx"), tsx: () => import("@shikijs/langs/tsx"), json: () => import("@shikijs/langs/json"),
  python: () => import("@shikijs/langs/python"), bash: () => import("@shikijs/langs/bash"), swift: () => import("@shikijs/langs/swift"),
  html: () => import("@shikijs/langs/html"), css: () => import("@shikijs/langs/css"), sql: () => import("@shikijs/langs/sql"),
  yaml: () => import("@shikijs/langs/yaml"), toml: () => import("@shikijs/langs/toml"), xml: () => import("@shikijs/langs/xml"),
  markdown: () => import("@shikijs/langs/markdown"), go: () => import("@shikijs/langs/go"), rust: () => import("@shikijs/langs/rust"),
  java: () => import("@shikijs/langs/java"), kotlin: () => import("@shikijs/langs/kotlin"), c: () => import("@shikijs/langs/c"),
  cpp: () => import("@shikijs/langs/cpp"), csharp: () => import("@shikijs/langs/csharp"), ruby: () => import("@shikijs/langs/ruby"),
  php: () => import("@shikijs/langs/php"), diff: () => import("@shikijs/langs/diff"), dockerfile: () => import("@shikijs/langs/dockerfile"),
  "objective-c": () => import("@shikijs/langs/objective-c"), r: () => import("@shikijs/langs/r"), lua: () => import("@shikijs/langs/lua"),
  scss: () => import("@shikijs/langs/scss"), latex: () => import("@shikijs/langs/latex"), ini: () => import("@shikijs/langs/ini"),
  powershell: () => import("@shikijs/langs/powershell"), graphql: () => import("@shikijs/langs/graphql"), vue: () => import("@shikijs/langs/vue"),
  dart: () => import("@shikijs/langs/dart"), scala: () => import("@shikijs/langs/scala"), matlab: () => import("@shikijs/langs/matlab"),
  mermaid: () => import("@shikijs/langs/mermaid"), makefile: () => import("@shikijs/langs/makefile"),
};

export async function createHighlighter(_: { themes: string[]; langs: string[] }) {
  const core: HighlighterCore = await createHighlighterCore({
    themes: [import("@shikijs/themes/github-light-default"), import("@shikijs/themes/github-dark-default")],
    langs: [],
    engine: createJavaScriptRegexEngine({ forgiving: true }),
  });
  return {
    loadLanguage: async (name: string) => {
      const m = await bundledLanguages[name]?.() as { default: Parameters<HighlighterCore["loadLanguage"]>[0] } | undefined;
      if (m) await core.loadLanguage(m.default);
    },
    codeToHtml: (code: string, opts: Parameters<HighlighterCore["codeToHtml"]>[1]) => core.codeToHtml(code, opts),
  };
}
