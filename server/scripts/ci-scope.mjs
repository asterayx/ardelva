import {execFileSync} from 'node:child_process';
import {appendFileSync,readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

const presentation = path => /^server\/web\/.*\.css$/.test(path)
  || /^server\/web\/i18n\/.*\.ts$/.test(path)
  || /^server\/public\/.*\.(svg|png|jpg|jpeg|webp|ico|woff2?|ttf)$/.test(path)
  || ['server/web/ui/notes/NoteIcon.tsx','server/web/ui/notes/Outline.tsx'].includes(path);
const generated = path => path.startsWith('Ardelva/Resources/WebEmbed/');
const documentation = path => /^(docs\/|website\/|[^/]+\.md$)/.test(path);
const native = path => /^(Ardelva\/|ArdelvaTests\/|Extensions\/|Mac\/|swiftpm\/|android\/|windows\/)/.test(path)
  || ['Package.swift','Package.resolved','project.yml'].includes(path);
const tests = path => path.startsWith('server/test/') || /^server\/demo\/.*\.test\.mjs$/.test(path);

// Unknown files and all runtime/auth/sync/config changes require full verification.
export function checkScope(paths) {
  const relevant=paths.filter(path=>!documentation(path)&&!generated(path)&&!(native(path)&&path!=='Ardelva/Cloud/CloudModels.swift'));
  return relevant.length && relevant.every(presentation) ? 'ui' : 'full';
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
  for(const level of mode==='ui'?['full','ui']:['full']) {
    const {artifacts}=await request('actions/artifacts?name='+encodeURIComponent('verified-tree-'+tree+'-'+level)+'&per_page=100');
    for(const artifact of artifacts??[]) {
      if(artifact.expired||!artifact.workflow_run?.id)continue;
      const run=await request('actions/runs/'+artifact.workflow_run.id);
      if(run.head_repository?.full_name!==repository||!sha.test(run.head_sha))continue;
      const commit=await request('git/commits/'+run.head_sha);
      if(commit.tree?.sha!==tree)continue;
      const jobName=run.path==='.github/workflows/server.yml'?(level==='full'?'test':'quick'):run.path==='.github/workflows/demo.yml'?'verify':null;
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
    reason='PR changed-file classification';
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
  const output={...plan,tree,revision,reason};
  for(const [key,value] of Object.entries(output))if(process.env.GITHUB_OUTPUT)appendFileSync(process.env.GITHUB_OUTPUT,`${key}=${value}\n`);
  if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,`### Verification plan\n\n- Scope: ${plan.mode}\n- Publish: ${plan.publish}\n- Reused exact-tree checks: ${!!plan.reused}\n- ${reason}\n`);
  console.log(JSON.stringify(output));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main();
