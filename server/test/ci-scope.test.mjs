import {test} from 'node:test';
import assert from 'node:assert/strict';
import {checkScope,releaseScope} from '../scripts/ci-scope.mjs';
test('presentation allowlist gets focused checks; auth, sync, config and unknown code stay full',()=>{
 for(const path of ['server/web/styles.css','server/web/i18n/en/chat.ts','server/web/ui/notes/NoteIcon.tsx'])assert.equal(checkScope([path]),'ui');
 for(const path of ['server/web/App.tsx','server/src/auth.ts','server/web/lib/personalSync.ts','server/src/org/spaces.ts','server/wrangler.jsonc','.github/workflows/demo.yml','server/package-lock.json','server/web/ui/NewFeature.tsx']) {
  assert.equal(checkScope(['server/web/styles.css',path]),'full');
  assert.equal(releaseScope([path]).mode,'full');
 }
});
test('native, docs and test-only commits never deploy; pending runtime changes still do',()=>{
 assert.deepEqual(releaseScope(['Ardelva/Notes/NotesViews.swift','Ardelva/Resources/WebEmbed/assets/screen.js','docs/architecture/README.md','server/test/enterprise.mjs']),{mode:'none',publish:false});
 assert.deepEqual(releaseScope(['server/test/enterprise.mjs','server/src/org/spaces.ts']),{mode:'full',publish:true});
 assert.equal(checkScope(['server/test/enterprise.mjs']),'full');
 assert.equal(checkScope(['server/web/styles.css','Ardelva/Notes/NotesViews.swift']),'ui');
 assert.equal(checkScope(['server/web/styles.css','Ardelva/Cloud/CloudModels.swift']),'full');
});
test('manual full checks, redeploy, schedules and unknown baseline fail conservatively',()=>{
 assert.deepEqual(releaseScope(['server/web/styles.css'],{forceFull:true}),{mode:'full',publish:true});
 assert.deepEqual(releaseScope([],{unknown:true}),{mode:'full',publish:true});
 assert.deepEqual(releaseScope([],{publish:true}),{mode:'full',publish:true});
 assert.deepEqual(releaseScope(['server/src/auth.ts'],{scheduled:true}),{mode:'full',publish:false});
 assert.deepEqual(releaseScope([],{forceFull:true}),{mode:'full',publish:false});
 assert.deepEqual(releaseScope(['server/src/auth.ts'],{checkOnly:true}),{mode:'full',publish:false});
});

import {reusable} from '../scripts/ci-scope.mjs';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync,readFileSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
test('reuse requires same repository, actual commit tree, recognized workflow and successful verification job',async()=>{
 const repository='test/repo',tree='a'.repeat(40),head='b'.repeat(40);
 const run={id:1,head_repository:{full_name:repository},head_sha:head,path:'.github/workflows/demo.yml',event:'push'};
 const requestFor=(override={},actualTree=tree,conclusion='success')=>async path=>{
  if(path.startsWith('actions/artifacts?'))return {artifacts:[{expired:false,workflow_run:{id:1}}]};
  if(path==='actions/runs/1')return {...run,...override};
  if(path.startsWith('git/commits/'))return {tree:{sha:actualTree}};
  if(path.endsWith('/jobs?per_page=100'))return {jobs:[{name:'verify',conclusion}]};
  throw Error('unexpected request '+path);
 };
 assert.equal(await reusable(tree,'full',{repository,request:requestFor()}),true);
 for(const request of [requestFor({head_repository:{full_name:'fork/repo'}}),requestFor({},'c'.repeat(40)),requestFor({},tree,'failure'),requestFor({path:'.github/workflows/untrusted.yml'})])
  assert.equal(await reusable(tree,'full',{repository,request}),false);
 const onlyUI=async path=>path.startsWith('actions/artifacts?')&&!path.includes('-ui&')?{artifacts:[]}:requestFor()(path);
 assert.equal(await reusable(tree,'full',{repository,request:onlyUI}),false);
 assert.equal(await reusable(tree,'ui',{repository,request:onlyUI}),true);
});
test('CLI compares all changes since live revision, not just the last test-only commit',()=>{
 const cwd=mkdtempSync(join(tmpdir(),'ci-scope-'));
 const git=(...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
 try {
  git('init');git('config','user.email','ci@example.test');git('config','user.name','CI');
  writeFileSync(join(cwd,'README.md'),'base');git('add','.');git('commit','-m','base');const base=git('rev-parse','HEAD');
  mkdirSync(join(cwd,'server/src'),{recursive:true});writeFileSync(join(cwd,'server/src/auth.ts'),'runtime change');git('add','.');git('commit','-m','runtime');
  mkdirSync(join(cwd,'server/test'),{recursive:true});writeFileSync(join(cwd,'server/test/auth.test.ts'),'test only');git('add','.');git('commit','-m','tests');const live=git('rev-parse','HEAD');
  mkdirSync(join(cwd,'Ardelva'),{recursive:true});writeFileSync(join(cwd,'Ardelva/View.swift'),'native');git('add','.');git('commit','-m','native');
  const script=fileURLToPath(new URL('../scripts/ci-scope.mjs',import.meta.url));
  const invoke=revision=>{
   const preload='data:text/javascript,'+encodeURIComponent('globalThis.fetch=async()=>Response.json('+JSON.stringify({ok:true,demoSSO:true,revision})+')');
   const out=execFileSync(process.execPath,['--import',preload,script,'--demo'],{cwd,encoding:'utf8',env:{...process.env,GH_TOKEN:'',GITHUB_OUTPUT:'',GITHUB_STEP_SUMMARY:'',GITHUB_EVENT_NAME:'push',FORCE_FULL:'false',PUBLISH:'false',CHECK_ONLY:'false'}});
   return JSON.parse(out);
  };
  assert.equal(invoke(base).mode,'full');assert.equal(invoke(base).publish,true);
  assert.equal(invoke(live).mode,'none');assert.equal(invoke(live).publish,false);
  assert.equal(invoke('unknown').mode,'full');
 }finally{rmSync(cwd,{recursive:true,force:true});}
});
