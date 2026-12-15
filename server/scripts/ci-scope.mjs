import {execFileSync} from 'node:child_process';
import {appendFileSync,readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

const presentation = path => /^server\/web\/.*\.css$/.test(path)
  || /^server\/web\/i18n\/.*\.ts$/.test(path)
  || /^server\/public\/.*\.(svg|png|jpg|jpeg|webp|ico|woff2?|ttf)$/.test(path)
  || ['server/web/ui/notes/NoteIcon.tsx','server/web/ui/notes/Outline.tsx'].includes(path);
const generated = path => path.startsWith('Ardelva/Resources/WebEmbed/');
const documentation = path => /^(docs\/|website\/|(?:server\/)?[^/]+\.md$)/.test(path);
const native = path => /^(Ardelva\/|ArdelvaTests\/|Extensions\/|Mac\/|swiftpm\/|android\/|windows\/)/.test(path)
  || ['Package.swift','Package.resolved','project.yml'].includes(path);
const tests = path => path.startsWith('server/test/') || /^server\/demo\/.*\.test\.mjs$/.test(path);

// A PR can touch multiple domains. Keep the order stable so the verification
// artifact for one selection can never stand in for a different selection.
export const allGroups = [
  'core', 'api', 'site', 'embed', 'library', 'enterprise', 'organization',
  'sharing', 'web', 'session', 'workflows', 'upgrade',
];
const byPath = [
  [/^server\/[^/]+\.md$/, []],
  [/^server\/src\/(memory|rag|attach|export|tools)\//, ['api','enterprise','web','upgrade']],
  [/^server\/src\/(org\/(knowledge\w*|answerStream|directory\w*|discussion|example|folderIndex|roster|shardCoordinator|showcase|vocabulary)|tables\/(cells|csv|formula|importPlan|presentation))\.ts$/, ['api','enterprise','organization','sharing','upgrade']],
  [/^server\/src\/(notes\/(?!index\.ts$|http\.ts$|manifest\.ts$|merge\.ts$)|views\/)/, ['api','embed','library','enterprise','sharing','web','workflows','upgrade']],
  [/^server\/src\/(calendar|meetings|mail)\//, ['api','workflows','upgrade']],
  [/^server\/web\/embed\//, ['embed']],
  [/^server\/web\/(markdown\/|lib\/tools\.ts$|ui\/(Conversations|Chat|HtmlPreview|BrandLinkHost|AnswerReader)\.tsx$)/, ['embed','web','sharing','enterprise']],
  [/^server\/web\/ui\/(notes\/|Notes\.tsx$|PrintNote\.tsx$)/, ['library','embed','web','sharing','workflows']],
  [/^server\/web\/ui\/(Team\w*|Org|Enterprise|MemberTree|RosterEditor)\.tsx$/, ['organization','enterprise','sharing','embed']],
  [/^server\/web\/ui\/(\w*Settings|ConfigEditors|Sidebar|MobileTabs|MobileMenu)\.tsx$/, ['session','web','embed','workflows','enterprise']],
  [/^server\/web\/ui\/(Memory|Knowledge\w*|Tasks|Plan\w*|Calendar|Voice)\.tsx$/, ['web','embed','workflows','enterprise']],
  [/^server\/test\/(web-matrix|preview-png)\.mjs$/, ['web']],
  [/^server\/test\/web-session\.mjs$/, ['session']],
  [/^server\/test\/library-startup\.mjs$/, ['library','web']],
  [/^server\/test\/(folder-ui-e2e|local-folder|personal-storage-audit|ssot-recovery|recovery-e2e)\.mjs$/, ['library']],
  [/^server\/test\/web-(meeting|concurrency|workflows)\.mjs$/, ['workflows']],
  [/^server\/test\/(embed-e2e|screens-e2e)\.mjs$/, ['embed']],
  [/^server\/test\/(team-web|links-web)\.mjs$/, ['sharing']],
  [/^server\/test\/[^/]+\.test\.ts$/, []], // npm test includes all these files
  [/^(website\/|docs\/images\/|server\/test\/product-site\.mjs$)/, ['site']],
];

const selected = groups => 'selected-' + allGroups.filter(g=>groups.has(g)).join('-');
export function groupsFor(mode) {
  if (mode === 'full') return [...allGroups];
  if (mode === 'ui') return ['ui'];
  if (mode === 'none') return [];
  const groups = new Set(mode.slice('selected-'.length).split('-'));
  if (!groups.has('core') || selected(groups) !== mode) throw Error('Unexpected verification scope');
  return [...groups];
}

export function checkScope(paths) {
  const groups = new Set(['core']);
  let ui = false, matched = false;
  for (const path of paths) {
    if (/^server\/src\/(memory\/(db|routes|http)|rag\/shardState)\.ts$/.test(path)) return 'full';
    if (presentation(path)) { ui = true; continue; }
    const rule = byPath.find(([re])=>re.test(path));
    if (rule) {
      matched = true;
      for (const group of rule[1]) groups.add(group);
      continue;
    }
    if (generated(path) || documentation(path) || (native(path) && path !== 'Ardelva/Cloud/CloudModels.swift')) continue;
    // This includes auth, sync, app entry points, configuration, CI itself
    // and unknown paths. Never infer a narrow suite from file extensions alone.
    return 'full';
  }
  if (!matched) return ui ? 'ui' : 'full';
  if (ui) groups.add('sharing'); // retain the UI smoke test for mixed changes
  return selected(groups);
}
export function releaseScope(paths,{forceFull=false,publish=false,scheduled=false,unknown=false,checkOnly=false}={}) {
  const runtime=paths.filter(path=>!documentation(path)&&!native(path)&&!tests(path));
  const deploy=!scheduled && !checkOnly && (unknown || runtime.length>0 || publish);
  const mode=forceFull||scheduled||unknown ? 'full' : runtime.length ? checkScope(runtime) : 'none';
  return {mode:publish&&mode==='none'?'full':mode,publish:deploy};
}
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim();
const changed=(base)=>execFileSync('git',['diff','--name-only','--no-renames','-z',base,'HEAD'],{encoding:'utf8'}).split('\0').filter(Boolean);
const sha=/^[0-9a-f]{40}$/;
async function api(path) {
  const response=await fetch('https://api.github.com/repos/'+process.env.GITHUB_REPOSITORY+'/'+path,{
    headers:{authorization:'Bearer '+process.env.GH_TOKEN,accept:'application/vnd.github+json'},signal:AbortSignal.timeout(15000)});
  if(!response.ok)throw Error('GitHub API '+response.status);
  return response.json();
}
// Reuse only a successful job from our known workflow and the exact same Git tree.
export async function reusable(tree,mode,{request=api,repository=process.env.GITHUB_REPOSITORY}={}) {
  for(const level of mode==='full'?['full']:['full',mode]) {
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
async function main() {
  const tree=git('rev-parse','HEAD^{tree}'), revision=git('rev-parse','HEAD');
  let plan,paths=[],reason;
  if(process.argv.includes('--pull-request')) {
    if(process.env.GITHUB_EVENT_NAME==='pull_request') {
      const event=JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH,'utf8'));
      const base=event.pull_request.base.sha;
      if(!sha.test(base))throw Error('Invalid PR base');
      paths=changed(base);
      plan={mode:event.pull_request.base.ref==='demo'?checkScope(paths):'full',publish:false};
    } else plan={mode:'full',publish:false};
    reason=process.env.GITHUB_EVENT_NAME==='pull_request'?'PR changed-file classification':'Full verification for '+process.env.GITHUB_EVENT_NAME;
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
      try {plan.reused=await reusable(tree,plan.mode);} catch { /* No evidence: run checks. */ }
    }
  }
  const groups=groupsFor(plan.mode);
  const output={...plan,tree,revision,reason,matrix:JSON.stringify(groups)};
  for(const [key,value] of Object.entries(output))if(process.env.GITHUB_OUTPUT)appendFileSync(process.env.GITHUB_OUTPUT,`${key}=${value}\n`);
  if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,`### Verification plan\n\n- Scope: ${plan.mode}\n- Groups: ${groups.join(', ') || 'none'}\n- Publish: ${plan.publish}\n- Reused exact-tree checks: ${!!plan.reused}\n- ${reason}\n`);
  console.log(JSON.stringify(output));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main();
