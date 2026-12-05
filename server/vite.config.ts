import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";

// 一个 Worker 同时提供 /api（Agent 服务端）和网页（静态资源）。
// vite dev 时 Worker 在 workerd 里运行，Durable Object、R2 与线上一致；网页热更新。
//
// 网页的第三方库单独打包（文件名只随库的版本变）：静态资源缓存一年，部署只改了我们自己的代码时，
// 浏览器只需重新下载变了的那几个小文件，编辑器、React、KaTeX 等继续用缓存。
const vendor = (name: string, test: RegExp, priority: number) => ({ name, test, priority });
const nm = (pkgs: string) => new RegExp(`[\\\\/]node_modules[\\\\/](?:${pkgs})[\\\\/]`);

export default defineConfig({
  plugins: [react(), cloudflare()],
  build: { chunkSizeWarningLimit: 1500 },
  environments: {
    client: {
      build: {
        rolldownOptions: {
          output: {
            codeSplitting: {
              groups: [
                vendor("vendor-react", nm("react|react-dom|scheduler"), 40),
                vendor("vendor-katex", nm("katex"), 30),
                // 只放编辑器本体；各语言的高亮（@codemirror/language-data 里按需加载的）保持各自单独的文件
                vendor("vendor-codemirror", nm("@codemirror/(?:view|state|language|commands|autocomplete|search|lint|lang-markdown|lang-html|lang-css|lang-javascript)|@lezer/(?:common|lr|highlight|markdown|html|css|javascript)|style-mod|w3c-keyname|crelt|@marijn"), 30),
                vendor("vendor-markdown", nm("react-markdown|remark-[^/\\\\]+|rehype-[^/\\\\]+|micromark[^/\\\\]*|mdast-[^/\\\\]+|hast-[^/\\\\]+|unist-[^/\\\\]+|unified|vfile[^/\\\\]*|property-information|space-separated-tokens|comma-separated-tokens|decode-named-character-reference|character-entities[^/\\\\]*|devlop|bail|trough|is-plain-obj|zwitch|longest-streak|markdown-table|ccount|escape-string-regexp|trim-lines|html-url-attributes|estree-util-[^/\\\\]+|style-to-[^/\\\\]+|inline-style-parser|web-namespaces|hastscript|parse-entities|stringify-entities"), 20),
              ],
            },
          },
        },
      },
    },
  },
});
