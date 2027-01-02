import {test} from 'node:test';
import assert from 'node:assert/strict';
import {allGroups,changedCommands,checkScope,groupsFor,releaseScope} from '../scripts/ci-scope.mjs';
import {ensureChromium} from '../scripts/ci-chromium.mjs';
test('presentation allowlist gets focused checks; auth, sync, config and unknown code stay full',()=>{
 for(const path of ['server/web/i18n/en/chat.ts','server/web/ui/notes/NoteIcon.tsx'])assert.equal(checkScope([path]),'ui');
 // 样式改动还要跑断言排版的 web、library 组
 for(const path of ['server/web/styles.css','server/web/ui/enterprise.css'])assert.equal(checkScope([path]),'selected-library-web-ui');
 for(const path of ['server/web/App.tsx','server/src/auth.ts','server/web/lib/sync.ts','server/src/org/spaces.ts','server/wrangler.jsonc','server/package-lock.json','server/web/ui/NewFeature.tsx']) {
  assert.equal(checkScope(['server/web/styles.css',path]),'full');
  assert.equal(releaseScope([path]).mode,'full');
 }
});
test('native, docs and test-only commits never deploy; pending runtime changes still do',()=>{
 assert.deepEqual(releaseScope(['Ardelva/Notes/NotesViews.swift','Ardelva/Resources/WebEmbed/assets/screen.js','docs/architecture/README.md','server/test/enterprise.mjs']),{mode:'none',publish:false});
 assert.deepEqual(releaseScope(['server/test/enterprise.mjs','server/src/org/spaces.ts']),{mode:'full',publish:true});
 assert.deepEqual(groupsFor(checkScope(['server/test/enterprise.mjs'])),['core','enterprise']);
 assert.equal(checkScope(['server/web/styles.css','Ardelva/Notes/NotesViews.swift']),'selected-library-web-ui');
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

import {demoEvidence,reusable} from '../scripts/ci-scope.mjs';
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
test('Demo feature changes keep build, login and relevant browser coverage without unrelated suites',()=>{
 const token='server/web/ui/DemoTokens.tsx',memory='server/web/ui/Memory.tsx',panel='server/web/ui/AgentPanel.tsx';
 const groups=(...paths)=>groupsFor(checkScope(paths));
 assert.deepEqual(groups(token),['session','ui']);
 assert.deepEqual(groups(memory),['embed','workflows','tables','ui']);
 assert.deepEqual(groups(panel,'server/test/assistant-retry.mjs','server/web/styles.css'),['embed','library','enterprise','web','workflows','tables','ui']);
 assert.deepEqual(groups('server/web/lib/outbox.ts','server/test/delivery.test.ts'),['embed','session','workflows','tables','ui']);
 assert.deepEqual(groups(panel,token),['embed','enterprise','session','workflows','tables','ui']);
 assert.equal(checkScope([token,'server/src/sessions.ts']),'full');
 assert.equal(checkScope([memory,'server/src/memory/db.ts']),'full');
 assert.equal(checkScope([panel,'server/web/lib/sync.ts']),'full');
 assert.deepEqual(groups(memory,'server/src/rag/query.ts'),['core','api','embed','enterprise','web','workflows','tables','upgrade']);
 assert.deepEqual(releaseScope(['server/demo/README.md']),{mode:'none',publish:false});
 assert.equal(releaseScope([token],{forceFull:true}).mode,'full');
 assert.equal(releaseScope([token],{scheduled:true}).mode,'full');
 const ui=commandSource.split('  ui)')[1].split(';;')[0];
 for(const name of ['npm run typecheck','npm run build','node test/auth-e2e.mjs --demo','links-web.mjs',
   'chat-rows.test.ts','delivery.test.ts','device-assistant.test.ts','demo-test-tokens.test.ts'])assert.ok(ui.includes(name),name);
});

test('early merges wait only for a matching PR and still require successful same-tree evidence',async()=>{
 const repository='test/repo',head='c'.repeat(40),tree='b'.repeat(40);
 const mode=checkScope(['server/web/ui/Memory.tsx']);
 const source=checkScope(['server/web/ui/Memory.tsx','server/test/assistant-retry.mjs','website/index.html']);
 assert.notEqual(source,mode);
 const run={id:5,head_repository:{full_name:repository},head_sha:head,path:'.github/workflows/server.yml',event:'pull_request',status:'in_progress'};
 async function simulate({pr={head,mode:source},candidate=run,actual=tree,verified=true,status='completed',result='success',artifact=true,ready=false}={}){
  let elapsed=0;
  const request=async path=>{
   if(path.startsWith('actions/artifacts?')){
    const match=path.includes('verified-tree-'+tree+'-'+source+'&');
    return {artifacts:match && (ready||elapsed) && artifact ? [{workflow_run:{id:5}}] : []};
   }
   if(path==='actions/workflows/server.yml/runs?event=pull_request&head_sha='+head+'&per_page=10')return {workflow_runs:[candidate]};
   if(path==='actions/runs/5')return {...run,status,conclusion:result};
   if(path==='git/commits/'+head)return {tree:{sha:actual}};
   if(path==='actions/runs/5/jobs?per_page=100')return {jobs:[{name:'test',conclusion:verified?'success':'failure'}]};
   throw Error(path);
  };
  const reused=await demoEvidence(tree,mode,pr,{request,repository,wait:async ms=>{elapsed+=ms},now:()=>elapsed});
  return [reused,elapsed];
 }
 assert.deepEqual(await simulate({ready:true}),[true,0]);
 assert.deepEqual(await simulate(),[true,12000]);
 for(const change of [{actual:'d'.repeat(40)},{verified:false},{artifact:false},{result:'failure'},{result:'cancelled'}])
   assert.deepEqual(await simulate(change),[false,12000]);
 for(const candidate of [{...run,head_sha:tree},{...run,head_repository:{full_name:'fork/repo'}},{...run,event:'push'}])
   assert.deepEqual(await simulate({candidate}),[false,0]);
 for(const pr of [null,{head,mode:'ui'},{head,mode:'policy'}])
   assert.deepEqual(await simulate({pr}),[false,0]);
 assert.deepEqual(await simulate({status:'queued',result:null}),[false,240000]);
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
 assert.deepEqual(groupsFor(checkScope(['server/web/ui/Settings.tsx'])),['core','embed','enterprise','web','session','workflows','tables']);
 const combined=checkScope([session,rag,rag]);
 assert.equal(combined,checkScope([rag,session]));
 assert.deepEqual(groupsFor(combined),['core','api','enterprise','web','session','upgrade']);
 assert.deepEqual(groupsFor(checkScope(['server/web/styles.css'])),['library','web','ui']);
 assert.deepEqual(groupsFor(checkScope(['server/web/i18n/en/chat.ts'])),['ui']);
 assert.deepEqual(groupsFor(checkScope(['server/web/styles.css',session])),['core','library','sharing','web','session']);
 assert.deepEqual(groupsFor(checkScope(['server/test/local-folder.mjs'])),['core','library']);
 assert.deepEqual(groupsFor(checkScope(['server/test/library-startup.mjs'])),['core','library','web']);
 assert.equal(releaseScope([rag]).mode,checkScope([rag]));
 assert.equal(releaseScope([session]).publish,false);
 assert.equal(releaseScope(['server/README.md']).publish,false);
 assert.equal(releaseScope([rag],{forceFull:true}).mode,'full');
 assert.equal(releaseScope([rag],{scheduled:true}).mode,'full');
 for (const path of ['server/src/org/documentAccess.ts','server/src/org/sync.ts','server/src/notes/index.ts',
   'server/src/tables/replica.ts','server/web/lib/sync.ts','server/src/schema.ts',
   'server/src/sessions.ts','server/src/memory/db.ts','.github/workflows/server-group.yml','server/scripts/ci-checks.sh','server/unknown.js'])
   assert.equal(checkScope([rag,path]),'full',path);
 for(const mode of ['selected-','selected-core-invalid','selected-web','selected-core-core','commands-','commands-x','commands-core-core','commands-session-web','bogus'])
   assert.throws(()=>groupsFor(mode));
});

const commandFile='server/scripts/ci-checks.sh';
const commandSource=readFileSync(fileURLToPath(new URL('../scripts/ci-checks.sh',import.meta.url)),'utf8');
const policyFiles=['server/scripts/ci-scope.mjs','server/test/ci-scope.test.mjs'];
test('policy-only PRs run the policy suite without browser jobs or a Demo deployment',()=>{
 const paths=[...policyFiles,'docs/demo-release.md'];
 assert.equal(checkScope(paths),'policy');
 assert.deepEqual(groupsFor(checkScope(paths)),[]);
 assert.deepEqual(groupsFor(checkScope([...paths,'.github/workflows/server.yml'])),['core']);
 for (const path of ['.github/workflows/server-group.yml','.github/workflows/demo.yml']) {
   assert.equal(checkScope([...paths,path]),'full');
   assert.deepEqual(releaseScope([path]),{mode:'none',publish:false});
 }
 assert.deepEqual(releaseScope([...paths,commandFile,'.github/workflows/server.yml']),{mode:'none',publish:false});
 assert.deepEqual(releaseScope(paths,{publish:true}),{mode:'full',publish:true});
 assert.deepEqual(releaseScope(paths,{scheduled:true}),{mode:'full',publish:false});
 assert.deepEqual(releaseScope([...paths,'server/src/auth.ts']),{mode:'full',publish:true});
 assert.equal(checkScope([...paths,'server/src/unknown.ts']),'full');
 assert.equal(checkScope([...paths,'server/web/styles.css']),'selected-library-web-ui');
});

test('site, sharing and account tests follow their dependencies',()=>{
 const groups=(...paths)=>groupsFor(checkScope(paths));
 assert.deepEqual(groups('website/index.html'),['site']);
 assert.deepEqual(groups('server/web/symbol.svg'),['core','site']);
 assert.deepEqual(groups('docs/images/home.png'),[]);
 assert.deepEqual(groups('server/web/ui/notes/ReplicaStatus.tsx'),['core','embed','library','web']);
 assert.deepEqual(groups('server/web/lib/device.ts'),['core','embed','library','enterprise','web','workflows','tables']);
 assert.deepEqual(groups('server/test/demo-sso.mjs'),['core']);
 assert.deepEqual(groups('server/test/org-web-e2e.mjs'),['core','organization']);
 assert.deepEqual(groups('server/test/links-e2e.mjs'),['core','api']);
 assert.deepEqual(groups('server/test/upgrade.mjs'),['core','upgrade']);
 assert.deepEqual(groups('server/test/assistant-retry.mjs'),['core','workflows']);
 assert.deepEqual(groups('server/test/document-attachments.mjs'),['core','library']);
 assert.deepEqual(groups('server/test/team-facts-web.mjs'),['core','sharing']);
 assert.deepEqual(groups('server/test/mobile-navigation.mjs'),['core','web']);
 // 聊天和通话单独一组：放在 web 组里会超过它的 8 分钟上限
 for(const name of ['im-web-e2e','team-chat-ux-e2e','native-huddle-e2e'])assert.deepEqual(groups(`server/test/${name}.mjs`),['core','team']);
 assert.deepEqual(groups('server/web/ui/Huddle.tsx'),['core','organization','sharing','team']);
 assert.deepEqual(groups('server/web/ui/huddle.css'),['library','team','web','ui']);
 assert.deepEqual(groups('server/test/web-english.mjs'),['core','web']);
 assert.deepEqual(groups('server/test/web-a11y.mjs'),['core','web']);
 assert.deepEqual(groups('server/test/web-campaigns.mjs'),['core','workflows']);
 // 表格的浏览器测试单独一组：和 workflows 放一起是最慢的一组，拖长整轮检查
 for(const file of ['web-grid','tables-p1-e2e','tables-pin-e2e','team-sheet-constraints-web','light-apps-e2e'])
  assert.deepEqual(groups('server/test/'+file+'.mjs'),['core','tables']);
 assert.deepEqual(groups('server/src/tables/formula.ts'),['core','api','enterprise','organization','sharing','workflows','tables','upgrade']);
 assert.deepEqual(groups('server/test/compose-embed.mjs'),['core','embed']);
 assert.deepEqual(groups('server/test/visual-diff.mjs','server/scripts/visual-compare.sh','server/test/web-visual.mjs'),['core']);
 assert.deepEqual(groups('server/web/ui/LinkSharing.tsx'),['core','embed','sharing','web']);
 assert.deepEqual(groups('server/web/ui/MailSettings.tsx'),['core','embed','enterprise','web','workflows','tables']);
 assert.deepEqual(groups('server/test/web-session.mjs','website/index.html'),['core','site','session']);
 assert.deepEqual(releaseScope(['website/index.html']),{mode:'none',publish:false});
});

test('browser setup uses the locked Playwright image and does not publish Demo',()=>{
 const workflow=readFileSync(new URL('../../.github/workflows/server-group.yml',import.meta.url),'utf8');
 const lock=JSON.parse(readFileSync(new URL('../package-lock.json',import.meta.url),'utf8'));
 const version=lock.packages['node_modules/playwright'].version;
 assert.ok(workflow.includes("fromJSON('[\"web\",\"site\",\"sharing\"]')"));
 assert.ok(workflow.includes("'mcr.microsoft.com/playwright:v"+version+"-noble'"));
 assert.ok(!workflow.includes('--with-deps'));
 const visual=readFileSync(new URL('../../.github/workflows/visual.yml',import.meta.url),'utf8');
 assert.ok(visual.includes('container: mcr.microsoft.com/playwright:v'+version+'-noble'),'截图对比和 web 组用同一个 Playwright 镜像');
 const setup=['.github/workflows/server-group.yml','server/scripts/ci-chromium.mjs'];
 for(const path of setup) assert.equal(checkScope([path]),'full');
 assert.deepEqual(releaseScope(setup),{mode:'none',publish:false});
});

test('Chromium installs host libraries only for a missing dependency and only once',async()=>{
 let attempts=0, installs=0;
 const install=()=>{installs++};
 await ensureChromium(async()=>{attempts++},install);
 assert.deepEqual([attempts,installs],[1,0]);
 const missing=new Error('Host system is missing dependencies to run browsers.');
 await ensureChromium(async()=>{if(++attempts===2) throw missing},install);
 assert.deepEqual([attempts,installs],[3,1]);
 await assert.rejects(ensureChromium(async()=>{throw Error('browser process crashed')},install),/crashed/);
 assert.equal(installs,1);
 await assert.rejects(ensureChromium(async()=>{throw missing},install),/missing dependencies/);
 assert.equal(installs,2);
});

test('only changed command bodies run, while shared edits and unknown formats fall back to full',()=>{
 const session=commandSource.replace('npm run test:session','npm run test:session -- --verbose');
 const both=session.replace('npm run test:web\n','npm run test:web -- --verbose\n');
 const select=source=>checkScope([commandFile,...policyFiles],changedCommands(commandSource,source));
 assert.deepEqual(groupsFor(select(session)),['session']);
 assert.deepEqual(groupsFor(select(both)),['web','session']);
 assert.deepEqual(groupsFor(select(commandSource.replace('WEB_ENGINES=chromium','WEB_ENGINES=firefox'))),['ui']);
 assert.equal(select(session.replace('set -euo pipefail','set -eu')),'full');
 assert.equal(select(session.replace('  session)','  newgroup)')),'full');
 assert.equal(select(''),'full');
 assert.equal(checkScope([commandFile]),'full');
 assert.equal(checkScope([commandFile,'server/src/auth.ts'],['session']),'full');
});

test('personal sync PR combines its runtime paths with the changed library and web commands',()=>{
 const before=commandSource.replace(/^    (WEB_ENGINES=webkit )?node test\/library-startup\.mjs\n/gm,'');
 const paths=[...policyFiles,commandFile,'server/test/library-startup.mjs','server/web/lib/device.ts',
   'server/web/lib/personalSync.ts','server/web/ui/notes/ReplicaStatus.tsx','Ardelva/Resources/WebEmbed/assets/device.js'];
 const affected=changedCommands(before,commandSource);
 assert.deepEqual(affected,['library','web']);
 const mode=checkScope(paths,affected);
 assert.deepEqual(groupsFor(mode),['core','embed','library','enterprise','sharing','web','workflows','tables']);
 assert.deepEqual(releaseScope(paths),{mode,publish:true});
 assert.equal(releaseScope(paths,{forceFull:true}).mode,'full');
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
    GITHUB_EVENT_PATH:event,GITHUB_EVENT_NAME:kind,GITHUB_OUTPUT:'',GITHUB_STEP_SUMMARY:'',GH_TOKEN:'',GITHUB_REF:''}});
   const plan=JSON.parse(out);
   assert.equal(plan.revision,git('rev-parse','HEAD'));
   assert.equal(plan.publish,false);
   return JSON.parse(plan.matrix);
  };
  assert.deepEqual(run('pull_request','demo'),['library','web','ui']);
  for(const kind of ['pull_request','schedule','push','workflow_dispatch'])assert.deepEqual(run(kind,'master'),allGroups);
 } finally {rmSync(cwd,{recursive:true,force:true});}
});

