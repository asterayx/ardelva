// An explicitly tagged Demo release may attach a service-only benchmark
// Worker. No route, real object namespace, R2 bucket or application credential
// is given to the synthetic service.
import assert from "node:assert/strict";
import { createHash,randomBytes,randomUUID } from "node:crypto";
import { readFileSync,writeFileSync } from "node:fs";
import { basename,dirname,resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { stageBundle } from "../test/mrag-scale/bundle.mjs";

const path="dist/demo/wrangler.json",cfg=JSON.parse(readFileSync(path));
const dry=process.argv[2]==="--dry-run";
const {GITHUB_SHA:revision,GITHUB_REF,GITHUB_ACTIONS}=process.env;
assert.match(revision,/^[0-9a-f]{40}$/);
assert.equal(cfg.name,"ardelva-demo");
assert.equal(cfg.vars.DEMO_REVISION,revision);
assert.equal(cfg.vars.DEMO_SSO,"on");
assert.deepEqual(cfg.routes,[{pattern:"demo.ardelva.com",custom_domain:true}]);
assert.equal(basename(cfg.main),"index.js");
if(!dry) {
  assert.equal(GITHUB_ACTIONS,"true");
  assert.equal(GITHUB_REF,"refs/heads/demo");
  assert.equal(process.env.MRAG_VERIFIED_SERVICE,"ardelva-demo-mrag");
}
function run(cmd,args,opts) {
  const child=spawnSync(cmd,args,opts);
  if(child.status!==0)process.exit(child.status||1);
}
function deploy(config,name) {
  run("node_modules/.bin/wrangler",["deploy","--config",config,"--name",name,
    "--message","demo "+revision,...(dry?["--dry-run"]:[])],{stdio:"inherit"});
}
// A merge SHA can be redeployed. Bind this particular pair of Workers.
const release=randomUUID();
const bench=await stageBundle(release);
cfg.vars.SCALE_RELEASE=release;
deploy(bench,"ardelva-demo-mrag");
const token=randomBytes(32).toString("base64url");
cfg.vars.SCALE_VERIFIER=[revision,Date.now(),createHash("sha256").update(token).digest("hex")].join(".");
cfg.services=[{binding:"SYNTHETIC",service:"ardelva-demo-mrag"}];
const wrapper=resolve(dirname(cfg.main),"demo-scale.js");
writeFileSync(wrapper,readFileSync("demo/scale-router.mjs","utf8").replace("export async function scaleRoute","async function scaleRoute")+
  '\nimport app from "./index.js";\nexport * from "./index.js";\n'+
  'export default {...app,async fetch(req,env,ctx){return (await scaleRoute(req,env))??app.fetch(req,env,ctx);}};\n');
cfg.main=wrapper;
const out=resolve("dist/demo/scale.json");
writeFileSync(out,JSON.stringify(cfg));
deploy(out,"ardelva-demo");
if(!dry){
  const env={PATH:process.env.PATH,GITHUB_SHA:revision,SCALE_RELEASE:release};
  run(process.execPath,["demo/smoke.mjs"],{env,stdio:"inherit",timeout:105000});
  run(process.execPath,["test/mrag-scale/remote.mjs"],{env,stdio:["pipe","inherit","inherit"],input:token,timeout:720000});
}
