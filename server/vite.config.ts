import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";
import { execSync } from "node:child_process";

/// 当前页面的版本固定在 HTML 里，服务器版本可单独重新请求。两者都不影响脚本的缓存。
function versionFile() {
  const hash = buildHash();
  return {
    name: "ardelva-version",
    applyToEnvironment: (env: { name: string }) => env.name === "client",
    transformIndexHtml() {
      return [{ tag: "meta", attrs: { name: "ardelva-commit", content: hash } }];
    },
    generateBundle(this: { emitFile(f: { type: "asset"; fileName: string; source: string }): void }) {
      this.emitFile({ type: "asset", fileName: "version.json", source: JSON.stringify({ hash, builtAt: new Date().toISOString() }) });
    },
  };
}

/// 这次构建对应的提交（侧栏左下角显示，方便确认线上是哪个版本）：CI 里用 GITHUB_SHA，本机取 git，都没有时为空
function buildHash(): string {
  const env = process.env.BUILD_HASH || process.env.GITHUB_SHA;
  if (env) return env;
  try { return execSync("git rev-parse HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); } catch { return ""; }
}

// 一个 Worker 同时提供 /api（Agent 服务端）和网页（静态资源）。
// vite dev 时 Worker 在 workerd 里运行，Durable Object、R2 与线上一致；网页热更新。
//
// 网页的第三方库单独打包（文件名只随库的版本变）：静态资源缓存一年，部署只改了我们自己的代码时，
// 浏览器只需重新下载变了的那几个小文件，编辑器、React、KaTeX 等继续用缓存。
const vendor = (name: string, test: RegExp, priority: number) => ({ name, test, priority });
const nm = (pkgs: string) => new RegExp(`[\\\\/]node_modules[\\\\/](?:${pkgs})[\\\\/]`);

export default defineConfig({
  plugins: [react(), cloudflare(process.env.ARDELVA_TEST_NO_INSPECTOR==="1"?{inspectorPort:false}:{}), versionFile()],
  build: { chunkSizeWarningLimit: 1500, cssTarget: ["chrome100", "safari15"] },
  environments: {
    client: {
      build: {
        rolldownOptions: {
          output: {
            codeSplitting: {
              groups: [
                vendor("vendor-react", nm("react|react-dom|scheduler"), 40),
                // 公式库（katex、rehype-katex）按需加载（Markdown.tsx 里动态 import），不给它固定的组：
                // 固定成 vendor-katex 时打包器会把公用的运行时代码放进去，首屏的 vendor-markdown 又得把它整个带上
                // @lezer/(common|highlight|markdown) 被首屏的 paths.ts 使用，放在 vendor-markdown 且优先级高于 vendor-codemirror，
                // 避免 Rolldown 递归收集依赖时把它们拉进 vendor-codemirror 导致首屏预加载编辑器
                vendor("vendor-markdown", nm("@lezer/(?:common|highlight|markdown)|react-markdown|remark-[^/\\\\]+|rehype-(?!katex)[^/\\\\]+|micromark[^/\\\\]*|mdast-[^/\\\\]+|hast-[^/\\\\]+|unist-[^/\\\\]+|unified|vfile[^/\\\\]*|property-information|space-separated-tokens|comma-separated-tokens|decode-named-character-reference|character-entities[^/\\\\]*|devlop|bail|trough|is-plain-obj|zwitch|longest-streak|markdown-table|ccount|escape-string-regexp|trim-lines|html-url-attributes|estree-util-[^/\\\\]+|style-to-[^/\\\\]+|inline-style-parser|web-namespaces|hastscript|parse-entities|stringify-entities"), 35),
                // 只放编辑器本体；各语言的高亮（@codemirror/language-data 里按需加载的）保持各自单独的文件
                vendor("vendor-codemirror", nm("@codemirror/(?:view|state|language|commands|autocomplete|search|lint|lang-markdown|lang-html|lang-css|lang-javascript)|@lezer/(?:lr|html|css|javascript)|style-mod|w3c-keyname|crelt|@marijn"), 30),
              ],
            },
          },
        },
      },
    },
  },
});
