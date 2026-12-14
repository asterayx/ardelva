import {build} from "esbuild";
import {fileURLToPath} from "node:url";
import {mkdirSync,writeFileSync} from "node:fs";
import {resolve} from "node:path";

export async function bundle() {
  const built=await build({
    entryPoints:[fileURLToPath(new URL("worker.mjs",import.meta.url))],
    bundle:true,write:false,platform:"neutral",format:"esm",mainFields:["module","main"],
    external:["cloudflare:*","node:*"],
  });
  return built.outputFiles[0].text;
}

export async function stageBundle(run,full=false){
  const dir=resolve("dist/demo-scale");
  mkdirSync(dir,{recursive:true});
  writeFileSync(resolve(dir,"index.mjs"),await bundle());
  const config={
    name:"ardelva-demo-mrag",main:"index.mjs",workers_dev:false,preview_urls:false,
    compatibility_date:"2026-11-01",compatibility_flags:["nodejs_compat"],no_bundle:true,
    observability:{enabled:false},vars:{RUN:run,ALLOW_FULL:full?"on":"off",PURPOSE:"mrag-demo-synthetic-v1"},
    durable_objects:{bindings:[{name:"STORES",class_name:"BenchStore"},{name:"SHARDS",class_name:"RetrievalShard"}]},
    migrations:[{tag:"mrag-v1",new_sqlite_classes:["BenchStore","RetrievalShard"]}],
  };
  const path=resolve(dir,"wrangler.json");
  writeFileSync(path,JSON.stringify(config));
  return path;
}
