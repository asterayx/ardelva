// Runs only on the isolated Demo job, upon explicit selection in the merge title.
// No token in the Worker, command arguments, environment, build output or logs.
import {randomBytes, createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
const {GITHUB_SHA: revision,GITHUB_REF, GITHUB_ACTIONS} = process.env;
assert.equal(GITHUB_ACTIONS,'true');
assert.equal(GITHUB_REF,'refs/heads/demo');
assert.match(revision,/^[0-9a-f]{40}$/);
const path='dist/demo/wrangler.json';
const cfg=JSON.parse(readFileSync(path));
assert.equal(cfg.name,'ardelva-demo');
assert.equal(cfg.vars.DEMO_SSO,'on');
assert.equal(cfg.vars.DEMO_REVISION,revision);
assert.deepEqual(cfg.routes,[{pattern:'demo.ardelva.com',custom_domain:true}]);
const tiers=process.argv[2]==="--live-tiers";
assert.deepEqual(process.argv.slice(2),tiers?["--live-tiers"]:[]);
const tokens=Array.from({length:tiers?50:1},()=>randomBytes(32).toString("base64url"));
const renew=tiers?tokens.map(()=>randomBytes(32).toString("base64url")):[];
const digests=[...tokens,...renew].map(t=>createHash('sha256').update(t).digest('base64url'));
assert.equal(new Set(digests).size,tokens.length+renew.length);
const issued=Date.now();
cfg.vars.DEMO_PROBE=[revision,issued,digests.slice(0,tokens.length).join(","),...(tiers?[digests.slice(tokens.length).join(",")]:[])].join('.');
writeFileSync(path,JSON.stringify(cfg));
function run(command,args,opts) {
  const child=spawnSync(command,args,opts);
  if (child.status!==0) process.exit(child.status || 1);
}
run('node_modules/.bin/wrangler',['deploy','--config',path,'--name','ardelva-demo','--message','demo '+revision],{stdio:'inherit'});
const env={PATH:process.env.PATH,GITHUB_SHA:revision};
run(process.execPath,['demo/smoke.mjs'],{env,stdio:'inherit',timeout:105000});
if(tiers){
  const timeout=issued+599000-Date.now();
  assert.ok(timeout>480000);
  run(process.execPath,["test/mrag-live/run.mjs"],{
    env:{...env,PROBE_ISSUED:String(issued)},stdio:["pipe","inherit","inherit"],input:JSON.stringify({tokens,renew}),timeout,
  });
}else{
  run(process.execPath,['demo/mrag-smoke.mjs'],{env,stdio:['pipe','inherit','inherit'],input:tokens[0]+'\n',timeout:185000});
}
