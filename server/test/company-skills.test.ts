import {BUILTIN_SKILLS} from "../src/skills/builtin";
import {test} from "node:test";
import assert from "node:assert/strict";
import {fakeSql} from "./memory-helpers";
import {Spaces} from "../src/org/spaces";
import {CompanySkillRepository,skillTitle,skillReferences,safeSkillPath} from "../src/org/companySkills";
import {CompanySkills} from "../src/skills/company";
import type {Env} from "../src/types";
import type {ToolContext} from "../src/tool";
import type {CompanySkillContent} from "../src/org/companySkillTypes";

function fixture(){
  const db=fakeSql();
  db.exec(`CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT);CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);CREATE TABLE groups(id TEXT PRIMARY KEY);CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('owner','Owner','active'),('reader','Reader','active')");
  const spaces=new Spaces(db,()=>{},true);
  spaces.ensureCommon('owner');spaces.ensureCompanyBrand('owner');
  const common=db.exec<{space:string}>("SELECT space FROM space_categories WHERE category='common'").one().space;
  const call=(who:string,method:string,room:string,op:string,body={})=>spaces.run(who,method,["spaces",room,...op.split('/').filter(Boolean)],body) as any;
  const repo=(who='reader',demo=false)=>new CompanySkillRepository(spaces,()=>({actor:who,admin:demo,demo}),"o-test","Company",async()=>{throw Error('unexpected file')});
  return {db,spaces,common,call,repo};
}
test('company brand is shared by default, remains authoritative, seeds only once',async()=>{
  const f=fixture(), list=f.repo().list();
  assert.equal(list.filter(s=>s.brand).length,1);
  const brand=list.find(s=>s.brand)!;
  const content=await f.repo().load(brand.id);
  assert.match(content.text,/主色/);
  const page=f.db.exec<{id:string}>("SELECT id FROM space_items WHERE title='品牌规范'").one();
  f.call('owner','POST',f.common,'save/'+page.id,{rev:1,text:'企业专用紫色 #8866AA'});
  assert.match((await f.repo().load(brand.id)).text,/#8866AA/);
  f.spaces.ensureCompanyBrand('owner');
  assert.equal(f.repo().list().length,list.length);
  assert.match((await f.repo('demo-viewer',true).load(brand.id)).text,/#8866AA/);
});
test('room and document permissions apply to company skills and references',async()=>{
  const f=fixture();
  const room=(f.spaces.run('owner','POST',['spaces'],{name:'Restricted'}) as {id:string}).id;
  const skill=f.call('owner','POST',room,'create',{kind:'note',title:'技能/秘密',text:'---\nname: secret\ndescription: private\n---\nSECRET'});
  assert.ok(!f.repo().list().some(s=>s.id===skill.id));
  f.db.exec("INSERT INTO space_grants VALUES(?,'u:reader','reader')",room);
  assert.match((await f.repo().load(skill.id)).text,/SECRET/);
  f.db.exec("DELETE FROM space_grants WHERE space=? AND subject='u:reader'",room);
  await assert.rejects(f.repo().load(skill.id),{status:404});
  f.db.exec("INSERT INTO document_grants VALUES(?,'u:reader','reader')",skill.id);
  const companion=f.call('owner','POST',room,'create',{kind:'note',title:'技能/秘密/reference.md',text:'DIRECT_REFERENCE'});
  f.db.exec("INSERT INTO document_grants VALUES(?,'u:reader','reader')",companion.id);
  const direct=await f.repo().load(skill.id);
  assert.ok(direct.files.some(file=>file.path==='reference.md'&&file.text==='DIRECT_REFERENCE'));
  f.db.exec("DELETE FROM document_grants WHERE item=?",companion.id);
  assert.ok(!(await f.repo().load(skill.id)).files.some(file=>file.path==='reference.md'));
  const dep=f.call('owner','POST',f.common,'create',{kind:'note',title:'参考',text:'REFERENCE'});
  const publicSkill=f.call('owner','POST',f.common,'create',{kind:'note',title:'技能/公开',text:'[[参考]]'});
  assert.match((await f.repo().load(publicSkill.id)).text,/REFERENCE/);
  f.call('owner','POST',f.common,'delete/'+dep.id,{rev:1});
  assert.doesNotMatch((await f.repo().load(publicSkill.id)).text,/REFERENCE/);
});
test('bundled instructions use edited enterprise body and current support files',async()=>{
  const f=fixture();
  f.call('owner','POST',f.common,'seedSkills',{lang:'zh'});
  assert.equal(f.repo().list().length,BUILTIN_SKILLS.length);
  const ppt=f.repo().list().find(s=>s.name==='pptx') ?? f.repo().list().find(s=>s.name.includes('pptx'))!;
  assert.ok(ppt);
  f.call('owner','POST',f.common,'save/'+ppt.id,{rev:1,text:'---\nname: pptx\ndescription: company deck\n---\nUPDATED'});
  const loaded=await f.repo().load(ppt.id);
  assert.match(loaded.text,/UPDATED/);
  assert.ok(loaded.files.some(f=>f.path==='scripts/render.py'));
  assert.equal(loaded.files.find(f=>f.path==='SKILL.md')?.text,loaded.text);
});
test('skill parser excludes support documents and code examples; file traversal rejected',()=>{
  assert.equal(skillTitle('技能/Custom/SKILL.md'),'Custom');
  assert.equal(skillTitle('技能/Custom/reference.md'),null);
  assert.deepEqual(skillReferences('[[品牌规范]] `[[sample]]`\n```python\n[[1,2]]\n```'),['品牌规范']);
  for(const path of ['../secret','a/../../x','/tmp/x','a\\x','a//b'])assert.equal(safeSkillPath(path),false);
});
test('personal runner rechecks live content, detects mid-turn edits and never stores enterprise body',async()=>{
  let allowed=true, text='ORIGINAL';
  const skill={id:'skill',org:'o-test',company:'Company',space:'room',name:'same-name',description:'shared',brand:false};
  const namespace={idFromName:(n:string)=>n,get:()=>({fetch:async(url:string,options:any)=>{
    const path=new URL(url).pathname,b=JSON.parse(options.body);
    if(path==='/internal/me')return Response.json({orgs:allowed?[{id:'o-test'}]:[]});
    if(!allowed)return Response.json({error:'removed'},{status:403});
    const content:CompanySkillContent={skill,revision:text,text,files:[{path:'SKILL.md',text}]};
    return Response.json(b.id?content:[skill]);
  }})};
  const kv=new Map<string,string>();
  const service=new CompanySkills({ORG_SINGLE:'on',DIRECTORY:namespace,ORG:namespace} as unknown as Env,
    ()=>({userId:'reader',name:null,email:null,emailVerified:false}),{getKV:k=>kv.get(k)??null,setKV:(k,v)=>{kv.set(k,v)}});
  await service.section('conv');
  const result=await service.tools()[0].run!({name:'company:o-test:skill'},{convId:'conv'} as ToolContext);
  assert.doesNotMatch(result.text,/ORIGINAL/);
  assert.match(await service.section('conv'),/ORIGINAL/);
  assert.doesNotMatch([...kv.values()].join(''),/ORIGINAL/);
  text='UPDATED';
  await assert.rejects(service.beforeTool('conv','note_create'),/已更新/);
  assert.match(await service.section('conv'),/UPDATED/);
  assert.doesNotMatch(await service.section('conv'),/ORIGINAL/);
  allowed=false;
  await assert.rejects(service.beforeTool('conv','note_create'),/已更新/);
  assert.equal(await service.section('conv'),'');
  await assert.rejects(service.tools()[0].run!({name:'company:o-test:skill'},{convId:'conv'} as ToolContext));
});

test('sandbox refreshes same-sized files, removes deleted files and rejects revoked copying',async()=>{
  let text='AAAA',support=true,allowed=true,revokeOnWrite=false;
  const skill={id:'skill',org:'o-test',company:'Company',space:'room',name:'script',description:'shared',brand:true};
  const namespace={idFromName:(n:string)=>n,get:()=>({fetch:async(url:string,options:any)=>{
    const path=new URL(url).pathname,b=JSON.parse(options.body);
    if(path==='/internal/me')return Response.json({orgs:allowed?[{id:'o-test'}]:[]});
    if(!allowed)return Response.json({error:'removed'},{status:403});
    return Response.json(b.id?{skill,revision:text,text,files:[{path:'SKILL.md',text},...(support?[{path:'ref.txt',text:'REF'}]:[])]}:[skill]);
  }})};
  const files=new Map<string,string>(), kv=new Map<string,string>();
  const box={prepare:async()=>{},runPython:async(_id:string,code:string)=>{
    assert.match(code,/shutil.rmtree/);files.clear();return {exitCode:0,stdout:'',stderr:'',stdoutBytes:0,stderrBytes:0,timedOut:false,durationMs:0};
  },writeFile:async(path:string,data:Uint8Array)=>{files.set(path,new TextDecoder().decode(data));if(revokeOnWrite)allowed=false;},listFiles:async()=>[],readFile:async()=>new Uint8Array(),abort:async()=>{}};
  const env={ORG_SINGLE:'on',DIRECTORY:namespace,ORG:namespace,SANDBOX:{}} as unknown as Env;
  const store={getKV:(k:string)=>kv.get(k)??null,setKV:(k:string,v:string)=>{kv.set(k,v)}};
  const user=()=>({userId:'reader',name:null,email:null,emailVerified:false});
  const service=new CompanySkills(env,user,store);
  await service.section('conv');await service.prepareFiles('conv',box);
  assert.equal(files.get('/workspace/company-skills/o-test/skill/SKILL.md'),'AAAA');
  text='BBBB';support=false;
  const restarted=new CompanySkills(env,user,store);
  await assert.rejects(restarted.beforeTool('conv','run_python'),/已更新/);
  await restarted.section('conv');await restarted.prepareFiles('conv',box);
  assert.equal(files.get('/workspace/company-skills/o-test/skill/SKILL.md'),'BBBB');
  assert.equal(files.size,1);
  revokeOnWrite=true;
  await assert.rejects(restarted.prepareFiles('conv',box),/权限已变化/);
});

test('brand navigation stays in the common space, respects creation rights and keeps IDs after rename',async()=>{
  const f=fixture();
  const first=f.spaces.companyBrandPage('reader',false,false);
  assert.equal(first.space,f.common);assert.ok(first.id);assert.equal(first.canCreate,false);
  assert.throws(()=>f.spaces.companyBrandPage('demo-viewer',true,true,true),{status:403});
  f.db.exec("UPDATE space_items SET title='新品牌规范' WHERE id=?",first.id);
  assert.equal(f.spaces.companyBrandPage('reader',false,false).id,first.id);
  const brand=f.repo().list().find(s=>s.brand)!;
  assert.ok((await f.repo().load(brand.id)).brandLink?.endsWith('/'+first.id));
  f.call('owner','POST',f.common,'delete/'+first.id,{rev:1});
  assert.equal(f.spaces.companyBrandPage('reader',false,false).id,null);
  assert.throws(()=>f.spaces.companyBrandPage('reader',false,false,true),{status:403});
  const created=f.spaces.companyBrandPage('owner',true,false,true);
  assert.ok(created.id);assert.notEqual(created.id,first.id);
  assert.equal(f.spaces.companyBrandPage('owner',true,false,true).id,created.id);
});
test('relative skill references never search another space; explicit references recheck target grants',async()=>{
  const f=fixture();
  const room=(f.spaces.run('owner','POST',['spaces'],{name:'B'}) as {id:string}).id;
  const secret=f.call('owner','POST',room,'create',{kind:'note',title:'品牌资料',text:'B_ONLY'});
  const skill=f.call('owner','POST',f.common,'create',{kind:'note',title:'技能/引用',text:'[[品牌资料]]'});
  f.db.exec("INSERT INTO space_grants VALUES(?,'u:reader','reader')",room);
  assert.doesNotMatch((await f.repo().load(skill.id)).text,/B_ONLY/);
  f.call('owner','POST',f.common,'save/'+skill.id,{rev:1,text:`[[org:o-test/${room}/${secret.id}|品牌资料]]`});
  assert.match((await f.repo().load(skill.id)).text,/B_ONLY/);
  f.db.exec("DELETE FROM space_grants WHERE space=?",room);
  assert.doesNotMatch((await f.repo().load(skill.id)).text,/B_ONLY/);
});
