import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { PREVIEW_SHELL } from "./src/previewShell";

// iOS App 内置的网页（web/embed）：对话回复的 Markdown 阅读器、笔记编辑器。
// 和网页端同一套代码，构建到 Ardelva/Resources/WebEmbed，App 用 WKWebView 离线加载（npm run embed:build，产物提交到仓库）
const dir = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  root: dir("./web/embed"),
  base: "/",
  // 代码高亮只带常用语言（见 web/embed/shiki.ts）；WebEmbed 原生侧已在 Swift Actor 落盘，不重复打包 Web Worker 副本
  resolve: {
    alias: [
      { find: /^\.\/sqliteBrowser\.js$/, replacement: "sql.js/dist/sql-asm.js" },
      { find: /^\.\/deviceWorkerClient$/, replacement: dir("./web/embed/noWorker.ts") },
      { find: /^shiki$/, replacement: dir("./web/embed/shiki.ts") },
    ],
  },
  plugins: [react(), {
    // 编辑器里的查询块（待办、日历、页面）换成 App 算好结果的版本（web/embed/queries.tsx），不带网页那套接口和状态
    name: "ardelva-embed-queries",
    enforce: "pre",
    resolveId(id, importer) {
      if (importer && /[\\/]web[\\/]ui[\\/]notes[\\/]blocks\.ts$/.test(importer) && /^\.\/(Todos|CalendarQuery|PagesQuery)$/.test(id)) {
        return dir("./web/embed/queries.tsx");
      }
      return null;
    },
  }, {
    name: "ardelva-preview-shell",
    // 回答里 HTML 代码块的「预览」：iframe 加载 /api/preview，App 从这个文件返回（和服务器的外壳页一样）
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "preview.html", source: PREVIEW_SHELL });
      this.emitFile({ type: "asset", fileName: "sqljs-license.txt", source: readFileSync(dir("./public/sqljs-license.txt"),"utf8") });
    },
  }],
  build: {
    outDir: dir("../Ardelva/Resources/WebEmbed"),
    emptyOutDir: true,
    chunkSizeWarningLimit: 3000,
    cssTarget: ["chrome100", "safari15"],
    reportCompressedSize: false,
    rolldownOptions: {
      input: { speech: dir("./web/embed/speech.html"), replica: dir("./web/embed/replica.html"), reader: dir("./web/embed/reader.html"), editor: dir("./web/embed/editor.html"), tables: dir("./web/embed/tables.html"), screen: dir("./web/embed/screen.html") },
      // 文件名不带哈希（App 里不存在缓存问题），重新构建时仓库里只有真的变了的文件有改动
      output: { entryFileNames: "assets/[name].js", chunkFileNames: "assets/[name].js", assetFileNames: "assets/[name][extname]" },
    },
  },
});
