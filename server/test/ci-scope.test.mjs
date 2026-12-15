import {test} from 'node:test';
import assert from 'node:assert/strict';
import {allGroups,checkScope,groupsFor,releaseScope} from '../scripts/ci-scope.mjs';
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

test('changes select a stable union of relevant groups and retain the upgrade checks',()=>{
 const rag='server/src/rag/budget.ts',session='server/test/web-session.mjs';
 assert.deepEqual(groupsFor(checkScope([rag])),['core','api','enterprise','web','upgrade']);
 assert.deepEqual(groupsFor(checkScope([session])),['core','session']);
 assert.deepEqual(groupsFor(checkScope(['server/web/markdown/Markdown.tsx'])),['core','embed','enterprise','sharing','web']);
 assert.deepEqual(groupsFor(checkScope(['server/web/ui/Settings.tsx'])),['core','embed','enterprise','web','session','workflows']);
 const combined=checkScope([session,rag,rag]);
 assert.equal(combined,checkScope([rag,session]));
 assert.deepEqual(groupsFor(combined),['core','api','enterprise','web','session','upgrade']);
 assert.deepEqual(groupsFor(checkScope(['server/web/styles.css'])),['ui']);
 assert.deepEqual(groupsFor(checkScope(['server/web/styles.css',session])),['core','sharing','session']);
 assert.deepEqual(groupsFor(checkScope(['server/test/local-folder.mjs'])),['core','library']);
 assert.deepEqual(groupsFor(checkScope(['server/test/library-startup.mjs'])),['core','library','web']);
 assert.equal(releaseScope([rag]).mode,checkScope([rag]));
 assert.equal(releaseScope([session]).publish,false);
 assert.equal(releaseScope(['server/README.md']).publish,false);
 assert.equal(releaseScope([rag],{forceFull:true}).mode,'full');
 assert.equal(releaseScope([rag],{scheduled:true}).mode,'full');
 for (const path of ['server/src/org/documentAccess.ts','server/src/org/sync.ts','server/src/notes/index.ts',
   'server/src/tables/replica.ts','server/web/lib/personalSync.ts','server/src/schema.ts',
   'server/src/sessions.ts','server/src/memory/db.ts','.github/workflows/server-group.yml','server/scripts/ci-checks.sh','server/unknown.js'])
   assert.equal(checkScope([rag,path]),'full',path);
 for(const mode of ['selected-','selected-core-invalid','selected-web','selected-core-core','bogus'])
   assert.throws(()=>groupsFor(mode));
});

test('full verification covers each isolated group and rejects unknown group names',()=>{
 const script=fileURLToPath(new URL('../scripts/ci-checks.sh',import.meta.url));
 execFileSync('bash',['-n',script]);
 assert.throws(()=>execFileSync('bash',[script,'unexpected'],{stdio:'pipe'}),{status:2});
 const code=readFileSync(script,'utf8');
 const implemented=[...code.matchAll(/^  ([a-z]+)\)$/gm)].map(m=>m[1]).sort();
 assert.deepEqual(implemented,[...allGroups,'ui'].sort());
 const full=code.replace(/  ui\)[\s\S]*?;;/,'');
 assert.match(full,/library\)\s+node test\/library-startup\.mjs/);
 assert.match(full,/web\)\s+WEB_ENGINES=webkit node test\/library-startup\.mjs/);
 for(const name of ['typecheck','build','test','embed:build','core:build','test:deployment','test:company','test:e2e',
   'test:embed','test:folder-ui','test:recovery','test:enterprise','test:org-example','test:org-web','test:links-web',
   'test:team-web','test:web','test:session','test:meeting-web','test:concurrency-web','test:workflows-web','test:upgrade'])
   assert.ok(full.includes('npm run '+name+'\n') || (name==='test' && full.includes('npm test\n')),name);
});

test('a scoped result cannot authorize a different scope or a full verification',async()=>{
 const repo='test/repo',tree='e'.repeat(40),mode=checkScope(['server/web/markdown/Markdown.tsx']);
 const proof=(level,job='test',conclusion='success')=>async path=>{
  if(path.startsWith('actions/artifacts?'))return {artifacts:path.includes('-'+level+'&')?[{workflow_run:{id:1}}]:[]};
  if(path==='actions/runs/1')return {id:1,head_repository:{full_name:repo},head_sha:'c'.repeat(40),
    path:'.github/workflows/server.yml',event:'pull_request'};
  if(path.startsWith('git/commits/'))return {tree:{sha:tree}};
  if(path.endsWith('/jobs?per_page=100'))return {jobs:[{name:job,conclusion}]};
  throw Error(path);
 };
 const check=(target,request)=>reusable(tree,target,{repository:repo,request});
 assert.equal(await check(mode,proof(mode)),true);
 assert.equal(await check(mode,proof('full')),true);
 assert.equal(await check(mode,proof(mode,'checks (web)')),false);
 assert.equal(await check(mode,proof(mode,'test','failure')),false);
 assert.equal(await check('full',proof(mode)),false);
 assert.equal(await check(checkScope(['server/src/rag/query.ts']),proof(mode)),false);
});

test('only PRs into demo take the selective path, nightly and production run every group',()=>{
 const cwd=mkdtempSync(join(tmpdir(),'ci-event-'));
 const git=(...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:'pipe'}).trim();
 try {
  git('init');git('config','user.email','ci@example.test');git('config','user.name','CI');
  git('commit','--allow-empty','-m','baseline');
  const base=git('rev-parse','HEAD');
  mkdirSync(join(cwd,'server/web'),{recursive:true});
  writeFileSync(join(cwd,'server/web/styles.css'),'body{}');
  git('add','.');git('commit','-m','style');
  const event=join(cwd,'event.json');
  const run=(kind,ref)=>{
   writeFileSync(event,JSON.stringify({pull_request:{base:{sha:base,ref}}}));
   const script=fileURLToPath(new URL('../scripts/ci-scope.mjs',import.meta.url));
   const out=execFileSync(process.execPath,[script,'--pull-request'],{cwd,encoding:'utf8',env:{...process.env,
    GITHUB_EVENT_PATH:event,GITHUB_EVENT_NAME:kind,GITHUB_OUTPUT:'',GITHUB_STEP_SUMMARY:''}});
   const plan=JSON.parse(out);
   assert.equal(plan.revision,git('rev-parse','HEAD'));
   assert.equal(plan.publish,false);
   return JSON.parse(plan.matrix);
  };
  assert.deepEqual(run('pull_request','demo'),['ui']);
  for(const kind of ['pull_request','schedule','push','workflow_dispatch'])assert.deepEqual(run(kind,'master'),allGroups);
 } finally {rmSync(cwd,{recursive:true,force:true});}
});
