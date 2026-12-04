import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";

// 一个 Worker 同时提供 /api（Agent 服务端）和网页（静态资源）。
// vite dev 时 Worker 在 workerd 里运行，Durable Object、R2 与线上一致；网页热更新。
export default defineConfig({
  plugins: [react(), cloudflare()],
  build: { chunkSizeWarningLimit: 1500 },
});
