import { execFileSync } from "node:child_process";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const hash = process.env.BUILD_HASH || execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim();
await build({
  configFile: false,
  plugins: [react(), {
    name:"ardelva-version",
    transformIndexHtml: () => [{tag:"meta", attrs:{name:"ardelva-commit",content:hash}}],
    generateBundle() { this.emitFile({type:"asset",fileName:"version.json",source:JSON.stringify({hash,builtAt:new Date().toISOString()})}); }
  }],
  build:{outDir:"dist/vps/client",cssTarget:["chrome100","safari15"]}
});
