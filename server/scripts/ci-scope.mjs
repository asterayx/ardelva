import {execFileSync} from 'node:child_process';
import {appendFileSync,readFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const presentation = path => /^server\/web\/.*\.css$/.test(path)
  || /^server\/web\/i18n\/.*\.ts$/.test(path)
  || /^server\/public\/.*\.(svg|png|jpg|jpeg|webp|ico|woff2?|ttf)$/.test(path)
  || ['server/web/ui/notes/NoteIcon.tsx','server/web/ui/notes/Outline.tsx'].includes(path);
const generated = path => path.startsWith('Ardelva/Resources/WebEmbed/');
const documentation = path => path==='server/demo/README.md' || /^(docs\/|website\/|(?:server\/)?[^/]+\.md$)/.test(path);
const native = path => /^(Ardelva\/|ArdelvaTests\/|Extensions\/|Mac\/|swiftpm\/|android\/|windows\/)/.test(path)
  || ['Package.swift','Package.resolved','project.yml'].includes(path);
const tests = path => path.startsWith('server/test/') || /^server\/demo\/.*\.test\.mjs$/.test(path);
const vpsOnly = path => path.startsWith('server/runtime/') || path==='.github/workflows/vps-release.yml';
const policy = path => path==='server/scripts/ci-scope.mjs' || path==='server/test/ci-scope.test.mjs';
const commands = 'server/scripts/ci-checks.sh';
const ciOnly = path => policy(path) || path===commands || path==='server/scripts/ci-chromium.mjs'
  || /^\.github\/workflows\/(server|server-group|demo)\.yml$/.test(path);
const siteOnly = path => path.startsWith('website/') || path==='server/test/product-site.mjs';

// A PR can touch multiple domains. Keep the order stable so the verification
// artifact for one selection can never stand in for a different selection.
export const allGroups = [
  'core', 'api', 'site', 'embed', 'library', 'enterprise', 'organization',
  'sharing', 'team', 'web', 'session', 'workflows', 'tables', 'upgrade',
];
// These components can use the UI build + login smoke test instead of the
// self-host/Office core suite. Keep the feature-specific browser tests.
const focusedWeb = [
  [/^server\/test\/(chat-rows|delivery|device-assistant|demo-test-tokens)\.test\.ts$/, []],
  [/^server\/test\/assistant-retry\.mjs$/, ['workflows']],
  [/^server\/web\/ui\/DemoTokens\.tsx$/, ['session']],
  [/^server\/web\/ui\/Memory\.tsx$/, ['embed','workflows','tables']],
  [/^server\/web\/(ui\/(AgentPanel|TableAgent|ComposerInput)\.tsx|lib\/(agentRequest|chatRows)\.ts)$/, ['embed','enterprise','workflows','tables']],
  [/^server\/web\/lib\/(delivery|outbox)\.ts$/, ['embed','session','workflows','tables']],
];
const byPath = [
  // Exercise the PR orchestration with one real matrix cell. Changes to the
  // shared runner, dependencies or deployment workflow still get a full PR.
  [/^\.github\/workflows\/server\.yml$/, []],
  [/^server\/src\/(memory|rag|attach|export|tools)\//, ['api','enterprise','web','upgrade']],
  [/^server\/src\/(org\/(knowledge\w*|answerStream|directory\w*|discussion|example|folderIndex|roster|shardCoordinator|showcase|vocabulary)|tables\/(cells|csv|formula|importPlan|presentation))\.ts$/, ['api','enterprise','organization','sharing','workflows','tables','upgrade']],
  [/^server\/src\/(notes\/(?!index\.ts$|http\.ts$|manifest\.ts$|merge\.ts$)|views\/)/, ['api','embed','library','enterprise','sharing','web','workflows','tables','upgrade']],
  [/^server\/src\/(calendar|meetings|mail)\//, ['api','workflows','tables','upgrade']],
  [/^server\/web\/embed\//, ['embed']],
  // The enterprise suite exercises two accounts against the device library.
  // personalSync also handles publishing links and sending meeting inputs.
  [/^server\/web\/lib\/personalSync\.ts$/, ['embed','library','enterprise','sharing','web','workflows','tables']],
  [/^server\/web\/lib\/(device\.ts|deviceService\.js|replicaNotes\.ts|sqlitePages\.ts|sqliteBrowser\.js)$/, ['embed','library','enterprise','web','workflows','tables']],
  [/^server\/web\/ui\/notes\/(ReplicaStatus|RecoveryDialog)\.tsx$/, ['embed','library','web']],
  [/^server\/web\/(lib\/links\.ts|ui\/(LinkSharing|TableLinks)\.tsx)$/, ['embed','sharing','web']],
  [/^server\/web\/(markdown\/|lib\/tools\.ts$|ui\/(Conversations|Chat|HtmlPreview|BrandLinkHost|AnswerReader)\.tsx$)/, ['embed','web','sharing','enterprise']],
  [/^server\/web\/ui\/(notes\/|Notes\.tsx$|PrintNote\.tsx$)/, ['library','embed','web','sharing','workflows','tables']],
  // 知识库侧栏的文件树、文档附件（document-attachments 在 library 组）
  [/^server\/web\/ui\/Enterprise\.tsx$/, ['organization','enterprise','sharing','embed','library']],
  [/^server\/web\/ui\/(Team\w*|Org|Enterprise|MemberTree|RosterEditor)\.tsx$/, ['organization','enterprise','sharing','embed','team']],
  [/^server\/web\/ui\/(Settings|Sidebar|MobileTabs|MobileMenu)\.tsx$/, ['session','web','embed','workflows','tables','enterprise']],
  [/^server\/web\/ui\/BrandSettings\.tsx$/, ['web','embed','workflows','tables','enterprise','sharing']], // brand-* 在 sharing 组
  [/^server\/web\/(ui\/CallService\.tsx|lib\/livekitPaste\.ts)$/, ['organization','embed']],
  [/^server\/web\/ui\/(\w+Settings|ConfigEditors)\.tsx$/, ['web','embed','workflows','tables','enterprise']],
  [/^server\/web\/ui\/(Knowledge\w*|Tasks|Plan\w*|Calendar|Voice)\.tsx$/, ['web','embed','workflows','tables','enterprise']],
  [/^server\/test\/(web-matrix|preview-png)\.mjs$/, ['web']],
  [/^server\/test\/(demo-sso|deployment-check|domains|team-company|web-boundaries\.test|offline-cold-start)\.mjs$/, []],
  [/^server\/test\/(enterprise|enterprise-web|rag-web|directory-edit|device-library|local-chat-note|inspiration)\.mjs$/, ['enterprise']],
  [/^server\/test\/(org-example|org-web-e2e)\.mjs$/, ['organization']],
  [/^server\/src\/(im|rtc)\//, ['api','organization','team','upgrade']],
  [/^server\/web\/lib\/(im|orgSync|huddle|callAudio)\.ts$/, ['organization','sharing','team']],
  [/^server\/web\/ui\/Huddle\.tsx$/, ['organization','sharing','team']],
  [/^server\/test\/(e2e|auth-e2e|org-e2e|im-e2e|links-e2e|link-access|spaces-e2e|team-crm)\.mjs$/, ['api']],
  [/^server\/test\/upgrade\.mjs$/, ['upgrade']],
  [/^server\/test\/web-session\.mjs$/, ['session']],
  [/^server\/test\/library-startup\.mjs$/, ['library','web']],
  [/^server\/test\/(folder-ui-e2e|first-sync-files-later|large-attachment-remote|local-folder|personal-storage-audit|ssot-recovery|recovery-e2e)\.mjs$/, ['library']],
  [/^server\/test\/web-(meeting|concurrency|workflows)\.mjs$/, ['workflows']],
  [/^server\/test\/(embed-e2e|screens-e2e)\.mjs$/, ['embed']],
  [/^server\/test\/(team-web|links-web)\.mjs$/, ['sharing']],
  [/^server\/test\/(document-attachments|drop-attachments|note-attachments-web|library-templates|copy-children|document-preview)\.mjs$/, ['library']],
  [/^server\/test\/(team-document-menu|team-facts-web|brand-default|brand-starter-web|app-sharing-e2e)\.mjs$/, ['sharing']],
  [/^server\/test\/(im-web-e2e|team-chat-ux-e2e|native-huddle-e2e|call-notes-e2e)\.mjs$/, ['team']],
  [/^server\/test\/(mobile-navigation|app-settings-e2e|browser-fullscreen|chat-e2e|chat-files-pane-e2e|web-english|web-a11y|android-shell-web)\.mjs$/, ['web']],
  [/^server\/test\/(demo-review-web|plan-web|plan-mail|web-campaigns|web-vocabulary|mcp-settings-e2e)\.mjs$/, ['workflows']],
  [/^server\/test\/(web-grid|light-apps-e2e|app-cases-e2e|table-activity-e2e|tables-p[1-6]-e2e|tables-pin-e2e|team-sheet-constraints-web)\.mjs$/, ['tables']],
  [/^server\/test\/compose-embed\.mjs$/, ['embed']],
  [/^server\/test\/(fact-clock|rag-index-workerd)\.mjs$/, ['api']],
  // 截图对比工具只在 .github/workflows/visual.yml 里跑
  [/^server\/(test\/(web-visual|plan-visual|visual-diff)\.mjs|scripts\/visual-compare\.sh)$/, []],
  [/^server\/test\/[^/]+\.test\.ts$/, []], // npm test includes all these files
  [/^server\/web\/symbol\.svg$/, ['site']],
];

// Compare individual case bodies only when the dispatcher and complete list
// of labels are unchanged. A shared edit or unrecognized format must run full.
const knownGroups = [...allGroups,'ui'];
export function changedCommands(before,after) {
  const parse = source => {
    const bodies=new Map();
    let duplicate=false;
    const skeleton=source.replace(/^  ([a-z]+)\)\n((?:    [^\n]*\n)*?)    ;;$/gm,(_,name,body)=>{
      if (bodies.has(name)) duplicate=true;
      bodies.set(name,body);
      return '  '+name+')';
    });
    return {bodies,skeleton,duplicate};
  };
  const a=parse(before), b=parse(after);
  if(a.skeleton!==b.skeleton || [a,b].some(({bodies,duplicate})=>duplicate || bodies.size!==knownGroups.length ||
    knownGroups.some(name=>!bodies.has(name))))return null;
  const changed=knownGroups.filter(name=>a.bodies.get(name)!==b.bodies.get(name));
  return changed.length ? changed : null;
}

const selected = groups => 'selected-' + knownGroups.filter(g=>groups.has(g)).join('-');
export function groupsFor(mode) {
  if (mode === 'full') return [...allGroups];
  if (mode === 'ui' || mode === 'site') return [mode];
  if (mode === 'none' || mode === 'policy') return [];
  if (mode.startsWith('commands-')) {
    const groups=mode.slice('commands-'.length).split('-');
    if (knownGroups.filter(g=>groups.includes(g)).join('-')!==groups.join('-') || !groups[0])
      throw Error('Unexpected command groups');
    return groups;
  }
  const groups = new Set(mode.slice('selected-'.length).split('-'));
  if ((!groups.has('core') && !groups.has('ui')) || selected(groups) !== mode) throw Error('Unexpected verification scope');
  return [...groups];
}

export function checkScope(paths,commandGroups=null) {
  if(paths.length && paths.every(vpsOnly))return 'policy';
  paths=paths.filter(p=>!vpsOnly(p));
  const groups = new Set(['core']);
  let webOnly = true, hasFeature = false, ui = false, matched = false, site = false, layout = false;
  for (const path of paths) {
    if (policy(path)) continue;
    if (siteOnly(path)) { site=true; continue; }
    if (path===commands) {
      if (!commandGroups?.length || commandGroups.some(g=>!knownGroups.includes(g))) return 'full';
      continue;
    }
    if (/^server\/src\/(memory\/(db|routes|http)|rag\/shardState)\.ts$/.test(path)) return 'full';
    // 样式改动也跑断言排版的浏览器测试（web：多端渲染、手机导航、全屏；library：文件树缩进、附件）
    if (presentation(path)) { ui = true; layout ||= /\.css$/.test(path); if (/\/(team|huddle)\w*\.css$/.test(path)) groups.add('team'); continue; }
    const web = focusedWeb.find(([re])=>re.test(path));
    const rule = web ?? byPath.find(([re])=>re.test(path));
    if (rule) {
      if (!web) webOnly=false;
      else if (!tests(path)) hasFeature=true;
      matched = true;
      for (const group of rule[1]) groups.add(group);
      continue;
    }
    if (generated(path) || documentation(path) || (native(path) && path !== 'Ardelva/Cloud/CloudModels.swift')) continue;
    // This includes auth, shared sync, app entry points, configuration
    // and unknown paths. Never infer a narrow suite from file extensions alone.
    return 'full';
  }
  if (paths.includes(commands)) {
    if (!matched) {
      const requested=new Set(commandGroups);
      if (ui) requested.add('ui');
      if (site) requested.add('site');
      return 'commands-'+knownGroups.filter(g=>requested.has(g)).join('-');
    }
    for(const group of commandGroups) groups.add(group);
  }
  if (!matched && !ui && site) return 'site';
  if (!matched && !site) {
    if (ui) return layout ? selected(new Set(['library','web','ui',...(groups.has('team') ? ['team'] : [])])) : 'ui';
    return paths.length && paths.every(p=>policy(p)||documentation(p)) ? 'policy' : 'full';
  }
  if (site) groups.add('site');
  if (hasFeature && webOnly && !paths.includes(commands)) {
    groups.delete('core');
    groups.add('ui');
  } else if (ui) groups.add('sharing'); // retain the UI smoke test for mixed changes
  if (layout) { groups.add('library'); groups.add('web'); }
  return selected(groups);
}
export function releaseScope(paths,{forceFull=false,publish=false,scheduled=false,unknown=false,checkOnly=false}={}) {
  const runtime=paths.filter(path=>!vpsOnly(path)&&!documentation(path)&&!native(path)&&!tests(path)&&!ciOnly(path));
  const deploy=!scheduled && !checkOnly && (unknown || runtime.length>0 || publish);
  const mode=forceFull||scheduled||unknown ? 'full' : runtime.length ? checkScope(runtime) : 'none';
  return {mode:publish&&mode==='none'?'full':mode,publish:deploy};
}
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim();
function commandDiff(base) {
  try { return changedCommands(git('show',base+':'+commands),git('show','HEAD:'+commands)); }
  catch { return null; }
}
const changed=(base)=>execFileSync('git',['diff','--name-only','--no-renames','-z',base,'HEAD'],{encoding:'utf8'}).split('\0').filter(Boolean);
const sha=/^[0-9a-f]{40}$/;
async function api(path) {
  const response=await fetch('https://api.github.com/repos/'+process.env.GITHUB_REPOSITORY+'/'+path,{
    headers:{authorization:'Bearer '+process.env.GH_TOKEN,accept:'application/vnd.github+json'},signal:AbortSignal.timeout(15000)});
  if(!response.ok)throw Error('GitHub API '+response.status);
  return response.json();
}
function covers(source,target) {
  if(source==='full')return true;
  if(target==='full')return false;
  const groups=groupsFor(source);
  return groupsFor(target).every(group=>groups.includes(group));
}
// Reuse only a successful job from our known workflow and the exact same Git tree.
export async function reusable(tree,mode,{request=api,repository=process.env.GITHUB_REPOSITORY,sourceMode}={}) {
  const levels=new Set(['full',mode]);
  if(sourceMode && covers(sourceMode,mode))levels.add(sourceMode);
  for(const level of levels) {
    const {artifacts}=await request('actions/artifacts?name='+encodeURIComponent('verified-tree-'+tree+'-'+level)+'&per_page=100');
    for(const artifact of artifacts??[]) {
      if(artifact.expired||!artifact.workflow_run?.id)continue;
      const run=await request('actions/runs/'+artifact.workflow_run.id);
      if(run.head_repository?.full_name!==repository||!sha.test(run.head_sha))continue;
      const commit=await request('git/commits/'+run.head_sha);
      if(commit.tree?.sha!==tree)continue;
      const jobName=run.path==='.github/workflows/server.yml'?'test':run.path==='.github/workflows/demo.yml'?'verify':null;
      if(!jobName||!['pull_request','push','workflow_dispatch','schedule'].includes(run.event))continue;
      const {jobs}=await request('actions/runs/'+run.id+'/jobs?per_page=100');
      if(jobs.some(job=>job.name===jobName&&job.conclusion==='success'))return true;
    }
  }
  return false;
}
// 正式发布：demo → master 的发布 PR 已经对合并后的代码树跑过全部检查。合并后推送到 master、手动发布时，
// 同一棵树不再重跑（reusable 核对仓库、代码树、工作流和成功的汇总任务）；树不同、记录缺失或过期时照常全测。
// 每晚的全量检查和其他分支不复用。
export const releaseReuse=({event,ref,forceFull})=>
  (event==='push'||event==='workflow_dispatch') && ref==='refs/heads/master' && String(forceFull)!=='true';
function prMode(base,paths) {
  return checkScope(paths,paths.includes(commands) ? commandDiff(base) : null);
}
// A normal merge has the exact PR head as its second parent. A changed base,
// squash or pending earlier release must not make us wait for unrelated checks.
function mergedPR(tree) {
  const parents=git('show','-s','--format=%P','HEAD').split(' ');
  if(parents.length!==2 || git('rev-parse',parents[1]+'^{tree}')!==tree)return null;
  return {head:parents[1],mode:prMode(parents[0],changed(parents[0]))};
}
export async function demoEvidence(tree,mode,pr,{
  request=api,repository=process.env.GITHUB_REPOSITORY,wait=sleep,now=Date.now,
}={}) {
  const options={request,repository,sourceMode:pr?.mode};
  if(await reusable(tree,mode,options))return true;
  if(!pr || !covers(pr.mode,mode))return false;
  const {workflow_runs}=await request('actions/workflows/server.yml/runs?event=pull_request&head_sha='+pr.head+'&per_page=10');
  const run=workflow_runs?.find(r=>r.head_sha===pr.head && r.head_repository?.full_name===repository &&
    r.path==='.github/workflows/server.yml' && r.event==='pull_request');
  if(!run)return false;
  let current=run;
  const deadline=now()+240000;
  while(['queued','in_progress','waiting','pending','requested'].includes(current.status)) {
    if(now()+12000>deadline)return false;
    await wait(12000);
    current=await request('actions/runs/'+run.id);
  }
  // The run status alone is never evidence. Recheck the artifact, job and tree
  // even if the PR finished between the initial lookup and listing runs.
  return current.conclusion==='success' && reusable(tree,mode,options);
}
async function main() {
  const tree=git('rev-parse','HEAD^{tree}'), revision=git('rev-parse','HEAD');
  let plan,paths=[],reason;
  if(process.argv.includes('--pull-request')) {
    if(process.env.GITHUB_EVENT_NAME==='pull_request') {
      const event=JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH,'utf8'));
      const base=event.pull_request.base.sha;
      if(!sha.test(base))throw Error('Invalid PR base');
      paths=changed(base);
      plan={mode:event.pull_request.base.ref==='demo'?prMode(base,paths):'full',publish:false};
    } else plan={mode:'full',publish:false};
    reason=process.env.GITHUB_EVENT_NAME==='pull_request'?'PR changed-file classification':'Full verification for '+process.env.GITHUB_EVENT_NAME;
    plan.reused=false;
    if(process.env.GH_TOKEN && releaseReuse({event:process.env.GITHUB_EVENT_NAME,ref:process.env.GITHUB_REF,forceFull:process.env.FORCE_FULL})) {
      try {
        plan.reused=await reusable(tree,'full');
        if(plan.reused)reason='Same tree already passed full verification';
      } catch { reason+='; verification evidence unavailable, running checks'; }
    }
  } else {
    const scheduled=process.env.GITHUB_EVENT_NAME==='schedule';
    let unknown=false;
    try {
      const response=await fetch('https://demo.ardelva.com/api/health?scope='+Date.now(),{redirect:'error',signal:AbortSignal.timeout(15000)});
      const health=await response.json();
      if(!response.ok||health.ok!==true||health.demoSSO!==true||!sha.test(health.revision))throw Error('Unknown live revision');
      git('merge-base','--is-ancestor',health.revision,'HEAD');
      paths=changed(health.revision);
      reason='Changes since live Demo '+health.revision;
    } catch {unknown=true;reason='Live baseline unavailable: full verification';}
    plan=releaseScope(paths,{scheduled,unknown,forceFull:process.env.FORCE_FULL==='true',publish:process.env.PUBLISH==='true',checkOnly:process.env.CHECK_ONLY==='true'});
    plan.reused=false;
    if(!unknown&&plan.mode!=='none'&&!scheduled&&process.env.FORCE_FULL!=='true'&&process.env.GH_TOKEN) {
      let waited=false;
      try {
        const pr=process.env.GITHUB_EVENT_NAME==='push' ? mergedPR(tree) : null;
        plan.reused=await demoEvidence(tree,plan.mode,pr,{wait:ms=>{
          waited=true;
          return sleep(ms);
        }});
      } catch { reason+='; verification evidence unavailable, running checks'; }
      if(waited) {
        reason+='; waited for PR checks';
        // An older matrix starting late would cancel the newer push's jobs.
        const latest=await api('branches/demo').catch(()=>null);
        if(sha.test(latest?.commit?.sha) && latest.commit.sha!==revision) {
          plan={mode:'none',publish:false,reused:false};
          reason+='; superseded by newer Demo revision';
        }
      }
    }
  }
  const groups=groupsFor(plan.mode);
  const output={...plan,tree,revision,reason,matrix:JSON.stringify(groups)};
  for(const [key,value] of Object.entries(output))if(process.env.GITHUB_OUTPUT)appendFileSync(process.env.GITHUB_OUTPUT,`${key}=${value}\n`);
  if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,`### Verification plan\n\n- Scope: ${plan.mode}\n- Groups: ${groups.join(', ') || 'none'}\n- Publish: ${plan.publish}\n- Reused exact-tree checks: ${!!plan.reused}\n- ${reason}\n`);
  console.log(JSON.stringify(output));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main();
