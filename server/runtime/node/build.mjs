import kernel from "./vector-kernel.mjs";
import { build } from "esbuild";
import { resolve } from "node:path";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

// Never include stale code or assets from an earlier release.
rmSync("dist/vps", { recursive: true, force: true });

// Keep the two platform ports explicit. No require hooks or global Web API patches.
const { metafile } = await build({
  entryPoints: ["runtime/node/server.mjs","runtime/node/vector-search.mjs"], bundle: true, platform: "node",
  target: "node24", format: "esm", splitting: true, outdir: "dist/vps",
  outExtension: { ".js": ".mjs" }, metafile: true, minify: true,
  banner: { js: 'import {createRequire as makeRequire} from "node:module";const require=makeRequire(import.meta.url);' },
  plugins: [{
    name: "node-platform",
    setup(builder) {
      builder.onResolve({filter: /\/platform\/(objects|network)$/}, ({path,resolveDir}) => {
        for (const name of ["objects","network"]) {
          if (resolve(resolveDir,path) === resolve("src/platform",name))
            return {path:resolve("runtime/node",name+".mjs")};
        }
      });
      builder.onLoad({filter:/opus\.wasm$/}, ({path}) => ({
        contents:'export default new WebAssembly.Module(Buffer.from("'+readFileSync(path,"base64")+'","base64"))'
      }));
    }
  }]
});
for (const file of Object.keys(metafile.inputs)) {
  if (/node_modules\/(?:workerd|wrangler|miniflare|@cloudflare)\//.test(file))
    throw Error("Unexpected Worker dependency: " + file);
}

writeFileSync("dist/vps/vector-kernel.mjs",
  'export default Buffer.from("'+Buffer.from(kernel).toString("base64")+'","base64");\n');
for (const file of ["restore-volume.sh","verify-volume.mjs","dashboard.html","knowledge-usage.mjs","vector-worker.mjs"])
  copyFileSync("runtime/node/"+file, "dist/vps/"+file);

// Ship only the private query worker and offline operator scripts. The web
// build is served from client/ and must never expose these files or data.
mkdirSync("dist/vps/analytics", { recursive: true });
for (const file of ["worker.py","query.py","stage.py","synthetic.py","retail.py","retail.json"])
  copyFileSync("selfhost/analytics/"+file, "dist/vps/analytics/"+file);

// Keep the operator and approved inventories out of the public client bundle.
// manager.mjs resolves its sibling files relative to its own URL.
mkdirSync("dist/vps/knowledge", { recursive: true });
for (const file of ["manager.mjs", "managed.py", "install.py", "approved.json", "requirements.txt",
  "external.py", "direct.py", "acquire.py", "sec.py", "build.py", "documents.py",
  "nasa.py", "nasa-figures.json", "azure.py"])
  copyFileSync("selfhost/knowledge/" + file, "dist/vps/knowledge/" + file);
copyFileSync("src/org/knowledgeCatalog.json", "dist/vps/knowledge/knowledgeCatalog.json");
copyFileSync("runtime/node/official.mjs", "dist/vps/knowledge/official.mjs");
copyFileSync("runtime/node/official.py", "dist/vps/knowledge/official.py");
copyFileSync("runtime/node/knowledge-setup.mjs", "dist/vps/knowledge/setup.mjs");
