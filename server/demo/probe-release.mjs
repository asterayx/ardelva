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
const token=randomBytes(32).toString('base64url');
const digest=createHash('sha256').update(token).digest('base64url');
cfg.vars.DEMO_PROBE=[revision,Date.now(),digest].join('.');
writeFileSync(path,JSON.stringify(cfg));
function run(command,args,opts) {
  const child=spawnSync(command,args,opts);
  if (child.status!==0) process.exit(child.status || 1);
}
run('node_modules/.bin/wrangler',['deploy','--config',path,'--name','ardelva-demo','--message','demo '+revision],{stdio:'inherit'});
const env={PATH:process.env.PATH,GITHUB_SHA:revision};
run(process.execPath,['demo/smoke.mjs'],{env,stdio:'inherit',timeout:105000});
run(process.execPath,['demo/mrag-smoke.mjs'],{env,stdio:['pipe','inherit','inherit'],input:token+'\n',timeout:185000});