test('Git comparison selects changed commands across the whole PR, including mixed paths',()=>{
 const cwd=mkdtempSync(join(tmpdir(),'ci-groups-'));
 const git=(...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:'pipe'}).trim();
 try {
  git('init');git('config','user.email','ci@example.test');git('config','user.name','CI');
  mkdirSync(join(cwd,'server/scripts'),{recursive:true});
  const commit=(path,body)=>{
   writeFileSync(join(cwd,path),body);
   git('add',path);git('commit','-m',path);
  };
  commit(commandFile,commandSource);
  const base=git('rev-parse','HEAD'), event=join(cwd,'event.json');
  const run=ref=>{
   writeFileSync(event,JSON.stringify({pull_request:{base:{sha:base,ref}}}));
   const script=fileURLToPath(new URL('../scripts/ci-scope.mjs',import.meta.url));
   const out=execFileSync(process.execPath,[script,'--pull-request'],{cwd,encoding:'utf8',env:{...process.env,
    GITHUB_EVENT_PATH:event,GITHUB_EVENT_NAME:'pull_request',GITHUB_OUTPUT:'',GITHUB_STEP_SUMMARY:''}});
   return JSON.parse(out);
  };
  commit(policyFiles[0],'// path rules');
  assert.equal(run('demo').mode,'policy');
  assert.equal(run('master').mode,'full');
  commit(commandFile,commandSource.replace('npm run test:session','npm run test:session -- --verbose'));
  assert.deepEqual(JSON.parse(run('demo').matrix),['session']);
  mkdirSync(join(cwd,'server/web/lib'),{recursive:true});
  commit('server/web/lib/links.ts','// link');
  assert.deepEqual(JSON.parse(run('demo').matrix),['core','embed','sharing','web','session']);
  commit(commandFile,commandSource.replace('set -euo pipefail','set -eu'));
  assert.equal(run('demo').mode,'full');
 } finally {rmSync(cwd,{recursive:true,force:true});}
});

