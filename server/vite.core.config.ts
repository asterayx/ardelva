import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

// App 和服务器共用的规则（core/）：构建成一个不依赖任何运行环境的文件，App 用 JavaScriptCore 运行
//（npm run core:build，产物 Ardelva/Resources/ArdelvaCore.js 提交到仓库，和内置网页一样）
const dir = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  publicDir: false,
  build: {
    // App 最低支持 iOS 17 / macOS 14.4
    target: "safari17",
    outDir: dir("../Ardelva/Resources"),
    emptyOutDir: false,
    copyPublicDir: false,
    minify: true,
    reportCompressedSize: false,
    lib: { entry: dir("./core/index.ts"), formats: ["iife"], name: "ArdelvaCoreBundle", fileName: () => "ArdelvaCore.js" },
  },
});
