import {build} from "esbuild";
import {fileURLToPath} from "node:url";
import {mkdirSync,writeFileSync,readFileSync} from "node:fs";
import {resolve} from "node:path";

const binaries=[
  ["shardSimd.wasm","rag"],["personalSimd.wasm","memory"],
].map(([path,dir])=>({path,type:"CompiledWasm",contents:readFileSync(new URL("../../src/"+dir+"/"+path,import.meta.url))}));

export async function bundle(accelerated=false) {
  const built=await build({
    entryPoints:[fileURLToPath(new URL(accelerated?"static-worker.mjs":"worker.mjs",import.meta.url))],
    bundle:true,write:false,platform:"neutral",format:"esm",mainFields:["module","main"],
    external:["cloudflare:*","node:*",...binaries.map(m=>"./"+m.path)],
  });
  return built.outputFiles[0].text;
}

export async function modules() {
  return [{type:"ESModule",path:"index.mjs",contents:await bundle(true)},...binaries];
}

export async function stageBundle(run,full=false){
  const dir=resolve("dist/demo-scale");
  mkdirSync(dir,{recursive:true});
  for(const {path,contents} of await modules())writeFileSync(resolve(dir,path),contents);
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