test('production reuses only a full verification of the same tree, from the release PR, on master',async()=>{
 const {releaseReuse}=await import('../scripts/ci-scope.mjs');
 const master='refs/heads/master';
 for(const event of ['push','workflow_dispatch'])assert.equal(releaseReuse({event,ref:master}),true);
 // 每晚全量、PR 自己、其他分支、明确要求全测时都不复用
 assert.equal(releaseReuse({event:'schedule',ref:master}),false);
 assert.equal(releaseReuse({event:'pull_request',ref:'refs/pull/1/merge'}),false);
 assert.equal(releaseReuse({event:'workflow_dispatch',ref:'refs/heads/demo'}),false);
 assert.equal(releaseReuse({event:'workflow_dispatch',ref:master,forceFull:'true'}),false);
 assert.equal(releaseReuse({event:'workflow_dispatch',ref:master,forceFull:true}),false);

 const repository='test/repo',tree='a'.repeat(40),head='b'.repeat(40);
 const asked=[];
 const request=(over={},actualTree=tree,conclusion='success')=>async path=>{
  asked.push(path);
  if(path.startsWith('actions/artifacts?'))return {artifacts:[{expired:false,workflow_run:{id:7}}]};
  if(path==='actions/runs/7')return {id:7,head_repository:{full_name:repository},head_sha:head,path:'.github/workflows/server.yml',event:'pull_request',...over};
  if(path.startsWith('git/commits/'))return {tree:{sha:actualTree}};
  if(path.endsWith('/jobs?per_page=100'))return {jobs:[{name:'test',conclusion}]};
  throw Error('unexpected request '+path);
 };
 assert.equal(await reusable(tree,'full',{repository,request:request()}),true);
 // 只认全量记录：不会去找按改动选组的记录
 assert.ok(asked.filter(p=>p.startsWith('actions/artifacts?')).every(p=>p.includes('verified-tree-'+tree+'-full')));
 // master 上有发布 PR 里没有的提交（代码树不同）、检查没过、来自别的仓库：照常全测
 assert.equal(await reusable(tree,'full',{repository,request:request({},'c'.repeat(40))}),false);
 assert.equal(await reusable(tree,'full',{repository,request:request({},tree,'failure')}),false);
 assert.equal(await reusable(tree,'full',{repository,request:request({head_repository:{full_name:'fork/repo'}})}),false);

 const workflow=readFileSync(new URL('../../.github/workflows/server.yml',import.meta.url),'utf8');
 // 复用时不跑矩阵，汇总任务仍要成功，发布仍依赖汇总任务和「只发布合并出来的最新 master」
 assert.ok(workflow.includes("if: needs.scope.outputs.mode != 'policy' && needs.scope.outputs.reused != 'true'"));
 assert.ok(workflow.includes('if [[ "$MODE" == policy || "$REUSED" == true ]]; then\n            [[ "$CHECKS" == skipped ]]'));
 assert.match(workflow,/deploy:\n    needs: \[scope, test\]/);
 assert.ok(workflow.includes('bash scripts/release-head.sh master'));
});

test('Node-only changes do not deploy the Cloudflare site',()=>{
  const files=['server/runtime/node/host.mjs','.github/workflows/vps-release.yml'];
  assert.equal(checkScope(files),'policy');
  assert.deepEqual(releaseScope(files),{mode:'none',publish:false});
  assert.deepEqual(releaseScope([...files,'server/src/agent.ts']),{mode:'full',publish:true});
});
